// Adapted from Open Cross-session, Copyright (c) 2026 leeguooooo, MIT. See LICENSE.upstream.
import { connect, isIPv6 } from "node:net";
import { AeadStream, fingerprintDigest, fingerprintOf, LanProtocolError, respondServerHandshake, sasCode, startClientHandshake } from "./lan-crypto.mjs";
const HANDSHAKE_FRAME_MAX = 1024;
const RECORD_FRAME_MAX = 1024 * 1024;
const HANDSHAKE_TIMEOUT_MS = 5_000;
const CONNECT_TIMEOUT_MS = 2_500;
class FrameReader {
    socket;
    buffer = Buffer.alloc(0);
    waiters = [];
    frames = [];
    failure = null;
    maxFrame;
    constructor(socket, maxFrame){
        this.socket = socket;
        this.maxFrame = maxFrame;
        socket.on("data", (chunk)=>this.push(chunk));
        socket.on("error", (error)=>this.fail(error));
        socket.on("close", ()=>this.fail(new LanProtocolError("closed", "connection closed")));
    }
    push(chunk) {
        if (this.failure !== null) return;
        this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([
            this.buffer,
            chunk
        ]);
        let offset = 0;
        while(this.buffer.length - offset >= 4){
            const length = this.buffer.readUInt32BE(offset);
            if (length > this.maxFrame) {
                this.abort(new LanProtocolError("too-large", `frame of ${length} bytes exceeds ${this.maxFrame}`));
                return;
            }
            if (this.buffer.length - offset < 4 + length) break;
            const frame = Buffer.from(this.buffer.subarray(offset + 4, offset + 4 + length));
            offset += 4 + length;
            const waiter = this.waiters.shift();
            if (waiter !== undefined) {
                waiter.resolve(frame);
            } else if (this.frames.length === 0) {
                this.frames.push(frame);
            } else {
                this.abort(new LanProtocolError("pipelined", "peer sent frames out of turn"));
                return;
            }
        }
        this.buffer = offset === 0 ? this.buffer : Buffer.from(this.buffer.subarray(offset));
        if (this.buffer.length > this.maxFrame + 4) {
            this.abort(new LanProtocolError("too-large", "buffered data exceeds frame limit"));
        }
    }
    abort(error) {
        this.fail(error);
        this.buffer = Buffer.alloc(0);
        this.frames = [];
        this.socket.destroy();
    }
    fail(error) {
        if (this.failure !== null) return;
        this.failure = error;
        for (const waiter of this.waiters.splice(0))waiter.reject(error);
    }
    next(timeoutMs) {
        const ready = this.frames.shift();
        if (ready !== undefined) return Promise.resolve(ready);
        if (this.failure !== null) return Promise.reject(this.failure);
        return new Promise((resolve, reject)=>{
            const timer = setTimeout(()=>{
                this.waiters = this.waiters.filter((w)=>w.resolve !== done);
                reject(new LanProtocolError("timeout", "timed out waiting for frame"));
            }, timeoutMs);
            const done = (frame)=>{
                clearTimeout(timer);
                resolve(frame);
            };
            this.waiters.push({
                resolve: done,
                reject: (error)=>{
                    clearTimeout(timer);
                    reject(error);
                }
            });
        });
    }
}
function writeFrame(socket, payload) {
    const head = Buffer.alloc(4);
    head.writeUInt32BE(payload.length, 0);
    socket.write(Buffer.concat([
        head,
        payload
    ]));
}
function parseJson(frame) {
    try {
        return JSON.parse(frame.toString("utf8"));
    } catch  {
        throw new LanProtocolError("bad-frame", "frame is not json");
    }
}
class SecureChannel {
    socket;
    reader;
    sendStream;
    recvStream;
    constructor(socket, reader, sendStream, recvStream){
        this.socket = socket;
        this.reader = reader;
        this.sendStream = sendStream;
        this.recvStream = recvStream;
    }
    send(value) {
        writeFrame(this.socket, this.sendStream.seal(Buffer.from(JSON.stringify(value), "utf8")));
    }
    async receive(timeoutMs) {
        return parseJson(this.recvStream.open(await this.reader.next(timeoutMs)));
    }
    close() {
        this.socket.end();
        setTimeout(()=>this.socket.destroy(), 1000).unref?.();
    }
    destroy() {
        this.socket.destroy();
    }
}
export function formatHostPort(host, port) {
    return host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`;
}
export function parseHostPort(addr) {
    const match = /^(.+):(\d{1,5})$/.exec(addr);
    if (match === null) return null;
    const host = match[1].replace(/^\[(.*)\]$/, '$1');
    // Older daemons stored IPv6 return addresses without brackets.
    if (!host || /[\s\[\]]/.test(host)) return null;
    if ((host !== match[1] || host.includes(':')) && !isIPv6(host)) return null;
    const port = Number(match[2]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    return {
        host,
        port
    };
}
function openSocket(host, port, timeoutMs) {
    return new Promise((resolve, reject)=>{
        const socket = connect({
            host,
            port
        });
        const onConnect = ()=>{
            clearTimeout(timer);
            socket.off("error", onError);
            socket.setNoDelay(true);
            resolve(socket);
        };
        const onError = (error)=>{
            clearTimeout(timer);
            socket.off("connect", onConnect);
            reject(new LanProtocolError("unreachable", `connect to ${host}:${port}: ${error.message}`));
        };
        const timer = setTimeout(()=>{
            socket.off("connect", onConnect);
            socket.off("error", onError);
            socket.destroy();
            reject(new LanProtocolError("unreachable", `connect to ${host}:${port} timed out`));
        }, timeoutMs);
        socket.once("connect", onConnect);
        socket.once("error", onError);
    });
}
export async function connectSecure(addr, identity, expect, options) {
    const socket = await openSocket(addr.host, addr.port, options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS);
    const reader = new FrameReader(socket, HANDSHAKE_FRAME_MAX);
    try {
        const hs = startClientHandshake();
        writeFrame(socket, Buffer.from(JSON.stringify(hs.hello)));
        const { serverKey, keys } = hs.receive(parseJson(await reader.next(HANDSHAKE_TIMEOUT_MS)));
        const serverFingerprint = fingerprintOf(serverKey);
        const matches = expect.kind === "fingerprint" ? serverFingerprint === expect.fingerprint : expect.kind === "fp-prefix" ? serverFingerprint.startsWith(expect.prefix) : fingerprintDigest(serverKey).subarray(0, expect.prefix.length).equals(expect.prefix);
        if (!matches) {
            throw new LanProtocolError("peer-key-mismatch", `peer at ${addr.host}:${addr.port} presented key ${serverFingerprint}`);
        }
        reader.maxFrame = RECORD_FRAME_MAX;
        const channel = new SecureChannel(socket, reader, new AeadStream(keys.c2s, "c2s"), new AeadStream(keys.s2c, "s2c"));
        channel.send(hs.auth(identity, options.listenPort));
        const welcome = await channel.receive(HANDSHAKE_TIMEOUT_MS);
        if (welcome?.t !== "welcome") throw new LanProtocolError("bad-frame", "expected welcome");
        return {
            channel,
            serverKey,
            serverFingerprint,
            paired: welcome.paired === true,
            serverName: typeof welcome.name === "string" ? welcome.name.slice(0, 64) : "?",
            sas: sasCode(keys, serverKey, identity.publicKey)
        };
    } catch (error) {
        socket.destroy();
        throw error;
    }
}
export async function acceptSecure(socket, identity, decide) {
    const reader = new FrameReader(socket, HANDSHAKE_FRAME_MAX);
    const hs = respondServerHandshake(parseJson(await reader.next(HANDSHAKE_TIMEOUT_MS)), identity);
    writeFrame(socket, Buffer.from(JSON.stringify(hs.ack)));
    const channel = new SecureChannel(socket, reader, new AeadStream(hs.keys.s2c, "s2c"), new AeadStream(hs.keys.c2s, "c2s"));
    const { clientKey, port } = hs.verifyAuth(await channel.receive(HANDSHAKE_TIMEOUT_MS));
    const clientFingerprint = fingerprintOf(clientKey);
    const { paired, name } = decide(clientFingerprint);
    reader.maxFrame = paired ? RECORD_FRAME_MAX : HANDSHAKE_FRAME_MAX;
    channel.send({
        t: "welcome",
        paired,
        name
    });
    return {
        channel,
        clientKey,
        clientFingerprint,
        clientPort: port,
        sas: sasCode(hs.keys, identity.publicKey, clientKey)
    };
}
