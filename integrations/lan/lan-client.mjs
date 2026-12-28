// Adapted from Open Cross-session, Copyright (c) 2026 leeguooooo, MIT. See LICENSE.upstream.
import { address as roomAddress } from "../../lib/identity.mjs";
import { singleLine } from "../../lib/terminal-output.mjs";
import { base32, decodePairingCode, LanProtocolError } from "./lan-crypto.mjs";
import { scanLan } from "./lan-discovery.mjs";
import { liveDaemonState, loadLanConfig, notePeerAddress, PAIR_REQUEST_WAIT_MS, trustPeer } from "./lan-store.mjs";
import { connectSecure, parseHostPort } from "./lan-wire.mjs";
export const LAN_REQUEST_TIMEOUT_MS = 45_000;
export class LanClientError extends Error {
    code;
    mismatches;
    constructor(code, message, mismatches = []){
        super(message), this.code = code, this.mismatches = mismatches;
        this.name = "LanClientError";
    }
}
async function tryConnect(addrs, identity, expect, env, mismatches) {
    const listenPort = liveDaemonState(env)?.port ?? null;
    for (const addr of addrs){
        const parsed = parseHostPort(addr);
        if (parsed === null) continue;
        try {
            const conn = await connectSecure(parsed, identity, expect, {
                listenPort
            });
            return {
                conn,
                addr
            };
        } catch (error) {
            if (error instanceof LanProtocolError && error.code === "peer-key-mismatch") mismatches.push(addr);
        }
    }
    return null;
}
export async function connectPeer(peer, identity, env = process.env, options = {}) {
    const expect = {
        kind: "fingerprint",
        fingerprint: peer.fingerprint
    };
    const mismatches = [];
    let hit = await tryConnect(peer.addrs, identity, expect, env, mismatches);
    if (hit === null) {
        const found = await scanLan({
            timeoutMs: options.scanTimeoutMs ?? 1500
        }, env);
        const candidates = found.filter((instance)=>instance.fingerprint === peer.fingerprint).map((instance)=>`${instance.host}:${instance.port}`).filter((addr)=>!peer.addrs.includes(addr)).slice(0, 4);
        hit = await tryConnect(candidates, identity, expect, env, mismatches);
    }
    if (hit === null) {
        throw new LanClientError("offline", `peer ${peer.label} is not reachable`, mismatches);
    }
    try {
        notePeerAddress(peer.fingerprint, hit.addr, env);
        return hit.conn;
    } catch (error) {
        hit.conn.channel.destroy();
        throw error;
    }
}
async function request(conn, body, timeoutMs) {
    try {
        conn.channel.send(body);
        const reply = await conn.channel.receive(timeoutMs);
        if (typeof reply !== "object" || reply === null || typeof reply.ok !== "boolean") {
            throw new LanProtocolError("bad-frame", "malformed reply");
        }
        return reply;
    } finally{
        conn.channel.close();
    }
}
export async function pairWithCode(code, identity, options, env = process.env) {
    const decoded = decodePairingCode(code);
    if (decoded === null) throw new LanClientError("bad-code", "malformed pairing code");
    let addrs;
    if (options.addr !== undefined) {
        if (parseHostPort(options.addr) === null) throw new LanClientError("bad-addr", `bad address ${options.addr} (want host:port)`);
        addrs = [
            options.addr
        ];
    } else {
        const found = await scanLan({
            timeoutMs: options.scanTimeoutMs ?? 2000
        }, env);
        const prefix = decoded.fpPrefix;
        const wanted = base32(prefix).slice(0, 12);
        addrs = found.filter((instance)=>instance.fingerprint.startsWith(wanted)).map((i)=>`${i.host}:${i.port}`).slice(0, 4);
        if (addrs.length === 0) {
            throw new LanClientError("not-found", "no Room instance with that pairing code answered on the LAN");
        }
    }
    const mismatches = [];
    const hit = await tryConnect(addrs, identity, {
        kind: "prefix",
        prefix: decoded.fpPrefix
    }, env, mismatches);
    if (hit === null) {
        throw new LanClientError(mismatches.length > 0 ? "key-mismatch" : "offline", "could not reach the issuing machine", mismatches);
    }
    if (hit.conn.serverFingerprint === identity.fingerprint) {
        hit.conn.channel.destroy();
        throw new LanClientError("self", "that pairing code belongs to this machine");
    }
    let name;
    try {
        name = loadLanConfig(env).name;
    } catch (error) {
        hit.conn.channel.destroy();
        throw error;
    }
    const reply = await request(hit.conn, {
        op: "pair",
        token: decoded.token.toString("base64"),
        name
    }, LAN_REQUEST_TIMEOUT_MS);
    if (reply.ok !== true) throw new LanClientError(String(reply.error ?? "failed"), `pairing refused: ${String(reply.error)}`);
    return savePairedPeer(hit, reply, options.label, env);
}
function savePairedPeer({conn, addr}, reply, label, env) {
    const peer = trustPeer({
        key: conn.serverKey,
        name: typeof reply.name === 'string' ? reply.name : conn.serverName,
        label,
        addr,
        terms: replyTerms(reply)
    }, env);
    return {peer, addr};
}
export function replyTerms(reply) {
    const terms = {};
    if (reply.expires_at !== undefined) {
        const expires = typeof reply.expires_at === 'string' ? Date.parse(reply.expires_at) : NaN;
        if (!Number.isFinite(expires)) throw new LanProtocolError('bad-frame', 'invalid pairing expiry');
        terms.expires_at = new Date(expires).toISOString();
    }
    if (reply.uses !== undefined) {
        if (!Number.isSafeInteger(reply.uses) || reply.uses < 0 || reply.uses > 1000) {
            throw new LanProtocolError('bad-frame', 'invalid pairing use limit');
        }
        terms.uses_left = reply.uses;
    }
    return terms;
}
export const PAIR_TARGET_RE = /^[a-z2-7]{16,52}$/;
export async function pairByRequest(target, identity, options, env = process.env) {
    const prefix = target.toLowerCase();
    if (!PAIR_TARGET_RE.test(prefix)) throw new LanClientError("bad-target", `bad pairing target ${target}`);
    if (identity.fingerprint.startsWith(prefix)) throw new LanClientError("self", "that is this machine's own key");
    const given = options.addrs ?? [];
    for (const addr of given){
        if (parseHostPort(addr) === null) throw new LanClientError("bad-addr", `bad address ${addr} (want host:port)`);
    }
    const expect = {
        kind: "fp-prefix",
        prefix
    };
    const mismatches = [];
    let hit = await tryConnect(given, identity, expect, env, mismatches);
    if (hit === null) {
        const found = await scanLan({
            timeoutMs: options.scanTimeoutMs ?? 2000
        }, env);
        const candidates = found.filter((instance)=>instance.fingerprint.startsWith(prefix)).map((instance)=>`${instance.host}:${instance.port}`).filter((addr)=>!given.includes(addr)).slice(0, 4);
        hit = await tryConnect(candidates, identity, expect, env, mismatches);
    }
    if (hit === null) {
        throw new LanClientError(mismatches.length > 0 ? "key-mismatch" : "not-found", "could not reach the machine that sent the pairing text", mismatches);
    }
    let name;
    try {
        options.onSas?.(hit.conn.sas, cleanText(hit.conn.serverName, 64));
        name = loadLanConfig(env).name;
    } catch (error) {
        hit.conn.channel.destroy();
        throw error;
    }
    const reply = await request(hit.conn, {
        op: "pair-request",
        name
    }, PAIR_REQUEST_WAIT_MS + 15_000);
    if (reply.ok !== true) {
        const code = typeof reply.error === "string" && /^[a-z-]{1,32}$/.test(reply.error) ? reply.error : "failed";
        throw new LanClientError(code, `pairing refused: ${code}`);
    }
    return savePairedPeer(hit, reply, options.label, env);
}
function cleanText(value, max) {
    return singleLine(value).slice(0, max);
}
export async function remoteWho(peer, identity, env = process.env) {
    const conn = await connectPeer(peer, identity, env, {
        scanTimeoutMs: 1000
    });
    if (!conn.paired) {
        conn.channel.destroy();
        throw new LanClientError("unpaired", `peer ${peer.label} refused this machine (its trust for this machine expired, was used up, or was removed)`);
    }
    const reply = await request(conn, {
        op: "who"
    }, 15_000);
    if (reply.ok !== true || !Array.isArray(reply.entries)) {
        throw new LanClientError(String(reply.error ?? "failed"), `who refused: ${String(reply.error)}`);
    }
    const clean = (value, max)=>typeof value === "string" ? cleanText(value, max) : undefined;
    const entries = [];
    const visible = reply.entries.slice(0, 200);
    for (const raw of visible){
        const e = raw;
        if (!raw || typeof raw !== "object" || typeof e.address !== "string") continue;
        let address;
        try {
            address = roomAddress(e.address);
        } catch  {
            continue;
        }
        if (address.startsWith("lan:")) continue;
        const kind = address.split(":", 1)[0];
        const status = clean(e.status, 16);
        const label = typeof e.label === "string" && /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(e.label) ? e.label : undefined;
        entries.push({
            address,
            kind,
            ...typeof e.short === 'string' && /^[a-z0-9][a-z0-9._-]{0,127}$/i.test(e.short) ? {short:e.short} : {},
            ...status === undefined ? {} : {
                status
            },
            ...label === undefined ? {} : {
                label
            }
        });
    }
    return {
        name: clean(reply.name, 64) ?? peer.name,
        ...(reply.truncated === true || visible.length < reply.entries.length ? {truncated:true} : {}),
        entries
    };
}
