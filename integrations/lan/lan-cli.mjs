// Adapted from Open Cross-session, Copyright (c) 2026 leeguooooo, MIT. See LICENSE.upstream.
import { isIP } from "node:net";
import { spawn } from "node:child_process";
import { readFileSync, unlinkSync } from 'node:fs';
import { join } from "node:path";
import { atomicWriteFile } from "../../lib/fs-store.mjs";
import { stripHostSessionEnv } from "../../lib/identity.mjs";
import { lanMessages } from "./i18n-lan.mjs";
import { encodePairingCode, fingerprintDigest, formatSas, shortFingerprint } from "./lan-crypto.mjs";
import { LAN_DAEMON_COMMAND } from "./lan-daemon.mjs";
import { autostartPlan, autostartState, disableAutostart, enableAutostart } from "./lan-autostart.mjs";
import { localIpv4Addresses, scanLan } from "./lan-discovery.mjs";
import { formatHostPort } from './lan-wire.mjs';
import { singleLine, terminalBody } from '../../lib/terminal-output.mjs';
import { LanClientError, pairByRequest, pairWithCode, PAIR_TARGET_RE, remoteWho } from "./lan-client.mjs";
import { createPairOffer, decidePairRequest, DEFAULT_PEER_GRANT, grantTerms, peerActive, peerExpiringSoon, peerInactiveReason, setPeerTerms, daemonLogPath, closePairOffer, findPeer, lanDir, liveDaemonState, listPeers, loadLanConfig, loadOrCreateIdentity, loadPairOffer, openPairOffers, PAIR_OFFER_TTL_MS, PEER_LABEL_RE, removePeer, saveLanConfig, LanStateError } from "./lan-store.mjs";
function line(text) { console.log(singleLine(text)); }

function report(ctx, result, ...lines) {
    if (ctx.flags.has('json')) console.log(JSON.stringify(result));
    else lines.forEach(line);
}

// Invitations and SAS prompts must be visible while the operation waits. Keep stdout for its JSON receipt.
function pairingNote(ctx, message) {
    const stream = ctx.flags.has('json') ? process.stderr : process.stdout;
    stream.write(terminalBody(message) + '\n');
}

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
function expiringNote(lang, peer, now = Date.now()) {
    if (!peerExpiringSoon(peer, now)) return null;
    return lanMessages(lang).peerExpiringSoon(peer.label, formatSpan(Date.parse(peer.expires_at) - now), formatStamp(peer.expires_at));
}
function rejectedMessage(lang, peer) {
    let me = "?";
    try {
        me = loadLanConfig().name;
    } catch  {}
    return lanMessages(lang).rejectedByPeer(peer.label, me);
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
async function lanUp(ctx) {
    const L = lanMessages(ctx.lang);
    const running = liveDaemonState();
    if (running !== null) {
        return report(ctx, {running:true, already_running:true, pid:running.pid, port:running.port}, L.upAlready(running.pid, running.port));
    }
    const config = guarded(ctx, ()=>loadLanConfig());
    const port = flagString(ctx, "port");
    if (port !== undefined) {
        const n = /^\d+$/.test(port) ? Number(port) : NaN;
        if (!Number.isInteger(n) || n < 0 || n > 65535) ctx.fail(L.badPort(port));
        config.port = n;
    }
    const bind = flagString(ctx, "bind");
    if (bind !== undefined) {
        if (!bind || (!isIP(bind) && bind !== "localhost")) ctx.fail(L.badBind(bind));
        config.bind = bind;
    }
    const name = flagString(ctx, "name");
    if (name !== undefined) {
        if (!PEER_LABEL_RE.test(name)) ctx.fail(L.badLabel(name));
        config.name = name;
    }
    if (ctx.flags.has("no-discover") && ctx.flags.has("discover")) ctx.fail(L.usage);
    if (ctx.flags.has("no-discover")) config.discover = false;
    if (ctx.flags.has("discover")) config.discover = true;
    const prevConfig = guarded(ctx, ()=>loadLanConfig());
    guarded(ctx, ()=>saveLanConfig(config));
    const id = identity(ctx);
    const env = stripHostSessionEnv(process.env);
    if (ctx.standalone) delete env.BUN_BE_BUN;
    const [cmd, ...args] = ctx.selfCommand;
    const child = spawn(cmd, [
        ...args,
        LAN_DAEMON_COMMAND
    ], {
        stdio: "ignore",
        env,
        detached: true
    });
    let spawnErr = null;
    child.on("error", (err) => { spawnErr = err; });
    child.unref();
    const deadline = Date.now() + 5000;
    while(Date.now() < deadline){
        const state = liveDaemonState();
        if (state !== null && state.pid === child.pid) {
            return report(ctx, {running:true, already_running:false, pid:state.pid, name:state.name, port:state.port, bind:state.bind, discover:state.discover},
                L.upStarted(state.name, state.port, shortFingerprint(id.fingerprint), state.discover));
        }
        if (spawnErr || child.exitCode !== null || child.signalCode !== null) break;
        await new Promise((resolve)=>setTimeout(resolve, 100));
    }
    try { saveLanConfig(prevConfig); } catch {}
    let tail = "";
    try {
        tail = readFileSync(daemonLogPath(), "utf8").trim().split("\n").slice(-3).join("\n");
    } catch  {}
    ctx.fail(L.upFailed(tail === "" ? L.upNoState : tail));
}
async function lanDown(ctx) {
    const L = lanMessages(ctx.lang);
    const state = liveDaemonState();
    if (state === null) {
        return report(ctx, {running:false, stopped:false}, L.downNotRunning);
    }
    const stopFile = join(lanDir(), "stop-" + state.pid);
    atomicWriteFile(stopFile, state.started_at, {
        mode: 0o600
    });
    try {
        const deadline = Date.now() + 3000;
        while(Date.now() < deadline && liveDaemonState() !== null){
            await new Promise((resolve)=>setTimeout(resolve, 100));
        }
        if (liveDaemonState() !== null) ctx.fail(L.downFailed);
    } finally {
        try { unlinkSync(stopFile); } catch {}
    }
    report(ctx, {running:false, stopped:true, pid:state.pid}, L.downDone(state.pid));
}
function lanStatus(ctx) {
    const L = lanMessages(ctx.lang);
    const state = liveDaemonState();
    const id = identity(ctx);
    const allPeers = guarded(ctx, ()=>listPeers());
    const now = Date.now();
    const peers = allPeers.filter(peer => peerActive(peer, now));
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
    if (ctx.human) {
        const zh = ctx.lang === 'zh';
        line('Room LAN  ' + (state ? L.running : L.stopped));
        if (state) {
            if (state.name) line((zh ? '本机  ' : 'Device  ') + state.name);
            const endpoint = typeof state.bind === 'string' ? formatHostPort(state.bind, state.port) : 'TCP ' + (state.port ?? '?');
            line((zh ? '监听  ' : 'Listening  ') + endpoint + '  PID ' + state.pid);
            if (typeof state.discover === 'boolean') line(L.discovery(state.discover));
            if (ctx.flags.has('verbose') && state.version) line((zh ? '版本  ' : 'Version  ') + state.version);
            if (ctx.flags.has('verbose') && state.started_at) line((zh ? '启动时间  ' : 'Started  ') + state.started_at);
        } else line(zh ? '启动  room lan up' : 'Start  room lan up');
    } else line(state === null ? L.statusStopped : L.statusRunning({
        pid: state.pid,
        name: state.name,
        bind: state.bind,
        port: state.port,
        endpoint: typeof state.bind === 'string' ? formatHostPort(state.bind, state.port) : undefined,
        discover: state.discover,
        version: state.version,
        started: state.started_at
    }));
    line(L.statusIdentity(id.fingerprint));
    line(L.statusPeers(peers.length));
    const inactive = allPeers.length - peers.length;
    if (inactive > 0) line(L.statusInactivePeers(inactive));
    if (offers.length > 0) line(L.statusOffers(offers.length));
    const plan = autostartPlan(process.platform, ctx.selfCommand);
    let autostart = 'off';
    try { autostart = autostartState(plan); } catch {}
    line(L.statusAutostart(autostart));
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
        line(L.peersNone);
        return;
    }
    for (const p of peers){
        line(L.peerLine(p.label, p.name, shortFingerprint(p.fingerprint), p.addrs[0] ?? "?", p.last_seen ?? "?", describeTerms(ctx.lang, p, now)));
        if (!peerActive(p, now)) line(L.peerRenewHint(p.label));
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
    report(ctx, {peer:updated.label, expires_at:updated.expires_at ?? null, uses_left:updated.uses_left ?? null},
        L.trustUpdated(updated.label, describeTerms(ctx.lang, updated)), L.trustLocalOnly);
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
    const { offer, token } = guarded(ctx, ()=>createPairOffer({
        ...label === undefined ? {} : {
            label
        },
        mode,
        grant
    }));
    const minutes = Math.round(PAIR_OFFER_TTL_MS / 60000);
    const hosts = !state.bind || state.bind === '0.0.0.0' || state.bind === '::'
        ? localIpv4Addresses().filter(ip => !ip.startsWith('169.254.')) : [state.bind];
    const addrs = hosts.map(host => formatHostPort(host, state.port));
    const terms = describeTerms(ctx.lang, grantTerms(grant));
    if (mode === "code") {
        const code = encodePairingCode(fingerprintDigest(id.publicKey), token);
        pairingNote(ctx, L.pairIssued(code, minutes));
        if (addrs.length > 0) pairingNote(ctx, L.pairAddrHint(addrs.map(singleLine).join(", ")));
        pairingNote(ctx, L.pairTermsLine(terms));
    } else {
        pairingNote(ctx, L.pairInvite({
            name: singleLine(state.name),
            target: id.fingerprint.slice(0, 20),
            addrs: addrs.map(singleLine),
            terms,
            minutes
        }));
    }
    pairingNote(ctx, mode === "code" ? L.pairWaiting : L.pairWaitingRequest);
    await waitForOffer(ctx, offer);
}
async function waitForOffer(ctx, offer) {
    const L = lanMessages(ctx.lang);
    const promptOutput = ctx.flags.has('json') ? process.stderr : process.stdout;
    const interactive = process.stdin.isTTY === true && promptOutput.isTTY === true;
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
                pairingNote(ctx, L.pairRequestWithdrawn);
            }
            if (request !== undefined && current.decision === undefined && request.id !== shown) {
                shown = request.id;
                pairingNote(ctx, L.pairRequestShown(singleLine(request.name), singleLine(request.addr ?? "?"), formatSas(request.sas), shortFingerprint(request.fingerprint)));
                if (interactive) {
                    const requestId = request.id;
                    const asked = askYesNo(L.pairAskConfirm, promptOutput);
                    prompt = {
                        requestId,
                        abort: asked.abort
                    };
                    void asked.answer.then((yes)=>{
                        if (prompt?.requestId !== requestId) return;
                        prompt = null;
                        if (yes === null) return;
                        if (!decidePairRequest(offer.id, requestId, yes)) pairingNote(ctx, L.pairRequestWithdrawn);
                        else if (!yes) pairingNote(ctx, L.pairRequestRejected);
                    });
                } else {
                    pairingNote(ctx, L.pairApproveHint(singleLine(request.sas)));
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
        const peer = findPeer(final.peer.label);
        return report(ctx, {paired:true, peer:final.peer.label, name:final.peer.name, fingerprint:final.peer.fingerprint},
            L.pairIssuerDone(final.peer.label, final.peer.name, shortFingerprint(final.peer.fingerprint)),
            ...(peer ? [L.pairTermsLine(describeTerms(ctx.lang, peer))] : []));
    }
    const isApprove = offer.mode === "approve";
    if (stop === "cancelled") {
        report(ctx, {paired:false, cancelled:true}, isApprove ? L.pairInviteCancelled : L.pairCancelled);
        process.exitCode = 130;
        return;
    }
    ctx.fail(stop === "burned" ? L.pairBurned : isApprove ? L.pairInviteExpired : L.pairExpired);
}
function askYesNo(question, stream) {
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
        process.stdin.off("end", onEnd);
        process.stdin.off("close", onEnd);
        process.stdin.pause();
        settle(value);
    };
    const onEnd = ()=>finish(false);
    const onData = (chunk)=>{
        buffer += chunk.toString();
        const nl = buffer.indexOf("\n");
        if (nl >= 0) finish(/^\s*y(es)?\s*$/i.test(buffer.slice(0, nl)));
    };
    stream.write(question);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", onData);
    process.stdin.once("end", onEnd);
    process.stdin.once("close", onEnd);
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
    if (!guarded(ctx, ()=>decidePairRequest(offer.id, offer.request.id, approve))) ctx.fail(L.pairRequestWithdrawn);
    report(ctx, {approved:approve, name:offer.request.name}, approve ? L.approveDone(offer.request.name) : L.pairRequestRejected);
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
        report(ctx, {paired:true, peer:peer.label, name:peer.name, fingerprint:peer.fingerprint, address:used},
            L.pairJoined(peer.label, peer.name, shortFingerprint(peer.fingerprint), used), L.pairTermsLine(describeTerms(ctx.lang, peer)), L.pairCheckFingerprint);
    } catch (error) {
        if (error instanceof LanClientError) {
            ctx.fail(error.mismatches.length > 0 ? L.pairFailed(error.code, L.pairKeyMismatch(error.mismatches.join(", "))) : L.pairFailed(error.code, error.message));
        }
        ctx.fail(L.pairFailed("error", error instanceof Error ? error.message : String(error)));
    }
}
async function lanJoin(ctx, target) {
    const L = lanMessages(ctx.lang);
    if (!PAIR_TARGET_RE.test(target.toLowerCase())) ctx.fail(L.joinBadTarget(target));
    const label = flagString(ctx, "label");
    if (label !== undefined && !PEER_LABEL_RE.test(label)) ctx.fail(L.badLabel(label));
    const rawAddr = flagString(ctx, "addr");
    const addrs = rawAddr === undefined ? [] : rawAddr.split(",").map((a)=>a.trim()).filter((a)=>a !== "");
    if (rawAddr !== undefined && addrs.length === 0) ctx.fail(L.badAddr(rawAddr));
    if (liveDaemonState() === null) pairingNote(ctx, L.joinDaemonHint);
    try {
        const { peer, addr: used } = await pairByRequest(target, identity(ctx), {
            addrs,
            ...label === undefined ? {} : {
                label
            },
            onSas: (sas, serverName)=>pairingNote(ctx, L.joinShowSas(singleLine(serverName), formatSas(sas)))
        });
        report(ctx, {paired:true, peer:peer.label, name:peer.name, fingerprint:peer.fingerprint, address:used},
            L.pairJoined(peer.label, peer.name, shortFingerprint(peer.fingerprint), used), L.pairTermsLine(describeTerms(ctx.lang, peer)));
    } catch (error) {
        if (error instanceof LanClientError) {
            ctx.fail(error.mismatches.length > 0 ? L.pairFailed(error.code, L.pairKeyMismatch(error.mismatches.join(", "))) : L.pairFailed(error.code, L.joinErrorHint(error.code) ?? error.message));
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
        line(L.scanNone);
        return;
    }
    for (const i of found){
        const label = peers.find((p)=>p.fingerprint === i.fingerprint && peerActive(p))?.label ?? null;
        line(L.scanLine(i.name, shortFingerprint(i.fingerprint), i.host, i.port, label));
    }
}
function lanUnpair(ctx, query) {
    const peer = requirePeer(ctx, query, {
        allowExpired: true
    });
    guarded(ctx, ()=>removePeer(peer.fingerprint));
    report(ctx, {unpaired:true, peer:peer.label}, lanMessages(ctx.lang).unpaired(peer.label));
}
function isRejected(error) {
    return error instanceof LanClientError && error.code === "unpaired";
}
async function queryRosters(peers, now) {
    if (peers.length === 0) return [];
    let id = null;
    return Promise.all(peers.map(async peer => {
        const inactive = peerInactiveReason(peer, now);
        if (inactive) return {peer, inactive};
        id ??= loadOrCreateIdentity();
        try {
            return {peer, who: await remoteWho(peer, id)};
        } catch (error) {
            return {peer, error};
        }
    }));
}
function whoJsonRow({peer, inactive, who, error}) {
    const row = {peer: peer.label};
    if (peer.expires_at !== undefined) row.expires_at = peer.expires_at;
    if (inactive) return {...row, error: inactive === 'expired' ? 'trust-expired' : 'trust-used-up'};
    if (!who) {
        if (error instanceof LanClientError && error.mismatches.length > 0) {
            return {...row, error: 'key-mismatch', mismatches: error.mismatches};
        }
        return {...row, error: isRejected(error) ? 'rejected' : 'unavailable'};
    }
    return {
        ...row, ...who,
        entries: who.entries.map(entry => ({...entry, address: `${entry.address}@${peer.label}`}))
    };
}
export async function lanWhoJson() {
    return (await queryRosters(listPeers(), Date.now())).map(whoJsonRow);
}
async function printLanWho(ctx, only) {
    const L = lanMessages(ctx.lang);
    let peers;
    try {
        peers = only === undefined ? listPeers() : [only];
    } catch (error) {
        ctx.fail(L.stateError(error instanceof Error ? error.message : String(error)));
    }
    const now = Date.now();
    const results = await queryRosters(peers, now);
    if (ctx.flags?.has("json")) {
        console.log(JSON.stringify({v: 1, peers: results.map(whoJsonRow)}));
        return;
    }
    if (results.length === 0) line(L.whoNoPeers);
    for (const {peer, inactive, who, error} of results) {
        if (inactive) {
            line(inactive === 'expired' ? L.whoExpired(peer.label, formatStamp(peer.expires_at)) : L.whoUsedUp(peer.label));
            continue;
        }
        const note = expiringNote(ctx.lang, peer, now);
        if (note !== null) line(note);
        if (!who) {
            if (error instanceof LanClientError && error.mismatches.length) line(L.keyMismatch(peer.label, error.mismatches.join(', ')));
            else if (isRejected(error)) line(L.whoRejected(peer.label, rejectedMessage(ctx.lang, peer)));
            else line(L.whoOffline(peer.label, error instanceof Error ? error.message : String(error)));
            continue;
        }
        line(L.whoHeader(peer.label, who.name));
        if (who.entries.length === 0) line(L.whoEmpty);
        for (const e of who.entries) {
            line(L.whoEntry(`${e.address}@${peer.label}`, e.kind, e.status ?? '', e.label ?? ''));
        }
        if (who.truncated) line(L.whoTruncated);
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
    if (extra.length > 0 || (arg !== undefined && ['reject', 'up', 'down', 'status', 'peers', 'scan'].includes(sub))) ctx.fail(L.usage);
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
            return printLanWho(ctx, arg === undefined ? undefined : requirePeer(ctx, arg, { allowExpired: true }));
        case "autostart":
            {
                if (arg !== "on" && arg !== "off") ctx.fail(L.usage);
                const plan = autostartPlan(process.platform, ctx.selfCommand);
                if (arg === 'on') {
                    const path = enableAutostart(plan);
                    return report(ctx, {enabled:true, path}, L.autostartOn(path));
                }
                const removed = disableAutostart(plan);
                return report(ctx, {enabled:false, removed}, L.autostartOff(removed));
            }
        default:
            ctx.fail(L.usage);
    }
}
