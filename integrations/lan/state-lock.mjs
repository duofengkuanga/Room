// Adapted from Open Cross-session, Copyright (c) 2026 leeguooooo, MIT. See LICENSE.upstream.
import { closeSync, openSync, readFileSync, writeFileSync, unlinkSync, statSync, renameSync, linkSync, lstatSync, mkdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
export const ROOM_HOME_ENV = 'ROOM_HOME';
export function roomHome(env = process.env) {
    const home = env.ROOM_HOME || join(homedir(), '.room');
    if (!isAbsolute(home)) throw new Error("ROOM_HOME must be absolute.");
    mkdirSync(home, {
        recursive: true,
        mode: 0o700
    });
    const dir = lstatSync(home);
    if (!dir.isDirectory() || process.getuid && (dir.uid !== process.getuid() || dir.mode & 0o022)) throw new Error("ROOM_HOME must be controlled by the current user.");
    return home;
}
const LOCK_TIMEOUT_ENV = "ROOM_LOCK_TIMEOUT_MS", LOCK_TIMEOUT_MS = 5000, LOCK_RETRY_MS = 25, LOCK_STALE_MIN_MS = 1000;
function sleepSync(ms) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
function lockTimeoutMs(env) {
    const raw = env[LOCK_TIMEOUT_ENV];
    const parsed = raw === undefined ? NaN : Number(raw);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : LOCK_TIMEOUT_MS;
}
export function acquireLock(lockPath, env) {
    const deadline = Date.now() + lockTimeoutMs(env);
    for(;;){
        try {
            const fd = openSync(lockPath, "wx", 0o600);
            try {
                writeFileSync(fd, String(process.pid));
            } finally{
                closeSync(fd);
            }
            return ()=>{
                try {
                    unlinkSync(lockPath);
                } catch  {}
            };
        } catch (error) {
            if (error.code !== "EEXIST") throw error;
            try {
                const observed = statSync(lockPath);
                const rawHolder = readFileSync(lockPath, "utf8");
                const holder = Number(rawHolder);
                const oldEnough = Date.now() - observed.mtimeMs > LOCK_STALE_MIN_MS;
                let breakable = false;
                if (rawHolder.trim() === "" || !Number.isInteger(holder) || holder <= 0) {
                    breakable = true;
                } else {
                    try {
                        process.kill(holder, 0);
                    } catch (killError) {
                        breakable = killError.code === "ESRCH";
                    }
                }
                if (breakable && oldEnough) {
                    const claim = `${lockPath}.break.${process.pid}.${randomUUID()}`;
                    try {
                        renameSync(lockPath, claim);
                        if (statSync(claim).ino === observed.ino) {
                            unlinkSync(claim);
                        } else {
                            try {
                                linkSync(claim, lockPath);
                            } catch  {}
                            unlinkSync(claim);
                        }
                    } catch  {}
                    continue;
                }
            } catch  {}
            if (Date.now() > deadline) {
                throw new Error(`channel lock timeout: ${lockPath}`);
            }
            sleepSync(LOCK_RETRY_MS);
        }
    }
}
