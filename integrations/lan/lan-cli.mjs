// Adapted from Open Cross-session, Copyright (c) 2026 leeguooooo, MIT. See LICENSE.upstream.
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { lanDir } from "./lan-store.mjs";
import { readFileSync } from "node:fs";
import { lanMessages } from "./i18n-lan.mjs";
import { encodePairingCode, fingerprintDigest, formatSas, shortFingerprint } from "./lan-crypto.mjs";
import { LAN_DAEMON_COMMAND, LAN_DAEMON_ENV_STRIP } from "./lan-daemon.mjs";
import { autostartPlan, autostartState, disableAutostart, enableAutostart } from "./lan-autostart.mjs";
import { localIpv4Addresses, scanLan } from "./lan-discovery.mjs";
import { LanClientError, pairByRequest, pairWithCode, PAIR_TARGET_RE, remoteWho } from "./lan-client.mjs";
import { activePeers, createPairOffer, decidePairRequest, DEFAULT_PEER_GRANT, grantTerms, peerActive, peerExpiringSoon, peerInactiveReason, setPeerTerms, daemonLogPath, closePairOffer, findPeer, liveDaemonState, listPeers, loadLanConfig, loadOrCreateIdentity, loadPairOffer, openPairOffers, PAIR_OFFER_TTL_MS, PEER_LABEL_RE, removePeer, saveLanConfig, LanStateError } from "./lan-store.mjs";
function flagString(ctx, name) {
    const value = ctx.flags.get(name);
    return typeof value === "string" ? value : undefined;
}
function guarded(ctx, fn) {
    try {
        return fn();
    } catch (error) {
        if (error instanceof LanStateError) ctx.fail(lanMessages(ctx.lang).stateError(error.message));
        throw error;
    }
}
function identity(ctx) {
    return guarded(ctx, ()=>loadOrCreateIdentity());
}
function requirePeer(ctx, query, options = {}) {
    const peer = guarded(ctx, ()=>findPeer(query));
    if (peer === null) ctx.fail(lanMessages(ctx.lang).peerNotFound(query));
    if (options.allowExpired !== true && !peerActive(peer)) ctx.fail(inactiveMessage(ctx.lang, peer));
    return peer;
}
function inactiveMessage(lang, peer) {
    const L = lanMessages(lang);
    return peerInactiveReason(peer) === "expired" ? L.peerExpired(peer.label, formatStamp(peer.expires_at)) : L.peerUsedUp(peer.label);
}
function formatStamp(iso) {
    const at = new Date(iso);
    const pad = (n)=>String(n).padStart(2, "0");
    return `${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`;
}
function formatSpan(ms) {
    const left = Math.max(0, ms);
    return left >= 86_400_000 ? `${Math.round(left / 86_400_000)}d` : left >= 3_600_000 ? `${Math.round(left / 3_600_000)}h` : `${Math.max(1, Math.round(left / 60_000))}m`;
}
export function expiringNote(lang, peer, now = Date.now()) {
    if (!peerExpiringSoon(peer, now)) return null;
    return lanMessages(lang).peerExpiringSoon(peer.label, formatSpan(Date.parse(peer.expires_at) - now), formatStamp(peer.expires_at));
}
function rejectedMessage(lang, peer, prefixed = true) {
    let me = "?";
    try {
        me = loadLanConfig().name;
    } catch  {}
    const text = lanMessages(lang).rejectedByPeer(peer.label, me);
    return prefixed ? `lan: ${text}` : text;
}
const DURATION_RE = /^(\d{1,4})(m|h|d)$/;
const DURATION_UNIT_MS = {
    m: 60_000,
    h: 3_600_000,
    d: 86_400_000
};
function parseGrant(ctx, fallback) {
    const L = lanMessages(ctx.lang);
    const forever = ctx.flags.has("forever");
    const once = ctx.flags.has("once");
    const forValue = flagString(ctx, "for");
    if (forever && (once || forValue !== undefined)) ctx.fail(L.grantConflict);
    if (forever) return {
        ttl_ms: null,
        uses: null
    };
    let ttl = null;
    if (forValue !== undefined) {
        const match = DURATION_RE.exec(forValue);
        const ms = match === null ? 0 : Number(match[1]) * DURATION_UNIT_MS[match[2]];
        if (ms < 60_000 || ms > 366 * 86_400_000) ctx.fail(L.badDuration(forValue));
        ttl = ms;
    }
    if (!once && ttl === null) {
        if (fallback === null) ctx.fail(L.trustUsage);
        return fallback;
    }
    return {
        ttl_ms: ttl ?? DEFAULT_PEER_GRANT.ttl_ms,
        uses: once ? 1 : null
    };
}
function describeTerms(lang, terms, now = Date.now()) {
    const L = lanMessages(lang);
    const parts = [];
    if (terms.expires_at !== undefined) {
        const left = Date.parse(terms.expires_at) - now;
        parts.push(left > 0 ? L.termsUntil(formatSpan(left), formatStamp(terms.expires_at)) : L.termsExpired(formatStamp(terms.expires_at)));
    }
    if (terms.uses_left !== undefined) parts.push(terms.uses_left > 0 ? L.termsUses(terms.uses_left) : L.termsUsedUp);
    return parts.length === 0 ? L.termsForever : parts.join(L.termsJoin);
}
function describeGrant(lang, grant) {
    return describeTerms(lang, grantTerms(grant));
}
function describeClientError(ctx, peer, error) {
    const L = lanMessages(ctx.lang);
    if (error instanceof LanClientError && error.mismatches.length > 0) {
        return L.keyMismatch(peer, error.mismatches.join(", "));
    }
    return L.offline(peer, error instanceof Error ? error.message : String(error));
}
async function lanUp(ctx) {
    const L = lanMessages(ctx.lang);
    const running = liveDaemonState();
    if (running !== null) {
        console.log(L.upAlready(running.pid, running.port));
        return;
    }
    const config = guarded(ctx, ()=>loadLanConfig());
    const port = flagString(ctx, "port");
    if (port !== undefined) {
        const n = Number(port);
        if (!Number.isInteger(n) || n < 0 || n > 65535) ctx.fail(L.badPort(port));
        config.port = n;
    }
    const bind = flagString(ctx, "bind");
    if (bind !== undefined) config.bind = bind;
    const name = flagString(ctx, "name");
    if (name !== undefined) {
        if (!PEER_LABEL_RE.test(name)) ctx.fail(L.badLabel(name));
        config.name = name;
    }
    if (ctx.flags.has("no-discover")) config.discover = false;
    if (ctx.flags.has("discover")) config.discover = true;
    saveLanConfig(config);
    const id = identity(ctx);
    const env = {
        ...process.env
    };
    for (const key of LAN_DAEMON_ENV_STRIP)delete env[key];
    if (ctx.standalone) delete env.BUN_BE_BUN;
    const [cmd, ...args] = ctx.selfCommand;
    const child = spawn(cmd, [
        ...args,
        LAN_DAEMON_COMMAND
    ], {
        stdio: "ignore",
        env,
        windowsHide: true,
        detached: true
    });
    child.unref();
    const deadline = Date.now() + 5000;
    while(Date.now() < deadline){
        const state = liveDaemonState();
        if (state !== null && state.pid === child.pid) {
            console.log(L.upStarted(state.name, state.port, shortFingerprint(id.fingerprint), state.discover));
            return;
        }
        if (child.exitCode !== null) break;
        await new Promise((resolve)=>setTimeout(resolve, 100));
    }
    let tail = "";
    try {
        tail = readFileSync(daemonLogPath(), "utf8").trim().split("\n").slice(-3).join("\n");
    } catch  {}
    ctx.fail(L.upFailed(tail === "" ? "no state written within 5s" : tail));
}
async function lanDown(ctx) {
    const L = lanMessages(ctx.lang);
    const state = liveDaemonState();
    if (state === null) {
        console.log(L.downNotRunning);
        return;
    }
    writeFileSync(join(lanDir(), "stop-" + state.pid), state.started_at, {
        mode: 0o600
    });
    const deadline = Date.now() + 3000;
    while(Date.now() < deadline && liveDaemonState() !== null){
        await new Promise((resolve)=>setTimeout(resolve, 100));
    }
    if (liveDaemonState() !== null) ctx.fail("Room LAN daemon did not stop.");
    console.log(L.downDone(state.pid));
}
function lanStatus(ctx) {
    const L = lanMessages(ctx.lang);
    const state = liveDaemonState();
    const id = identity(ctx);
    const peers = guarded(ctx, ()=>activePeers());
    const offers = openPairOffers();
    if (ctx.flags.has("json")) {
        console.log(JSON.stringify({
            running: state !== null,
            daemon: state,
            fingerprint: id.fingerprint,
            peers: peers.map((p)=>({
                    label: p.label,
                    name: p.name,
                    fingerprint: p.fingerprint,
                    addrs: p.addrs,
                    last_seen: p.last_seen ?? null,
                    expires_at: p.expires_at ?? null,
                    uses_left: p.uses_left ?? null
                })),
            open_pairing_codes: offers.length
        }, null, 2));
        return;
    }
    console.log(state === null ? L.statusStopped : L.statusRunning({
        pid: state.pid,
        name: state.name,
        bind: state.bind,
        port: state.port,
        discover: state.discover,
        version: state.version,
        started: state.started_at
    }));
    console.log(L.statusIdentity(id.fingerprint));
    console.log(L.statusPeers(peers.length));
    const inactive = guarded(ctx, ()=>listPeers()).length - peers.length;
    if (inactive > 0) console.log(L.statusInactivePeers(inactive));
    if (offers.length > 0) console.log(L.statusOffers(offers.length));
    const plan = autostartPlan(process.platform, ctx.selfCommand);
    if (plan !== null) console.log(L.statusAutostart(autostartState(plan)));
}
function lanPeers(ctx) {
    const L = lanMessages(ctx.lang);
    const peers = guarded(ctx, ()=>listPeers());
    const now = Date.now();
    if (ctx.flags.has("json")) {
        console.log(JSON.stringify(peers.map((p)=>{
            const { key: _key, ...rest } = p;
            return {
                ...rest,
                active: peerActive(p, now)
            };
        }), null, 2));
        return;
    }
    if (peers.length === 0) {
        console.log(L.peersNone);
        return;
    }
    for (const p of peers){
        console.log(L.peerLine(p.label, p.name, shortFingerprint(p.fingerprint), p.addrs[0] ?? "?", p.last_seen ?? "?", describeTerms(ctx.lang, p, now)));
        if (!peerActive(p, now)) console.log(L.peerRenewHint(p.label));
    }
}
function lanTrust(ctx, query) {
    const L = lanMessages(ctx.lang);
    const peer = requirePeer(ctx, query, {
        allowExpired: true
    });
    const grant = parseGrant(ctx, null);
    const updated = guarded(ctx, ()=>setPeerTerms(peer.fingerprint, grantTerms(grant)));
    if (updated === null) ctx.fail(L.peerNotFound(query));
    console.log(L.trustUpdated(updated.label, describeTerms(ctx.lang, updated)));
    console.log(L.trustLocalOnly);
}
async function lanPairIssue(ctx) {
    const L = lanMessages(ctx.lang);
    const state = liveDaemonState();
    if (state === null) ctx.fail(L.pairNeedsDaemon);
    const label = flagString(ctx, "label");
    if (label !== undefined && !PEER_LABEL_RE.test(label)) ctx.fail(L.badLabel(label));
    const grant = parseGrant(ctx, DEFAULT_PEER_GRANT);
    const mode = ctx.flags.has("code") ? "code" : "approve";
    const id = identity(ctx);
    const { offer, token } = createPairOffer({
        ...label === undefined ? {} : {
            label
        },
        mode,
        grant
    });
    const minutes = Math.round(PAIR_OFFER_TTL_MS / 60000);
    const addrs = localIpv4Addresses().filter((ip)=>!ip.startsWith("169.254.")).map((ip)=>`${ip}:${state.port}`);
    if (mode === "code") {
        const code = encodePairingCode(fingerprintDigest(id.publicKey), token);
        console.log(L.pairIssued(code, minutes));
        if (addrs.length > 0) console.log(L.pairAddrHint(addrs.join(", ")));
        console.log(L.pairTermsLine(describeGrant(ctx.lang, grant)));
    } else {
        console.log(L.pairInvite({
            name: state.name,
            target: id.fingerprint.slice(0, 20),
            addrs,
            terms: describeGrant(ctx.lang, grant),
            minutes
        }));
    }
    console.log(mode === "code" ? L.pairWaiting : L.pairWaitingRequest);
    await waitForOffer(ctx, offer);
}
async function waitForOffer(ctx, offer) {
    const L = lanMessages(ctx.lang);
    const interactive = process.stdin.isTTY === true && process.stdout.isTTY === true;
    let cancelled = false;
    const cancel = ()=>{
        cancelled = true;
    };
    const signals = [
        "SIGINT",
        "SIGTERM",
        "SIGHUP"
    ];
    for (const signal of signals)process.once(signal, cancel);
    let final = null;
    let stop = "expired";
    let shown = null;
    let prompt = null;
    try {
        for(;;){
            const current = loadPairOffer(offer.id);
            if (current?.status === "paired") {
                stop = "paired";
                break;
            }
            if (cancelled) {
                stop = "cancelled";
                break;
            }
            if (current?.status === "burned") {
                stop = "burned";
                break;
            }
            if (current === null || Date.parse(current.expires_at) <= Date.now()) break;
            const request = current.request;
            if (prompt !== null && request?.id !== prompt.requestId) {
                prompt.abort();
                prompt = null;
                console.log(L.pairRequestWithdrawn);
            }
            if (request !== undefined && current.decision === undefined && request.id !== shown) {
                shown = request.id;
                console.log(L.pairRequestShown(request.name, request.addr ?? "?", formatSas(request.sas), shortFingerprint(request.fingerprint)));
                if (interactive) {
                    const requestId = request.id;
                    const asked = askYesNo(L.pairAskConfirm);
                    prompt = {
                        requestId,
                        abort: asked.abort
                    };
                    void asked.answer.then((yes)=>{
                        if (prompt?.requestId !== requestId) return;
                        prompt = null;
                        if (yes === null) return;
                        if (!decidePairRequest(offer.id, requestId, yes)) console.log(L.pairRequestWithdrawn);
                        else if (!yes) console.log(L.pairRequestRejected);
                    });
                } else {
                    console.log(L.pairApproveHint(request.sas));
                }
            }
            await new Promise((resolve)=>setTimeout(resolve, 250));
        }
    } finally{
        prompt?.abort();
        for (const signal of signals)process.removeListener(signal, cancel);
        final = closePairOffer(offer.id);
    }
    if (final?.status === "paired" && final.peer !== undefined) {
        console.log(L.pairIssuerDone(final.peer.label, final.peer.name, shortFingerprint(final.peer.fingerprint)));
        const peer = findPeer(final.peer.label);
        if (peer !== null) console.log(L.pairTermsLine(describeTerms(ctx.lang, peer)));
        return;
    }
    if (stop === "cancelled") {
        console.log(L.pairCancelled);
        process.exitCode = 130;
        return;
    }
    ctx.fail(stop === "burned" ? L.pairBurned : L.pairExpired);
}
function askYesNo(question) {
    let settle = ()=>{};
    const answer = new Promise((resolve)=>{
        settle = resolve;
    });
    let buffer = "";
    let done = false;
    const finish = (value)=>{
        if (done) return;
        done = true;
        process.stdin.off("data", onData);
        process.stdin.pause();
        settle(value);
    };
    const onData = (chunk)=>{
        buffer += chunk.toString();
        const nl = buffer.indexOf("\n");
        if (nl >= 0) finish(/^\s*y(es)?\s*$/i.test(buffer.slice(0, nl)));
    };
    process.stdout.write(question);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", onData);
    process.stdin.resume();
    return {
        answer,
        abort: ()=>finish(null)
    };
}
function lanDecide(ctx, approve, given) {
    const L = lanMessages(ctx.lang);
    const pending = openPairOffers().filter((o)=>o.mode === "approve" && o.request !== undefined && o.decision === undefined);
    if (pending.length === 0) ctx.fail(L.decideNone);
    const digits = given.replace(/\s+/g, "");
    const offer = approve ? pending.find((o)=>o.request.sas === digits) : pending[0];
    if (offer === undefined) ctx.fail(L.approveMismatch(given));
    if (!decidePairRequest(offer.id, offer.request.id, approve)) ctx.fail(L.pairRequestWithdrawn);
    console.log(approve ? L.approveDone(offer.request.name) : L.pairRequestRejected);
}
async function lanPairJoin(ctx, code) {
    const L = lanMessages(ctx.lang);
    const label = flagString(ctx, "label");
    if (label !== undefined && !PEER_LABEL_RE.test(label)) ctx.fail(L.badLabel(label));
    const addr = flagString(ctx, "addr");
    try {
        const { peer, addr: used } = await pairWithCode(code, identity(ctx), {
            ...addr === undefined ? {} : {
                addr
            },
            ...label === undefined ? {} : {
                label
            }
        });
        console.log(L.pairJoined(peer.label, peer.name, shortFingerprint(peer.fingerprint), used));
        console.log(L.pairTermsLine(describeTerms(ctx.lang, peer)));
        console.log(L.pairCheckFingerprint);
    } catch (error) {
        if (error instanceof LanClientError) {
            ctx.fail(error.mismatches.length > 0 ? L.pairFailed(error.code, L.keyMismatch("the code's issuer", error.mismatches.join(", "))) : L.pairFailed(error.code, error.message));
        }
        ctx.fail(L.pairFailed("error", error instanceof Error ? error.message : String(error)));
    }
}
async function lanJoin(ctx, target) {
    const L = lanMessages(ctx.lang);
    if (!PAIR_TARGET_RE.test(target.toLowerCase())) ctx.fail(L.joinBadTarget(target));
    const label = flagString(ctx, "label");
    if (label !== undefined && !PEER_LABEL_RE.test(label)) ctx.fail(L.badLabel(label));
    const addrs = (flagString(ctx, "addr") ?? "").split(",").map((a)=>a.trim()).filter((a)=>a !== "");
    if (liveDaemonState() === null) console.log(L.joinDaemonHint);
    try {
        const { peer, addr: used } = await pairByRequest(target, identity(ctx), {
            addrs,
            ...label === undefined ? {} : {
                label
            },
            onSas: (sas, serverName)=>console.log(L.joinShowSas(serverName, formatSas(sas)))
        });
        console.log(L.pairJoined(peer.label, peer.name, shortFingerprint(peer.fingerprint), used));
        console.log(L.pairTermsLine(describeTerms(ctx.lang, peer)));
    } catch (error) {
        if (error instanceof LanClientError) {
            ctx.fail(error.mismatches.length > 0 ? L.pairFailed(error.code, L.keyMismatch(target, error.mismatches.join(", "))) : L.pairFailed(error.code, L.joinErrorHint(error.code) ?? error.message));
        }
        ctx.fail(L.pairFailed("error", error instanceof Error ? error.message : String(error)));
    }
}
async function lanScan(ctx) {
    const L = lanMessages(ctx.lang);
    const own = identity(ctx).fingerprint;
    const peers = guarded(ctx, ()=>listPeers());
    const found = (await scanLan({
        timeoutMs: 2000
    })).filter((i)=>i.fingerprint !== own);
    if (ctx.flags.has("json")) {
        console.log(JSON.stringify(found.map((i)=>({
                ...i,
                paired_as: peers.find((p)=>p.fingerprint === i.fingerprint && peerActive(p))?.label ?? null
            })), null, 2));
        return;
    }
    if (found.length === 0) {
        console.log(L.scanNone);
        return;
    }
    for (const i of found){
        const label = peers.find((p)=>p.fingerprint === i.fingerprint && peerActive(p))?.label ?? null;
        console.log(L.scanLine(i.name, shortFingerprint(i.fingerprint), i.host, i.port, label));
    }
}
function lanUnpair(ctx, query) {
    const peer = requirePeer(ctx, query, {
        allowExpired: true
    });
    removePeer(peer.fingerprint);
    console.log(lanMessages(ctx.lang).unpaired(peer.label));
}
export const LAN_LOOKUP_TIMEOUT_MS = 3000;
export async function findLanAgents(address, options = {}) {
    let peers;
    try {
        peers = options.peers ?? activePeers();
    } catch  {
        return [];
    }
    if (peers.length === 0) return [];
    const who = options.who ?? (()=>{
        const id = loadOrCreateIdentity();
        return (peer)=>remoteWho(peer, id);
    })();
    const wanted = address.toLowerCase();
    const lookups = peers.map(async (peer)=>{
        try {
            const roster = await who(peer);
            return roster.entries.some((entry)=>entry.address.toLowerCase() === wanted) ? [
                `${address}@${peer.label}`
            ] : [];
        } catch  {
            return [];
        }
    });
    const timeout = new Promise((resolve)=>{
        const timer = setTimeout(()=>resolve([]), options.timeoutMs ?? LAN_LOOKUP_TIMEOUT_MS);
        timer.unref?.();
    });
    const settled = [];
    await Promise.race([
        Promise.all(lookups.map((lookup)=>lookup.then((hit)=>{
                settled.push(hit);
            }))),
        timeout
    ]);
    return settled.flat().sort();
}
function isRejected(error) {
    return error instanceof LanClientError && error.code === "unpaired";
}
async function whoJsonRow(peer, id) {
    const expires = peer.expires_at === undefined ? {} : {
        expires_at: peer.expires_at
    };
    if (!peerActive(peer)) {
        return {
            peer: peer.label,
            ...expires,
            error: peerInactiveReason(peer) === "expired" ? "trust-expired" : "trust-used-up"
        };
    }
    try {
        const who = await remoteWho(peer, id);
        return {
            peer: peer.label,
            ...expires,
            name: who.name,
            entries: who.entries.map((entry)=>({
                    ...entry,
                    address: `${entry.address}@${peer.label}`
                }))
        };
    } catch (error) {
        return {
            peer: peer.label,
            ...expires,
            error: isRejected(error) ? "rejected" : "unavailable"
        };
    }
}
export async function lanWhoJson() {
    const peers = listPeers();
    if (peers.length === 0) return [];
    const id = loadOrCreateIdentity();
    return Promise.all(peers.map((peer)=>whoJsonRow(peer, id)));
}
export async function printLanWho(ctx, only) {
    const L = lanMessages(ctx.lang);
    let peers;
    try {
        peers = only === undefined ? listPeers() : [
            only
        ];
    } catch (error) {
        ctx.fail(L.stateError(error instanceof Error ? error.message : String(error)));
    }
    if (peers.length === 0) {
        console.log(ctx.flags?.has("json") ? JSON.stringify({
            v: 1,
            peers: []
        }) : L.whoNoPeers);
        return;
    }
    const id = loadOrCreateIdentity();
    if (ctx.flags?.has("json")) {
        console.log(JSON.stringify({
            v: 1,
            peers: await Promise.all(peers.map((peer)=>whoJsonRow(peer, id)))
        }));
        return;
    }
    const now = Date.now();
    const results = await Promise.all(peers.map(async (peer)=>{
        if (!peerActive(peer, now)) return {
            peer,
            inactive: true
        };
        try {
            return {
                peer,
                who: await remoteWho(peer, id)
            };
        } catch (error) {
            return {
                peer,
                error
            };
        }
    }));
    for (const result of results){
        if ("inactive" in result) {
            const p = result.peer;
            console.log(peerInactiveReason(p, now) === "expired" ? L.whoExpired(p.label, formatStamp(p.expires_at)) : L.whoUsedUp(p.label));
            continue;
        }
        const note = expiringNote(ctx.lang, result.peer, now);
        if (note !== null) console.log(note);
        if ("error" in result) {
            const e = result.error;
            console.log(e instanceof LanClientError && e.mismatches.length > 0 ? L.keyMismatch(result.peer.label, e.mismatches.join(", ")) : isRejected(e) ? L.whoRejected(result.peer.label, rejectedMessage(ctx.lang, result.peer, false)) : L.whoOffline(result.peer.label, e instanceof Error ? e.message : String(e)));
            continue;
        }
        console.log(L.whoHeader(result.peer.label, result.who.name));
        if (result.who.entries.length === 0) console.log(L.whoEmpty);
        for (const e of result.who.entries){
            console.log(L.whoEntry(`${e.address}@${result.peer.label}`, e.kind, e.status ?? "", e.label ?? ""));
        }
    }
}
export async function cmdLan(ctx) {
    const L = lanMessages(ctx.lang);
    const [sub, arg, ...extra] = ctx.positional;
    if (sub === "approve") {
        if (arg === undefined) ctx.fail(L.usage);
        return lanDecide(ctx, true, [
            arg,
            ...extra
        ].join(""));
    }
    if (extra.length > 0) ctx.fail(L.usage);
    switch(sub){
        case "reject":
            return lanDecide(ctx, false, "");
        case "join":
            if (arg === undefined) ctx.fail(L.usage);
            return lanJoin(ctx, arg);
        case "trust":
            if (arg === undefined) ctx.fail(L.usage);
            return lanTrust(ctx, arg);
        case "up":
            return lanUp(ctx);
        case "down":
            return lanDown(ctx);
        case "status":
        case undefined:
            return lanStatus(ctx);
        case "peers":
            return lanPeers(ctx);
        case "pair":
            return arg === undefined ? lanPairIssue(ctx) : lanPairJoin(ctx, arg);
        case "scan":
            return lanScan(ctx);
        case "unpair":
            if (arg === undefined) ctx.fail(L.usage);
            return lanUnpair(ctx, arg);
        case "who":
            return printLanWho(ctx, arg === undefined ? undefined : requirePeer(ctx, arg));
        case "autostart":
            {
                if (arg !== "on" && arg !== "off") ctx.fail(L.usage);
                const plan = autostartPlan(process.platform, ctx.selfCommand);
                if (plan === null) ctx.fail(L.autostartUnsupported);
                if (arg === "on") console.log(L.autostartOn(enableAutostart(plan)));
                else console.log(L.autostartOff(disableAutostart(plan)));
                return;
            }
        default:
            ctx.fail(L.usage);
    }
}
