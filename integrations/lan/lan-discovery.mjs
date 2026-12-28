// Adapted from Open Cross-session, Copyright (c) 2026 leeguooooo, MIT. See LICENSE.upstream.
import { createSocket } from "node:dgram";
import { randomBytes } from "node:crypto";
import { networkInterfaces } from "node:os";
import { FINGERPRINT_RE, PEER_LABEL_RE } from "./lan-store.mjs";
const DISCOVERY_GROUP = "239.255.67.83";
const DISCOVERY_PORT_DEFAULT = 47891;
const DISCOVERY_PORT_ENV = "ROOM_LAN_DISCOVERY_PORT";
const DISCOVERY_TARGETS_ENV = "ROOM_LAN_DISCOVERY_TARGETS";
const MAX_DATAGRAM = 512;
const MIN_QUERY_BYTES = 256;
const MAX_SCAN_RESULTS = 32;
const RATE_TABLE_MAX = 1024;
function discoveryPort(env = process.env) {
    const raw = Number(env[DISCOVERY_PORT_ENV]);
    return Number.isInteger(raw) && raw > 0 && raw < 65536 ? raw : DISCOVERY_PORT_DEFAULT;
}
function discoveryTargets(env) {
    const raw = env[DISCOVERY_TARGETS_ENV];
    if (typeof raw === "string" && raw.trim() !== "") return raw.split(",").map((s)=>s.trim()).filter(Boolean);
    return [
        DISCOVERY_GROUP
    ];
}
export function localIpv4Addresses() {
    const out = [];
    for (const list of Object.values(networkInterfaces())){
        for (const addr of list ?? []){
            if (addr.family === "IPv4" && !addr.internal) out.push(addr.address);
        }
    }
    return out;
}
function ipv4Broadcasts() {
    const out = [];
    for (const list of Object.values(networkInterfaces())){
        for (const addr of list ?? []){
            if (addr.family !== "IPv4" || addr.internal) continue;
            const ip = addr.address.split(".").map(Number);
            const mask = addr.netmask.split(".").map(Number);
            if (ip.length !== 4 || mask.length !== 4) continue;
            if (mask[3] >= 254 && mask[0] === 255 && mask[1] === 255 && mask[2] === 255) continue;
            out.push({
                iface: addr.address,
                broadcast: ip.map((octet, i)=>octet | ~mask[i] & 255).join(".")
            });
        }
    }
    return out;
}
function parseJsonDatagram(msg) {
    if (msg.length > MAX_DATAGRAM) return null;
    try {
        const value = JSON.parse(msg.toString("utf8"));
        return typeof value === "object" && value !== null && !Array.isArray(value) ? value : null;
    } catch  {
        return null;
    }
}
export function startDiscoveryResponder(info, env = process.env, log = ()=>{}) {
    return new Promise((resolve)=>{
        const socket = createSocket({
            type: "udp4",
            reuseAddr: true
        });
        const recent = new Map();
        let settled = false;
        socket.on("error", (error)=>{
            log(`discovery socket error: ${error.message}`);
            if (!settled) {
                settled = true;
                socket.close();
                resolve(null);
            }
        });
        socket.on("message", (msg, rinfo)=>{
            if (msg.length < MIN_QUERY_BYTES) return;
            const query = parseJsonDatagram(msg);
            if (query === null || query.room !== "lan-query" || query.v !== 1) return;
            if (typeof query.n !== "string" || !/^[0-9a-f]{16,32}$/.test(query.n)) return;
            const now = Date.now();
            if (!recent.has(rinfo.address) && recent.size >= RATE_TABLE_MAX) {
                for (const [addr, times] of recent){
                    if (times.every((t)=>now - t >= 10_000)) recent.delete(addr);
                }
                if (recent.size >= RATE_TABLE_MAX) return;
            }
            const hits = (recent.get(rinfo.address) ?? []).filter((t)=>now - t < 10_000);
            if (hits.length >= 10) return;
            hits.push(now);
            recent.set(rinfo.address, hits);
            const reply = Buffer.from(JSON.stringify({
                room: "lan-here",
                v: 1,
                n: query.n,
                name: info.name,
                port: info.port,
                fp: info.fingerprint
            }));
            if (rinfo.port > 0) {
                try {
                    socket.send(reply, rinfo.port, rinfo.address, ()=>{});
                } catch {}
            }
        });
        const bind = info.bind ?? "0.0.0.0";
        const loopback = bind.startsWith("127.") || bind === "::1" || bind === "localhost";
        const wildcard = bind === "0.0.0.0" || bind === "::";
        socket.bind({
            port: discoveryPort(env),
            address: loopback ? "127.0.0.1" : "0.0.0.0"
        }, ()=>{
            const ifaces = loopback ? [] : wildcard ? localIpv4Addresses() : [
                bind
            ];
            for (const iface of ifaces){
                try {
                    socket.addMembership(DISCOVERY_GROUP, iface);
                } catch (error) {
                    log(`discovery join ${iface} failed: ${error.message}`);
                }
            }
            settled = true;
            resolve({
                close: ()=>{
                    try {
                        socket.close();
                    } catch {}
                }
            });
        });
    });
}
export function scanLan(options = {}, env = process.env) {
    const timeoutMs = options.timeoutMs ?? 1500;
    const nonce = randomBytes(8).toString("hex");
    const bare = JSON.stringify({
        room: "lan-query",
        v: 1,
        n: nonce,
        pad: ""
    });
    const query = Buffer.from(JSON.stringify({
        room: "lan-query",
        v: 1,
        n: nonce,
        pad: "0".repeat(MIN_QUERY_BYTES - bare.length)
    }));
    const port = discoveryPort(env);
    const found = new Map();
    const onMessage = (msg, rinfo)=>{
        const reply = parseJsonDatagram(msg);
        if (reply === null || reply.room !== "lan-here" || reply.v !== 1 || reply.n !== nonce) return;
        if (typeof reply.name !== "string" || !PEER_LABEL_RE.test(reply.name)) return;
        if (typeof reply.fp !== "string" || !FINGERPRINT_RE.test(reply.fp)) return;
        const replyPort = reply.port;
        if (typeof replyPort !== "number" || !Number.isInteger(replyPort) || replyPort < 1 || replyPort > 65535) return;
        if (found.size >= MAX_SCAN_RESULTS) return;
        found.set(`${reply.fp}@${rinfo.address}:${replyPort}`, {
            name: reply.name,
            fingerprint: reply.fp,
            host: rinfo.address,
            port: replyPort
        });
    };
    const plans = [];
    for (const target of discoveryTargets(env)){
        if (target !== DISCOVERY_GROUP) {
            plans.push({
                target
            });
            continue;
        }
        const ifaces = localIpv4Addresses();
        if (ifaces.length === 0) plans.push({
            target
        });
        for (const iface of ifaces)plans.push({
            bindAddr: iface,
            target
        });
        for (const { iface, broadcast } of ipv4Broadcasts())plans.push({
            bindAddr: iface,
            target: broadcast,
            broadcast: true
        });
    }
    const sockets = [];
    for (const plan of plans){
        const socket = createSocket({
            type: "udp4"
        });
        sockets.push(socket);
        socket.on("error", ()=>{
            try {
                socket.close();
            } catch  {}
        });
        socket.on("message", onMessage);
        socket.bind({
            port: 0,
            ...plan.bindAddr === undefined ? {} : {
                address: plan.bindAddr
            }
        }, ()=>{
            try {
                if (plan.broadcast === true) socket.setBroadcast(true);
                else if (plan.bindAddr !== undefined) socket.setMulticastInterface(plan.bindAddr);
                socket.send(query, port, plan.target);
            } catch  {}
        });
    }
    return new Promise((resolve)=>{
        setTimeout(()=>{
            for (const socket of sockets){
                try {
                    socket.close();
                } catch  {}
            }
            resolve([
                ...found.values()
            ]);
        }, timeoutMs);
    });
}
