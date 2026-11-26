// Win32 pipe I/O adapted from Open Cross-session, Copyright (c) 2026 leeguooooo, MIT. See ../lan/LICENSE.upstream.
// The non-delegating pipe handle used for the identity check carries every frame.
import { readdirSync } from 'node:fs';
import { Duplex } from 'node:stream';

export function selectWindowsGrokPipe(expectedPid, api, names) {
  if (!Number.isSafeInteger(expectedPid) || expectedPid <= 1) throw new Error('Invalid Grok leader PID.');
  const self = api.currentUserSid()?.toUpperCase();
  if (!self) throw new Error('Unavailable Windows user identity.');
  const matches = [];
  try {
    for (const name of names) {
      if (!/^grok-leader-[0-9a-f]{16}$/i.test(name)) continue;
      const handle = api.open('\\\\.\\pipe\\' + name);
      if (!handle) continue;
      let verified = false;
      try {
        const facts = handle.facts();
        const owner = facts.pipeOwnerSid?.toUpperCase();
        verified = facts.serverPid === expectedPid && facts.serverUserSid?.toUpperCase() === self &&
          (owner === self || owner === 'S-1-5-32-544') &&
          /(?:^|[\\/])grok(?:-\d[^\\/]*)?\.exe$/i.test(facts.serverImagePath || '');
      } finally { if (!verified) handle.close(); }
      if (verified) matches.push(handle);
    }
    if (matches.length !== 1) throw new Error('No unique verified Grok leader pipe.');
    return matches[0];
  } catch (error) {
    for (const handle of matches) handle.close();
    throw error;
  }
}

// Node's named-pipe connect would reopen the path. Write, read and close on the inspected handle instead.
export function streamFromVerifiedPipe(handle) {
  let timer, reading = false, writing = null, delay = 2;
  function schedule() {
    if (timer || stream.destroyed || (!reading && !writing)) return;
    timer = setTimeout(poll,delay);
  }
  function poll() {
    timer = undefined;
    if (stream.destroyed) return;
    try {
      let progress = false;
      if (writing) {
        const bytes = handle.write(writing.chunk);
        if (bytes < 0 || bytes > writing.chunk.length) throw new Error('Invalid Grok pipe write.');
        progress = bytes > 0;
        if (bytes === writing.chunk.length) {
          const completed = writing;
          writing = null;
          completed.done();
        } else writing.chunk = writing.chunk.subarray(bytes);
      }
      if (reading) {
        const available = handle.available();
        if (available < 0) throw new Error('Grok leader pipe closed.');
        if (available > 0) {
          const bytes = handle.read(Math.min(available,64 * 1024));
          if (!bytes.length) throw new Error('Grok leader pipe did not return expected data.');
          reading = stream.push(bytes);
          progress = true;
        }
      }
      delay = progress ? 2 : Math.min(50,Math.ceil(delay * 1.5));
      schedule();
    } catch (error) { stream.destroy(error); }
  }
  const stream = new Duplex({
    read() { reading = true; delay = 2; schedule(); },
    write(chunk, _encoding, done) { writing = {chunk,done}; delay = 2; schedule(); },
    destroy(error, done) {
      clearTimeout(timer);
      handle.close();
      const old = writing;
      writing = null;
      if (old) old.done(error || new Error('Grok leader pipe closed.'));
      done(error);
    },
  });
  return stream;
}

export async function connectWindowsGrok(leader) {
  if (process.platform !== 'win32' || !process.versions.bun || !['x64','arm64'].includes(process.arch)) {
    throw new Error('Room standalone on 64-bit Windows is required for verified Grok pipe I/O.');
  }
  ({dlopen,ptr} = await import('bun:ffi'));
  const api = nativeWindowsPipeApi();
  const handle = selectWindowsGrokPipe(leader.pid, api, readdirSync('\\\\.\\pipe\\'));
  return streamFromVerifiedPipe(handle);
}
let dlopen, ptr;
const GENERIC_READ_WRITE = 0xc0000000;
const OPEN_EXISTING = 3;
const SQOS_IDENTIFICATION = 0x00100000 | 0x00010000;
const INVALID_HANDLE = 0xffffffffffffffffn;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const TOKEN_QUERY = 0x0008;
const TOKEN_USER_CLASS = 1;
const OWNER_SECURITY_INFORMATION = 1;
const PIPE_NOWAIT_MODE = 0x00000001;
const BUSY_WAIT_MS = 250;
const WIDE_CHARS = 1024;
function loadLibraries() {
    const kernel32 = dlopen("kernel32.dll", {
        CreateFileW: {
            args: [
                "ptr",
                "u32",
                "u32",
                "ptr",
                "u32",
                "u32",
                "u64"
            ],
            returns: "u64"
        },
        WaitNamedPipeW: {
            args: [
                "ptr",
                "u32"
            ],
            returns: "i32"
        },
        GetNamedPipeServerProcessId: {
            args: [
                "u64",
                "ptr"
            ],
            returns: "i32"
        },
        OpenProcess: {
            args: [
                "u32",
                "i32",
                "u32"
            ],
            returns: "u64"
        },
        QueryFullProcessImageNameW: {
            args: [
                "u64",
                "u32",
                "ptr",
                "ptr"
            ],
            returns: "i32"
        },
        SetNamedPipeHandleState: {
            args: [
                "u64",
                "ptr",
                "ptr",
                "ptr"
            ],
            returns: "i32"
        },
        PeekNamedPipe: {
            args: [
                "u64",
                "ptr",
                "u32",
                "ptr",
                "ptr",
                "ptr"
            ],
            returns: "i32"
        },
        ReadFile: {
            args: [
                "u64",
                "ptr",
                "u32",
                "ptr",
                "ptr"
            ],
            returns: "i32"
        },
        WriteFile: {
            args: [
                "u64",
                "ptr",
                "u32",
                "ptr",
                "ptr"
            ],
            returns: "i32"
        },
        CloseHandle: {
            args: [
                "u64"
            ],
            returns: "i32"
        },
        GetCurrentProcess: {
            args: [],
            returns: "u64"
        }
    }).symbols;
    const advapi32 = dlopen("advapi32.dll", {
        OpenProcessToken: {
            args: [
                "u64",
                "u32",
                "ptr"
            ],
            returns: "i32"
        },
        GetTokenInformation: {
            args: [
                "u64",
                "u32",
                "ptr",
                "u32",
                "ptr"
            ],
            returns: "i32"
        },
        GetKernelObjectSecurity: {
            args: [
                "u64",
                "u32",
                "ptr",
                "u32",
                "ptr"
            ],
            returns: "i32"
        }
    }).symbols;
    return {
        kernel32,
        advapi32
    };
}
function wide(text) {
    return Buffer.from(`${text}\0`, "utf16le");
}
function usableHandle(handle) {
    return handle !== 0n && handle !== INVALID_HANDLE;
}
export function sidToString(bytes, offset) {
    if (offset < 0 || offset + 8 > bytes.length || bytes[offset] !== 1) return null;
    const count = bytes[offset + 1];
    if (count > 15 || offset + 8 + 4 * count > bytes.length) return null;
    const parts = [
        `S-1-${bytes.readUIntBE(offset + 2, 6)}`
    ];
    for(let index = 0; index < count; index += 1)parts.push(String(bytes.readUInt32LE(offset + 8 + 4 * index)));
    return parts.join("-");
}
function processUserSid({ kernel32, advapi32 }, process) {
    const tokenOut = Buffer.alloc(8);
    if (advapi32.OpenProcessToken(process, TOKEN_QUERY, tokenOut) === 0) return null;
    const token = tokenOut.readBigUInt64LE(0);
    try {
        const info = Buffer.alloc(256);
        const length = Buffer.alloc(4);
        if (advapi32.GetTokenInformation(token, TOKEN_USER_CLASS, info, info.length, length) === 0) return null;
        const offset = Number(info.readBigUInt64LE(0) - BigInt(ptr(info)));
        return Number.isSafeInteger(offset) ? sidToString(info, offset) : null;
    } finally{
        kernel32.CloseHandle(token);
    }
}
function readFacts(libs, pipe) {
    const { kernel32, advapi32 } = libs;
    const facts = {
        pipeOwnerSid: null,
        serverPid: null,
        serverUserSid: null,
        serverImagePath: null
    };
    const descriptor = Buffer.alloc(1024);
    const needed = Buffer.alloc(4);
    if (advapi32.GetKernelObjectSecurity(pipe, OWNER_SECURITY_INFORMATION, descriptor, descriptor.length, needed) !== 0) {
        const ownerOffset = descriptor.readUInt32LE(4);
        if (ownerOffset !== 0) facts.pipeOwnerSid = sidToString(descriptor, ownerOffset);
    }
    const pidOut = Buffer.alloc(4);
    if (kernel32.GetNamedPipeServerProcessId(pipe, pidOut) === 0) return facts;
    const pid = pidOut.readUInt32LE(0);
    if (pid === 0) return facts;
    facts.serverPid = pid;
    const process = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
    if (!usableHandle(process)) return facts;
    try {
        facts.serverUserSid = processUserSid(libs, process);
        const image = Buffer.alloc(WIDE_CHARS * 2);
        const chars = Buffer.alloc(4);
        chars.writeUInt32LE(WIDE_CHARS, 0);
        if (kernel32.QueryFullProcessImageNameW(process, 0, image, chars) !== 0) {
            facts.serverImagePath = image.toString("utf16le", 0, chars.readUInt32LE(0) * 2);
        }
    } finally{
        kernel32.CloseHandle(process);
    }
    return facts;
}
class NativePipeHandle {
    libs;
    handle;
    closed = false;
    constructor(libs, handle){
        this.libs = libs;
        this.handle = handle;
    }
    facts() {
        return readFacts(this.libs, this.handle);
    }
    available() {
        if (this.closed) return -1;
        const total = Buffer.alloc(4);
        if (this.libs.kernel32.PeekNamedPipe(this.handle, null, 0, null, total, null) === 0) return -1;
        return total.readUInt32LE(0);
    }
    read(maxBytes) {
        const buffer = Buffer.alloc(maxBytes);
        const got = Buffer.alloc(4);
        if (this.closed || this.libs.kernel32.ReadFile(this.handle, buffer, maxBytes, got, null) === 0) {
            throw new Error("Grok leader pipe read failed");
        }
        return buffer.subarray(0, got.readUInt32LE(0));
    }
    write(data) {
        const wrote = Buffer.alloc(4);
        if (this.closed || this.libs.kernel32.WriteFile(this.handle, data, data.length, wrote, null) === 0) {
            throw new Error("Grok leader pipe write failed");
        }
        return wrote.readUInt32LE(0);
    }
    close() {
        if (this.closed) return;
        this.closed = true;
        this.libs.kernel32.CloseHandle(this.handle);
    }
}
let cachedApi = null;
function nativeWindowsPipeApi() {
    if (cachedApi !== null) return cachedApi;
    let libs = null;
    const load = ()=>libs ??= loadLibraries();
    const open = (path)=>load().kernel32.CreateFileW(wide(path), GENERIC_READ_WRITE, 0, null, OPEN_EXISTING, SQOS_IDENTIFICATION, 0n);
    cachedApi = {
        currentUserSid () {
            const loaded = load();
            return processUserSid(loaded, loaded.kernel32.GetCurrentProcess());
        },
        open (path) {
            let handle = open(path);
            if (!usableHandle(handle)) {
                load().kernel32.WaitNamedPipeW(wide(path), BUSY_WAIT_MS);
                handle = open(path);
            }
            if (!usableHandle(handle)) return null;
            const mode = Buffer.alloc(4);
            mode.writeUInt32LE(PIPE_NOWAIT_MODE, 0);
            if (load().kernel32.SetNamedPipeHandleState(handle, mode, null, null) === 0) {
                load().kernel32.CloseHandle(handle);
                return null;
            }
            return new NativePipeHandle(load(), handle);
        }
    };
    return cachedApi;
}
