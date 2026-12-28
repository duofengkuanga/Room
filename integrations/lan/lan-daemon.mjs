// Adapted from Open Cross-session, Copyright (c) 2026 leeguooooo, MIT. See LICENSE.upstream.
import { appendFileSync, readFileSync, renameSync, statSync, unlinkSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { acquireLock } from "../../lib/fs-store.mjs";
import { HOST_SESSION_ENV_KEYS } from "../../lib/identity.mjs";
import { processIdentity } from "../../lib/process-owner.mjs";
import { singleLine } from "../../lib/terminal-output.mjs";
import { fromB64, LanProtocolError, PAIR_TOKEN_BYTES } from "./lan-crypto.mjs";
import { startDiscoveryResponder } from "./lan-discovery.mjs";
import { clearDaemonState, consumePeerUse, daemonLogPath, findPeerByFingerprint, lanDir, liveDaemonState, loadLanConfig, loadOrCreateIdentity, notePeerAddress, offerTerms, PAIR_REQUEST_WAIT_MS, redeemPairOffer, sanitizePeerLabel, settlePairRequest, submitPairRequest, trustPeer, writeDaemonState } from "./lan-store.mjs";
import { acceptSecure, formatHostPort } from "./lan-wire.mjs";
import { handleLanDm, lanWhoEntries } from "./bridge.mjs";
export const LAN_DAEMON_COMMAND = "_room-lan-daemon";
const MAX_REMOTE_ROSTER = 200;
const MAX_CONNECTIONS = 64;
const MAX_PREAUTH_PER_IP = 8;
const MAX_PREAUTH_TOTAL = 32;
const REQUEST_TIMEOUT_MS = 30_000;
const UNPAIRED_REQUEST_TIMEOUT_MS = 5_000;
const SOCKET_IDLE_MS = 90_000;
const LOG_ROTATE_BYTES = 1024 * 1024;
export const LAN_DAEMON_ENV_STRIP = [...HOST_SESSION_ENV_KEYS];
function handleLanPair(req, client, config, identity, env = process.env) {
    if (client.fingerprint === identity.fingerprint) return {
        ok: false,
        error: "self"
    };
    let token;
    try {
        token = fromB64(req.token, PAIR_TOKEN_BYTES, "token");
    } catch  {
        return {
            ok: false,
            error: "bad-request",
            detail: "token"
        };
    }
    const claimed = typeof req.name === "string" ? sanitizePeerLabel(req.name) ?? "peer" : "peer";
    const redeemed = redeemPairOffer(token, (offer)=>trustPeer({
            key: client.key,
            name: claimed,
            ...offer.label === undefined ? {} : {
                label: offer.label
            },
            ...client.port === null ? {} : {
                addr: formatHostPort(client.host, client.port)
            },
            terms: offerTerms(offer)
        }, env), env);
    if (!redeemed.ok) return {
        ok: false,
        error: redeemed.reason
    };
    return {
        ok: true,
        name: config.name,
        ...termsReply(redeemed.peer)
    };
}
function termsReply(peer) {
    return {
        ...peer.expires_at === undefined ? {} : {
            expires_at: peer.expires_at
        },
        ...peer.uses_left === undefined ? {} : {
            uses: peer.uses_left
        }
    };
}
async function handleLanPairRequest(req, client, config, identity, env = process.env, options = {}) {
    if (client.fingerprint === identity.fingerprint) return {
        ok: false,
        error: "self"
    };
    const name = typeof req.name === "string" ? sanitizePeerLabel(req.name) ?? "peer" : "peer";
    const addr = client.port === null ? undefined : formatHostPort(client.host, client.port);
    const submitted = submitPairRequest({
        fingerprint: client.fingerprint,
        key: client.key.toString("base64"),
        name,
        sas: client.sas,
        ...addr === undefined ? {} : {
            addr
        }
    }, env);
    if (!submitted.ok) return {
        ok: false,
        error: submitted.reason
    };
    const approve = (offer)=>trustPeer({
            key: client.key,
            name,
            ...offer.label === undefined ? {} : {
                label: offer.label
            },
            ...addr === undefined ? {} : {
                addr
            },
            terms: offerTerms(offer)
        }, env);
    const deadline = Date.now() + (options.waitMs ?? PAIR_REQUEST_WAIT_MS);
    for(;;){
        const giveUp = Boolean(options.isClosed?.()) || Date.now() >= deadline;
        const result = settlePairRequest(submitted.offerId, submitted.requestId, approve, giveUp, env);
        if (result.state === "approved") return {
            ok: true,
            name: config.name,
            ...termsReply(result.peer)
        };
        if (result.state === "rejected") return {
            ok: false,
            error: "rejected"
        };
        if (result.state === "timeout") return {
            ok: false,
            error: "timeout"
        };
        if (result.state === "gone") return {
            ok: false,
            error: "cancelled"
        };
        await new Promise((resolve)=>setTimeout(resolve, options.pollMs ?? 250));
    }
}
class RateLimiter {
    capacity;
    perSecond;
    buckets = new Map();
    constructor(capacity, perSecond){
        this.capacity = capacity;
        this.perSecond = perSecond;
    }
    take(key, now = Date.now()) {
        const bucket = this.buckets.get(key) ?? {
            tokens: this.capacity,
            at: now
        };
        bucket.tokens = Math.min(this.capacity, bucket.tokens + Math.max(0, now - bucket.at) / 1000 * this.perSecond);
        bucket.at = now;
        if (bucket.tokens < 1) {
            this.buckets.set(key, bucket);
            return false;
        }
        bucket.tokens -= 1;
        this.buckets.delete(key);
        this.buckets.set(key, bucket);
        if (this.buckets.size > 4096) {
            const refillMs = this.perSecond > 0 ? (this.capacity / this.perSecond) * 1000 : 0;
            for (const [k, b] of this.buckets) {
                if (this.buckets.size <= 3072) break;
                if (now - b.at >= refillMs) this.buckets.delete(k);
            }
            for (const k of this.buckets.keys()) {
                if (this.buckets.size <= 3072) break;
                this.buckets.delete(k);
            }
        }
        return true;
    }
}
const PEER_DAILY_BYTES = 16 * 1024 * 1024;
class DailyQuota {
    limit;
    used = new Map();
    constructor(limit){
        this.limit = limit;
    }
    admit(key, bytes, consumeGrant, now = new Date()) {
        const day = now.toISOString().slice(0, 10);
        const entry = this.used.get(key);
        const current = entry?.day === day ? entry.bytes : 0;
        if (current + bytes > this.limit) return "quota-exceeded";
        const grant = consumeGrant();
        if (!grant) return "unpaired";
        return rolledBack => {
            try {
                if (!rolledBack) this.used.set(key, { day, bytes: current + bytes });
            } finally {
                if (typeof grant === 'function') grant(rolledBack);
            }
        };
    }
}
function daemonLogger(env) {
    const path = daemonLogPath(env);
    return (line)=>{
        try {
            if (statSync(path).size > LOG_ROTATE_BYTES) renameSync(path, `${path}.1`);
        } catch  {}
        try {
            const safe = singleLine(line).slice(0, 500).toLowerCase();
            appendFileSync(path, `${new Date().toISOString()} ${safe}\n`, {
                mode: 0o600
            });
        } catch  {}
    };
}
function normalizeIp(address) {
    return (address ?? "?").replace(/^::ffff:/, "");
}
export async function startLanServer(input) {
    const env = input.env ?? process.env;
    const log = input.log ?? (()=>{});
    const { identity, config } = input;
    const preauth = new Map();
    let preauthTotal = 0;
    const peerLimiter = new RateLimiter(30, 0.5);
    const pairLimiter = new RateLimiter(10, 10 / 60);
    const quota = new DailyQuota(PEER_DAILY_BYTES);
    const handle = async (socket)=>{
        const ip = normalizeIp(socket.remoteAddress);
        socket.setTimeout(SOCKET_IDLE_MS, ()=>socket.destroy());
        socket.on("error", ()=>{});
        const pending = (preauth.get(ip) ?? 0) + 1;
        if (pending > MAX_PREAUTH_PER_IP || preauthTotal >= MAX_PREAUTH_TOTAL) {
            socket.destroy();
            return;
        }
        preauth.set(ip, pending);
        preauthTotal++;
        let released = false;
        const release = ()=>{
            if (released) return;
            released = true;
            preauthTotal--;
            const left = (preauth.get(ip) ?? 1) - 1;
            if (left <= 0) preauth.delete(ip);
            else preauth.set(ip, left);
        };
        try {
            let peer = null;
            const conn = await acceptSecure(socket, identity, (fp)=>{
                peer = findPeerByFingerprint(fp, env);
                return {
                    paired: peer !== null,
                    name: config.name
                };
            });
            if (peer !== null) release();
            const req = await conn.channel.receive(peer !== null ? REQUEST_TIMEOUT_MS : UNPAIRED_REQUEST_TIMEOUT_MS);
            const op = typeof req?.op === "string" && /^[a-z-]{1,16}$/.test(req.op) ? req.op : "?";
            let reply;
            if (op === 'pair' || op === 'pair-request') {
                if (!pairLimiter.take(ip)) reply = {
                    ok: false,
                    error: "rate-limited"
                };
                else {
                    const client = {
                        key: conn.clientKey,
                        fingerprint: conn.clientFingerprint,
                        host: ip,
                        port: conn.clientPort,
                        sas: conn.sas
                    };
                    reply = op === 'pair' ? handleLanPair(req, client, config, identity, env)
                        : await handleLanPairRequest(req, client, config, identity, env, { isClosed: () => socket.destroyed });
                }
                log(`${op} from ${ip} fp=${conn.clientFingerprint.slice(0, 16)}: ${reply.ok ? "paired" : String(reply.error)}`);
            } else if (peer === null || findPeerByFingerprint(conn.clientFingerprint, env) === null) {
                reply = {
                    ok: false,
                    error: "unpaired"
                };
                log(`rejected unpaired ${op} from ${ip} fp=${conn.clientFingerprint.slice(0, 16)}`);
            } else if (!peerLimiter.take(peer.fingerprint)) {
                reply = {
                    ok: false,
                    error: "rate-limited"
                };
                log(`rate-limited ${op} from ${peer.label}`);
            } else {
                if (conn.clientPort !== null) notePeerAddress(peer.fingerprint, formatHostPort(ip, conn.clientPort), env);
                if (op === "who") {
                    const all = lanWhoEntries(env);
                    const truncated = all.length > MAX_REMOTE_ROSTER;
                    reply = {
                        ok: true,
                        name: config.name,
                        entries: truncated ? all.slice(0, MAX_REMOTE_ROSTER) : all,
                        ...(truncated ? { truncated: true } : {})
                    };
                } else if (op === "dm" || op === "dm-quiet") {
                    reply = await handleLanDm(req, peer, env, replay =>
                        replay ? findPeerByFingerprint(peer.fingerprint, env) !== null :
                        quota.admit(peer.fingerprint, Buffer.byteLength(req.body, "utf8"), () => consumePeerUse(peer.fingerprint, env, true)));
                    log(`dm from ${peer.label}: ${reply.ok ? (reply.stored === null ? "unknown" : "stored") : String(reply.error)}`);
                } else reply = {
                    ok: false,
                    error: "unknown-op"
                };
            }
            conn.channel.send(reply);
            conn.channel.close();
        } catch (error) {
            const code = error instanceof LanProtocolError ? error.code : "error";
            log(`connection from ${ip} dropped: ${code}${code === "error" ? ` ${String(error)}` : ""}`);
            socket.destroy();
        } finally{
            release();
        }
    };
    const server = createServer((socket)=>{
        void handle(socket);
    });
    server.maxConnections = MAX_CONNECTIONS;
    await new Promise((resolve, reject)=>{
        server.once("error", reject);
        server.listen(config.port, config.bind, ()=>{
            server.off("error", reject);
            resolve();
        });
    });
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : config.port;
    return {
        port,
        close: ()=>new Promise((resolve)=>server.close(()=>resolve()))
    };
}
export async function runLanDaemon(version, env = process.env) {
    const identity = loadOrCreateIdentity(env);
    const unlock = acquireLock(join(lanDir(env), "daemon.lock"), env);
    process.once("exit", unlock);
    const log = daemonLogger(env);
    const running = liveDaemonState(env);
    if (running !== null && running.pid !== process.pid) {
        log(`another daemon is running (pid ${running.pid}); exiting`);
        process.exit(1);
    }
    const config = loadLanConfig(env);
    let server;
    try {
        server = await startLanServer({
            identity,
            config,
            env,
            log
        });
    } catch (error) {
        log(`listen on ${config.bind}:${config.port} failed: ${String(error)}`);
        process.exit(1);
    }
    const responder = config.discover ? await startDiscoveryResponder({
        name: config.name,
        port: server.port,
        fingerprint: identity.fingerprint,
        bind: config.bind
    }, env, log) : null;
    const startedAt = new Date().toISOString();
    writeDaemonState({
        pid: process.pid,
        process_identity: processIdentity(process.pid),
        port: server.port,
        bind: config.bind,
        name: config.name,
        fingerprint: identity.fingerprint,
        discover: responder !== null,
        version,
        started_at: startedAt
    }, env);
    log(`listening on ${config.bind}:${server.port} as ${config.name} fp=${identity.fingerprint.slice(0, 16)} discovery=${responder !== null ? "on" : "off"}`);
    let shuttingDown = false;
    const shutdown = async (signal)=>{
        if (shuttingDown) return;
        shuttingDown = true;
        clearInterval(stopTimer);
        log(`${signal}: shutting down`);
        try {
            responder?.close();
        } catch {}
        await Promise.race([
            server.close(),
            new Promise((resolve)=>setTimeout(resolve, 1000))
        ]);
        clearDaemonState(process.pid, env);
        process.exit(0);
    };
    const stopFile = join(lanDir(env), "stop-" + process.pid);
    const stopTimer = setInterval(()=>{
        try {
            if (readFileSync(stopFile, "utf8") === startedAt) {
                unlinkSync(stopFile);
                void shutdown("local request");
            }
        } catch (e) {
            if (e.code !== "ENOENT") log("failed to read stop request");
        }
    }, 150);
    process.once("SIGTERM", ()=>void shutdown("sigterm"));
    process.once("SIGINT", ()=>void shutdown("sigint"));
    await new Promise(()=>{});
}
