// Adapted from Open Cross-session, Copyright (c) 2026 leeguooooo, MIT. See LICENSE.upstream.
import { randomBytes, randomUUID } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { constantTimeHexEqual, fingerprintOf, generateIdentity, identityFromPkcs8, PAIR_TOKEN_BYTES, tokenDigest } from "./lan-crypto.mjs";
import { acquireLock, roomHome } from "./state-lock.mjs";
export const PEER_LABEL_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
export const FINGERPRINT_RE = /^[a-z2-7]{52}$/;
export const LAN_DEFAULT_PORT = 47890;
export const PAIR_OFFER_TTL_MS = 10 * 60 * 1000;
export const PAIR_MAX_FAILURES = 5;
export const DEFAULT_PEER_TTL_MS = 8 * 60 * 60 * 1000;
export function lanDir(env = process.env) {
    return join(roomHome(env), "lan");
}
function ensureDir(path) {
    mkdirSync(path, {
        recursive: true,
        mode: 0o700
    });
    const dir = lstatSync(path);
    if (!dir.isDirectory() || typeof process.getuid === "function" && (dir.uid !== process.getuid() || (dir.mode & 0o077) !== 0)) throw new LanStateError("LAN state directory is not private: " + path);
}
export class LanStateError extends Error {
}
function assertPrivateFile(path) {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new LanStateError(`${path} is not a regular file`);
    if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
        throw new LanStateError(`${path} is not owned by the current user`);
    }
    if (process.platform !== "win32" && (stat.mode & 0o077) !== 0) {
        throw new LanStateError(`${path} is accessible by other users (mode ${(stat.mode & 0o777).toString(8)}); run: chmod 600 ${path}`);
    }
}
function readPrivateJson(path) {
    try {
        lstatSync(path);
    } catch (error) {
        if (error.code === "ENOENT") return null;
        throw error;
    }
    assertPrivateFile(path);
    return JSON.parse(readFileSync(path, "utf8"));
}
function writePrivateJson(path, value) {
    const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
    try {
        writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, {
            flag: "wx",
            mode: 0o600
        });
        renameSync(tmp, path);
    } finally{
        try {
            unlinkSync(tmp);
        } catch  {}
    }
}
function withLock(name, env, fn) {
    ensureDir(lanDir(env));
    const unlock = acquireLock(join(lanDir(env), `${name}.lock`), env);
    try {
        return fn();
    } finally{
        unlock();
    }
}
export function loadOrCreateIdentity(env = process.env) {
    const dir = lanDir(env);
    ensureDir(dir);
    const path = join(dir, "identity.json");
    for(let attempt = 0; attempt < 3; attempt++){
        const existing = readPrivateJson(path);
        if (existing !== null) {
            if (existing.v !== 1 || typeof existing.ed25519_pkcs8 !== "string") {
                throw new LanStateError(`${path} is malformed`);
            }
            return identityFromPkcs8(existing.ed25519_pkcs8);
        }
        const { identity, pkcs8 } = generateIdentity();
        try {
            const fd = openSync(path, "wx", 0o600);
            try {
                writeFileSync(fd, `${JSON.stringify({
                    v: 1,
                    ed25519_pkcs8: pkcs8,
                    fingerprint: identity.fingerprint,
                    created_at: new Date().toISOString()
                }, null, 2)}\n`);
            } finally{
                closeSync(fd);
            }
            return identity;
        } catch (error) {
            if (error.code !== "EEXIST") throw error;
        }
    }
    throw new LanStateError(`could not create ${path}`);
}
export function defaultInstanceName() {
    const base = hostname().split(".")[0].toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
    return sanitizePeerLabel(base) ?? "room";
}
export function sanitizePeerLabel(raw) {
    const cleaned = raw.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32).replace(/-+$/, "");
    return PEER_LABEL_RE.test(cleaned) ? cleaned : null;
}
export function loadLanConfig(env = process.env) {
    const raw = readPrivateJson(join(lanDir(env), "config.json"));
    return {
        name: typeof raw?.name === "string" && PEER_LABEL_RE.test(raw.name) ? raw.name : defaultInstanceName(),
        port: Number.isInteger(raw?.port) && raw.port > 0 && raw.port < 65536 ? raw.port : LAN_DEFAULT_PORT,
        bind: typeof raw?.bind === "string" && raw.bind !== "" ? raw.bind : "0.0.0.0",
        discover: raw?.discover !== false
    };
}
export function saveLanConfig(config, env = process.env) {
    ensureDir(lanDir(env));
    writePrivateJson(join(lanDir(env), "config.json"), config);
}
export const DEFAULT_PEER_GRANT = {
    ttl_ms: DEFAULT_PEER_TTL_MS,
    uses: null
};
export function grantTerms(grant, now = Date.now()) {
    return {
        ...grant.ttl_ms === null ? {} : {
            expires_at: new Date(now + grant.ttl_ms).toISOString()
        },
        ...grant.uses === null ? {} : {
            uses_left: grant.uses
        }
    };
}
export function isPeerGrant(value) {
    if (typeof value !== "object" || value === null) return false;
    const g = value;
    const ok = (v)=>v === null || Number.isInteger(v) && v > 0;
    return ok(g.ttl_ms) && ok(g.uses);
}
export function peerActive(peer, now = Date.now()) {
    if (peer.expires_at !== undefined && !(Date.parse(peer.expires_at) > now)) return false;
    return peer.uses_left === undefined || peer.uses_left > 0;
}
function peersPath(env) {
    return join(lanDir(env), "peers.json");
}
function isPeer(value) {
    if (typeof value !== "object" || value === null) return false;
    const p = value;
    if (typeof p.label !== "string" || !PEER_LABEL_RE.test(p.label)) return false;
    if (typeof p.key !== "string" || typeof p.fingerprint !== "string" || !FINGERPRINT_RE.test(p.fingerprint)) return false;
    const raw = Buffer.from(p.key, "base64");
    if (raw.length !== 32 || fingerprintOf(raw) !== p.fingerprint) return false;
    if (p.expires_at !== undefined && (typeof p.expires_at !== "string" || Number.isNaN(Date.parse(p.expires_at)))) return false;
    if (p.uses_left !== undefined && (!Number.isInteger(p.uses_left) || p.uses_left < 0)) return false;
    return typeof p.name === "string" && Array.isArray(p.addrs) && p.addrs.every((a)=>typeof a === "string") && typeof p.paired_at === "string";
}
export function listPeers(env = process.env) {
    const raw = readPrivateJson(peersPath(env));
    if (raw === null) return [];
    if (raw.v !== 1 || !Array.isArray(raw.peers)) throw new LanStateError(`${peersPath(env)} is malformed`);
    const peers = raw.peers.filter(isPeer);
    if (peers.length !== raw.peers.length) throw new LanStateError(`${peersPath(env)} has malformed entries`);
    return peers;
}
function savePeers(peers, env) {
    writePrivateJson(peersPath(env), {
        v: 1,
        peers
    });
}
export function activePeers(env = process.env, now = Date.now()) {
    return listPeers(env).filter((peer)=>peerActive(peer, now));
}
export function peerInactiveReason(peer, now = Date.now()) {
    if (peer.expires_at !== undefined && !(Date.parse(peer.expires_at) > now)) return "expired";
    if (peer.uses_left !== undefined && peer.uses_left <= 0) return "used-up";
    return null;
}
export const PEER_EXPIRY_WARN_MS = 30 * 60 * 1000;
export function peerExpiringSoon(peer, now = Date.now()) {
    if (!peerActive(peer, now) || peer.expires_at === undefined) return false;
    return Date.parse(peer.expires_at) - now <= PEER_EXPIRY_WARN_MS;
}
export function findPeerByFingerprint(fp, env = process.env) {
    return activePeers(env).find((peer)=>peer.fingerprint === fp) ?? null;
}
export function findPeer(query, env = process.env) {
    const peers = listPeers(env);
    const lower = query.toLowerCase();
    const byLabel = peers.find((peer)=>peer.label === lower);
    if (byLabel !== undefined) return byLabel;
    if (/^[a-z2-7]{8,52}$/.test(lower)) {
        const matches = peers.filter((peer)=>peer.fingerprint.startsWith(lower));
        if (matches.length === 1) return matches[0];
    }
    return null;
}
function uniqueLabel(wanted, peers, fp) {
    const taken = new Set(peers.filter((peer)=>peer.fingerprint !== fp).map((peer)=>peer.label));
    if (!taken.has(wanted)) return wanted;
    for(let i = 2;; i++){
        const suffix = `-${i}`;
        const candidate = `${wanted.slice(0, 32 - suffix.length)}${suffix}`;
        if (!taken.has(candidate)) return candidate;
    }
}
export function trustPeer(input, env = process.env) {
    return withLock("peers", env, ()=>{
        const peers = listPeers(env);
        const fp = fingerprintOf(input.key);
        const existing = peers.find((peer)=>peer.fingerprint === fp);
        const wanted = input.label ?? existing?.label ?? sanitizePeerLabel(input.name) ?? "peer";
        const peer = {
            label: uniqueLabel(wanted, peers, fp),
            key: input.key.toString("base64"),
            fingerprint: fp,
            name: sanitizePeerLabel(input.name) ?? "peer",
            addrs: [
                ...new Set([
                    ...input.addr === undefined ? [] : [
                        input.addr
                    ],
                    ...existing?.addrs ?? []
                ])
            ].slice(0, 4),
            paired_at: existing?.paired_at ?? new Date().toISOString(),
            last_seen: new Date().toISOString(),
            ...input.terms?.expires_at === undefined ? {} : {
                expires_at: input.terms.expires_at
            },
            ...input.terms?.uses_left === undefined ? {} : {
                uses_left: input.terms.uses_left
            }
        };
        savePeers([
            ...peers.filter((p)=>p.fingerprint !== fp),
            peer
        ], env);
        return peer;
    });
}
export function notePeerAddress(fp, addr, env = process.env) {
    withLock("peers", env, ()=>{
        const peers = listPeers(env);
        const peer = peers.find((p)=>p.fingerprint === fp);
        if (peer === undefined || !peerActive(peer)) return;
        peer.addrs = [
            ...new Set([
                addr,
                ...peer.addrs
            ])
        ].slice(0, 4);
        peer.last_seen = new Date().toISOString();
        savePeers(peers, env);
    });
}
export function consumePeerUse(fp, env = process.env) {
    return withLock("peers", env, ()=>{
        const peers = listPeers(env);
        const peer = peers.find((p)=>p.fingerprint === fp);
        if (peer === undefined || !peerActive(peer)) return false;
        if (peer.uses_left === undefined) return true;
        peer.uses_left--;
        savePeers(peers, env);
        return true;
    });
}
export function setPeerTerms(fp, terms, env = process.env) {
    return withLock("peers", env, ()=>{
        const peers = listPeers(env);
        const at = peers.findIndex((p)=>p.fingerprint === fp);
        if (at < 0) return null;
        const { expires_at: _e, uses_left: _u, ...rest } = peers[at];
        const next = {
            ...rest,
            ...terms
        };
        peers[at] = next;
        savePeers(peers, env);
        return next;
    });
}
export function removePeer(fp, env = process.env) {
    return withLock("peers", env, ()=>{
        const peers = listPeers(env);
        const rest = peers.filter((peer)=>peer.fingerprint !== fp);
        if (rest.length === peers.length) return false;
        savePeers(rest, env);
        return true;
    });
}
function offersDir(env) {
    return join(lanDir(env), "offers");
}
export function createPairOffer(input, env = process.env) {
    ensureDir(offersDir(env));
    const token = randomBytes(PAIR_TOKEN_BYTES);
    const now = Date.now();
    const offer = {
        v: 1,
        id: randomUUID(),
        ...input.mode === undefined ? {} : {
            mode: input.mode
        },
        ...input.grant === undefined ? {} : {
            grant: input.grant
        },
        token_sha256: tokenDigest(token),
        ...input.label === undefined ? {} : {
            label: input.label
        },
        created_at: new Date(now).toISOString(),
        expires_at: new Date(now + (input.ttlMs ?? PAIR_OFFER_TTL_MS)).toISOString(),
        failures: 0,
        status: "open"
    };
    writePrivateJson(join(offersDir(env), `${offer.id}.json`), offer);
    return {
        offer,
        token
    };
}
export function loadPairOffer(id, env = process.env) {
    if (!/^[0-9a-f-]{36}$/.test(id)) return null;
    try {
        return readPrivateJson(join(offersDir(env), `${id}.json`));
    } catch  {
        return null;
    }
}
function listOffers(env) {
    let files;
    try {
        files = readdirSync(offersDir(env));
    } catch  {
        return [];
    }
    const offers = [];
    for (const file of files){
        if (!file.endsWith(".json")) continue;
        const offer = loadPairOffer(file.slice(0, -5), env);
        if (offer !== null && offer.v === 1) offers.push(offer);
    }
    return offers;
}
export function openPairOffers(env = process.env, now = Date.now()) {
    return listOffers(env).filter((offer)=>offer.status === "open" && Date.parse(offer.expires_at) > now);
}
export function redeemPairOffer(token, onHit, env = process.env, now = Date.now()) {
    return withLock("offers", env, ()=>{
        const open = openPairOffers(env, now).filter((offer)=>(offer.mode ?? "code") === "code");
        if (open.length === 0) return {
            ok: false,
            reason: "no-offer"
        };
        const digest = tokenDigest(token);
        let hit = null;
        for (const offer of open){
            if (constantTimeHexEqual(offer.token_sha256, digest)) hit = offer;
        }
        if (hit !== null) {
            const peer = onHit(hit);
            const done = {
                ...hit,
                status: "paired",
                peer: {
                    label: peer.label,
                    fingerprint: peer.fingerprint,
                    name: peer.name
                }
            };
            writePrivateJson(join(offersDir(env), `${hit.id}.json`), done);
            return {
                ok: true,
                offer: done,
                peer
            };
        }
        for (const offer of open){
            offer.failures++;
            if (offer.failures >= PAIR_MAX_FAILURES) offer.status = "burned";
            writePrivateJson(join(offersDir(env), `${offer.id}.json`), offer);
        }
        return {
            ok: false,
            reason: "bad-code"
        };
    });
}
export function offerTerms(offer, now = Date.now()) {
    return offer.grant === undefined ? {} : grantTerms(offer.grant, now);
}
export const PAIR_REQUEST_WAIT_MS = 75_000;
export function submitPairRequest(input, env = process.env, now = Date.now()) {
    return withLock("offers", env, ()=>{
        const offer = openPairOffers(env, now).filter((o)=>o.mode === "approve").sort((a, b)=>b.created_at.localeCompare(a.created_at))[0];
        if (offer === undefined) return {
            ok: false,
            reason: "no-offer"
        };
        if (offer.request !== undefined && now - Date.parse(offer.request.at) < PAIR_REQUEST_WAIT_MS + 5_000) {
            return {
                ok: false,
                reason: "busy"
            };
        }
        const request = {
            ...input,
            id: randomUUID(),
            at: new Date(now).toISOString()
        };
        const { decision: _d, ...rest } = offer;
        writePrivateJson(join(offersDir(env), `${offer.id}.json`), {
            ...rest,
            request
        });
        return {
            ok: true,
            offerId: offer.id,
            requestId: request.id
        };
    });
}
export function decidePairRequest(offerId, requestId, approved, env = process.env) {
    return withLock("offers", env, ()=>{
        const offer = loadPairOffer(offerId, env);
        if (offer === null || offer.status !== "open" || offer.request?.id !== requestId || offer.decision !== undefined) return false;
        writePrivateJson(join(offersDir(env), `${offerId}.json`), {
            ...offer,
            decision: {
                request_id: requestId,
                approved
            }
        });
        return true;
    });
}
export function settlePairRequest(offerId, requestId, onApprove, giveUp, env = process.env) {
    return withLock("offers", env, ()=>{
        const offer = loadPairOffer(offerId, env);
        if (offer === null || offer.request?.id !== requestId) return {
            state: "gone"
        };
        const path = join(offersDir(env), `${offerId}.json`);
        const { request: _r, decision: _d, ...rest } = offer;
        if (offer.decision?.request_id === requestId && offer.decision.approved && offer.status === "open") {
            const peer = onApprove(offer, offer.request);
            const done = {
                ...offer,
                status: "paired",
                peer: {
                    label: peer.label,
                    fingerprint: peer.fingerprint,
                    name: peer.name
                }
            };
            writePrivateJson(path, done);
            return {
                state: "approved",
                offer: done,
                peer
            };
        }
        if (offer.decision?.request_id === requestId) {
            writePrivateJson(path, rest);
            return {
                state: "rejected"
            };
        }
        if (giveUp || offer.status !== "open" || Date.parse(offer.expires_at) <= Date.now()) {
            if (offer.status === "open") writePrivateJson(path, rest);
            return {
                state: "timeout"
            };
        }
        return {
            state: "pending"
        };
    });
}
export function closePairOffer(id, env = process.env) {
    return withLock("offers", env, ()=>{
        const offer = loadPairOffer(id, env);
        try {
            unlinkSync(join(offersDir(env), `${id}.json`));
        } catch  {}
        return offer;
    });
}
export function daemonStatePath(env = process.env) {
    return join(lanDir(env), "daemon.json");
}
export function daemonLogPath(env = process.env) {
    return join(lanDir(env), "daemon.log");
}
export function writeDaemonState(state, env = process.env) {
    ensureDir(lanDir(env));
    writePrivateJson(daemonStatePath(env), state);
}
export function clearDaemonState(pid, env = process.env) {
    const state = readDaemonState(env);
    if (state !== null && state.pid !== pid) return;
    try {
        unlinkSync(daemonStatePath(env));
    } catch  {}
}
export function readDaemonState(env = process.env) {
    try {
        const raw = readPrivateJson(daemonStatePath(env));
        return raw !== null && Number.isInteger(raw.pid) && raw.pid > 1 ? raw : null;
    } catch  {
        return null;
    }
}
export function liveDaemonState(env = process.env) {
    const state = readDaemonState(env);
    if (state === null) return null;
    try {
        process.kill(state.pid, 0);
        return state;
    } catch (error) {
        return error.code === "ESRCH" ? null : state;
    }
}
