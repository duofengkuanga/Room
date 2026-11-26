// Adapted from Open Cross-session, Copyright (c) 2026 leeguooooo, MIT. See LICENSE.upstream.
import { createCipheriv, createDecipheriv, createHash, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, sign, timingSafeEqual, verify } from "node:crypto";
export const LAN_PROTO = "room-lan/1";
const KEY_BYTES = 32;
const NONCE_BYTES = 16;
const SIG_BYTES = 64;
const TAG_BYTES = 16;
export class LanProtocolError extends Error {
    code;
    constructor(code, message){
        super(message), this.code = code;
        this.name = "LanProtocolError";
    }
}
const B32 = "abcdefghijklmnopqrstuvwxyz234567";
export function base32(bytes) {
    let out = "";
    let buffer = 0;
    let bits = 0;
    for (const byte of bytes){
        buffer = buffer << 8 | byte;
        bits += 8;
        while(bits >= 5){
            out += B32[buffer >>> bits - 5 & 31];
            bits -= 5;
        }
        buffer &= (1 << bits) - 1;
    }
    if (bits > 0) out += B32[buffer << 5 - bits & 31];
    return out;
}
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export function crockfordEncode(bytes) {
    return base32(bytes).split("").map((ch)=>CROCKFORD[B32.indexOf(ch)]).join("");
}
export function crockfordDecode(text) {
    const cleaned = text.toUpperCase().replace(/[\s-]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
    let buffer = 0;
    let bits = 0;
    const out = [];
    for (const ch of cleaned){
        const value = CROCKFORD.indexOf(ch);
        if (value === -1) return null;
        buffer = buffer << 5 | value;
        bits += 5;
        if (bits >= 8) {
            out.push(buffer >>> bits - 8 & 0xff);
            bits -= 8;
        }
        buffer &= (1 << bits) - 1;
    }
    return Buffer.from(out);
}
function b64(bytes) {
    return Buffer.from(bytes).toString("base64");
}
export function fromB64(value, bytes, field) {
    if (typeof value !== "string" || value.length > 4 * Math.ceil(bytes / 3) + 4) {
        throw new LanProtocolError("bad-frame", `bad ${field}`);
    }
    const out = Buffer.from(value, "base64");
    if (out.length !== bytes || out.toString("base64") !== value) {
        throw new LanProtocolError("bad-frame", `bad ${field}`);
    }
    return out;
}
export function rawEd25519Public(key) {
    const jwk = key.export({
        format: "jwk"
    });
    return Buffer.from(jwk.x ?? "", "base64url");
}
export function ed25519PublicFromRaw(raw) {
    if (raw.length !== KEY_BYTES) throw new LanProtocolError("bad-frame", "bad ed25519 key length");
    return createPublicKey({
        key: {
            kty: "OKP",
            crv: "Ed25519",
            x: raw.toString("base64url")
        },
        format: "jwk"
    });
}
function x25519PublicFromRaw(raw) {
    return createPublicKey({
        key: {
            kty: "OKP",
            crv: "X25519",
            x: raw.toString("base64url")
        },
        format: "jwk"
    });
}
export function fingerprintOf(publicKey) {
    return base32(createHash("sha256").update(publicKey).digest());
}
export function fingerprintDigest(publicKey) {
    return createHash("sha256").update(publicKey).digest();
}
export function shortFingerprint(fp) {
    return fp.slice(0, 16).match(/.{4}/g).join("-");
}
export function generateIdentity() {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const raw = rawEd25519Public(publicKey);
    return {
        identity: {
            privateKey,
            publicKey: raw,
            fingerprint: fingerprintOf(raw)
        },
        pkcs8: privateKey.export({
            format: "der",
            type: "pkcs8"
        }).toString("base64")
    };
}
export function identityFromPkcs8(pkcs8) {
    const privateKey = createPrivateKey({
        key: Buffer.from(pkcs8, "base64"),
        format: "der",
        type: "pkcs8"
    });
    if (privateKey.asymmetricKeyType !== "ed25519") throw new Error("identity key is not ed25519");
    const raw = rawEd25519Public(createPublicKey(privateKey));
    return {
        privateKey,
        publicKey: raw,
        fingerprint: fingerprintOf(raw)
    };
}
export const PAIR_FP_PREFIX_BYTES = 8;
export const PAIR_TOKEN_BYTES = 7;
export function encodePairingCode(fpDigest, token) {
    const raw = Buffer.concat([
        fpDigest.subarray(0, PAIR_FP_PREFIX_BYTES),
        token
    ]);
    return crockfordEncode(raw).match(/.{1,4}/g).join("-");
}
export function decodePairingCode(code) {
    const raw = crockfordDecode(code);
    if (raw === null || raw.length !== PAIR_FP_PREFIX_BYTES + PAIR_TOKEN_BYTES) return null;
    if (code.replace(/[\s-]/g, "").length !== 24) return null;
    return {
        fpPrefix: raw.subarray(0, PAIR_FP_PREFIX_BYTES),
        token: raw.subarray(PAIR_FP_PREFIX_BYTES)
    };
}
export function sasCode(keys, serverKey, clientKey) {
    const digest = createHash("sha256").update(`${LAN_PROTO}\0sas\0`).update(keys.transcript).update(keys.c2s).update(serverKey).update(clientKey).digest();
    return String(digest.readUInt32BE(0) % 1_000_000).padStart(6, "0");
}
export function formatSas(sas) {
    return `${sas.slice(0, 3)} ${sas.slice(3)}`;
}
export function tokenDigest(token) {
    return createHash("sha256").update("room-lan/1 pair token\0").update(token).digest("hex");
}
export function constantTimeHexEqual(a, b) {
    const left = Buffer.from(a, "hex");
    const right = Buffer.from(b, "hex");
    return left.length === right.length && left.length > 0 && timingSafeEqual(left, right);
}
function newEphemeral() {
    const { privateKey, publicKey } = generateKeyPairSync("x25519");
    const jwk = publicKey.export({
        format: "jwk"
    });
    return {
        priv: privateKey,
        pub: Buffer.from(jwk.x ?? "", "base64url")
    };
}
function transcriptHash(ephC, nonceC, ephS, nonceS, keyS) {
    return createHash("sha256").update(`${LAN_PROTO}\0transcript\0`).update(ephC).update(nonceC).update(ephS).update(nonceS).update(keyS).digest();
}
function deriveKeys(ownEph, peerEph, transcript) {
    const shared = diffieHellman({
        privateKey: ownEph,
        publicKey: x25519PublicFromRaw(peerEph)
    });
    if (shared.every((byte)=>byte === 0)) throw new LanProtocolError("bad-key", "degenerate x25519 shared secret");
    const okm = Buffer.from(hkdfSync("sha256", shared, transcript, `${LAN_PROTO}\0keys`, 64));
    return {
        c2s: okm.subarray(0, 32),
        s2c: okm.subarray(32, 64),
        transcript
    };
}
function serverSigPayload(transcript) {
    return Buffer.concat([
        Buffer.from(`${LAN_PROTO}\0server\0`),
        transcript
    ]);
}
function clientSigPayload(transcript, keyS, keyC) {
    return Buffer.concat([
        Buffer.from(`${LAN_PROTO}\0client\0`),
        transcript,
        keyS,
        keyC
    ]);
}
export function startClientHandshake() {
    const eph = newEphemeral();
    const nonce = randomBytes(NONCE_BYTES);
    let state = null;
    return {
        hello: {
            t: "hello",
            proto: LAN_PROTO,
            eph: b64(eph.pub),
            nonce: b64(nonce)
        },
        receive (ack) {
            if (typeof ack !== "object" || ack === null || ack.t !== "hello-ack") {
                throw new LanProtocolError("bad-frame", "expected hello-ack");
            }
            const rec = ack;
            if (rec.proto !== LAN_PROTO) throw new LanProtocolError("proto", `unsupported protocol ${String(rec.proto)}`);
            const ephS = fromB64(rec.eph, KEY_BYTES, "eph");
            const nonceS = fromB64(rec.nonce, NONCE_BYTES, "nonce");
            const keyS = fromB64(rec.key, KEY_BYTES, "key");
            const sig = fromB64(rec.sig, SIG_BYTES, "sig");
            const transcript = transcriptHash(eph.pub, nonce, ephS, nonceS, keyS);
            if (!verify(null, serverSigPayload(transcript), ed25519PublicFromRaw(keyS), sig)) {
                throw new LanProtocolError("bad-signature", "server signature does not verify");
            }
            state = {
                serverKey: keyS,
                keys: deriveKeys(eph.priv, ephS, transcript)
            };
            return state;
        },
        auth (identity, port) {
            if (state === null) throw new Error("auth before hello-ack");
            return {
                t: "auth",
                key: b64(identity.publicKey),
                sig: b64(sign(null, clientSigPayload(state.keys.transcript, state.serverKey, identity.publicKey), identity.privateKey)),
                port
            };
        }
    };
}
export function respondServerHandshake(hello, identity) {
    if (typeof hello !== "object" || hello === null || hello.t !== "hello") {
        throw new LanProtocolError("bad-frame", "expected hello");
    }
    const rec = hello;
    if (rec.proto !== LAN_PROTO) throw new LanProtocolError("proto", `unsupported protocol ${String(rec.proto)}`);
    const ephC = fromB64(rec.eph, KEY_BYTES, "eph");
    const nonceC = fromB64(rec.nonce, NONCE_BYTES, "nonce");
    const eph = newEphemeral();
    const nonce = randomBytes(NONCE_BYTES);
    const transcript = transcriptHash(ephC, nonceC, eph.pub, nonce, identity.publicKey);
    const keys = deriveKeys(eph.priv, ephC, transcript);
    return {
        ack: {
            t: "hello-ack",
            proto: LAN_PROTO,
            eph: b64(eph.pub),
            nonce: b64(nonce),
            key: b64(identity.publicKey),
            sig: b64(sign(null, serverSigPayload(transcript), identity.privateKey))
        },
        keys,
        verifyAuth (auth) {
            if (typeof auth !== "object" || auth === null || auth.t !== "auth") {
                throw new LanProtocolError("bad-frame", "expected auth");
            }
            const a = auth;
            const keyC = fromB64(a.key, KEY_BYTES, "key");
            const sig = fromB64(a.sig, SIG_BYTES, "sig");
            if (!verify(null, clientSigPayload(transcript, identity.publicKey, keyC), ed25519PublicFromRaw(keyC), sig)) {
                throw new LanProtocolError("bad-signature", "client signature does not verify");
            }
            const port = a.port === null || a.port === undefined ? null : Number.isInteger(a.port) && a.port > 0 && a.port < 65536 ? a.port : null;
            return {
                clientKey: keyC,
                port
            };
        }
    };
}
export class AeadStream {
    key;
    direction;
    counter = 0n;
    constructor(key, direction){
        this.key = key;
        this.direction = direction;
    }
    iv() {
        if (this.counter >= 2n ** 63n) throw new LanProtocolError("exhausted", "nonce counter exhausted");
        const iv = Buffer.alloc(12);
        iv.writeBigUInt64BE(this.counter, 4);
        this.counter++;
        return iv;
    }
    aad() {
        return Buffer.from(`${LAN_PROTO}\0${this.direction}`);
    }
    seal(plaintext) {
        const cipher = createCipheriv("aes-256-gcm", this.key, this.iv(), {
            authTagLength: TAG_BYTES
        });
        cipher.setAAD(this.aad());
        const body = Buffer.concat([
            cipher.update(plaintext),
            cipher.final()
        ]);
        return Buffer.concat([
            body,
            cipher.getAuthTag()
        ]);
    }
    open(frame) {
        if (frame.length < TAG_BYTES) throw new LanProtocolError("bad-frame", "frame shorter than tag");
        const decipher = createDecipheriv("aes-256-gcm", this.key, this.iv(), {
            authTagLength: TAG_BYTES
        });
        decipher.setAAD(this.aad());
        decipher.setAuthTag(frame.subarray(frame.length - TAG_BYTES));
        try {
            return Buffer.concat([
                decipher.update(frame.subarray(0, frame.length - TAG_BYTES)),
                decipher.final()
            ]);
        } catch  {
            throw new LanProtocolError("bad-mac", "frame authentication failed");
        }
    }
}
