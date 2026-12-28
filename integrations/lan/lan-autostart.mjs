// Adapted from Open Cross-session, Copyright (c) 2026 leeguooooo, MIT. See LICENSE.upstream.
import { readFileSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { atomicWriteFile, ROOM_HOME_ENV } from "../../lib/fs-store.mjs";
import { LAN_DAEMON_COMMAND } from "./lan-daemon.mjs";
const AUTOSTART_LABEL = "com.duofengkuanga.room.lan";
function xmlEscape(value) {
    return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
export function autostartPlan(platform, selfCommand, env = process.env, home = homedir()) {
    if (platform !== 'darwin' || process.arch !== 'arm64') throw new Error('Room LAN autostart requires an Apple Silicon Mac.');
    const roomHome = env[ROOM_HOME_ENV];
    if ([...selfCommand,roomHome || ""].some(part => /[\r\n\0]/.test(part))) throw new Error("Invalid autostart argument.");
    const args = [...selfCommand, LAN_DAEMON_COMMAND];
    const envEntries = [];
    if (typeof roomHome === "string" && roomHome !== "") envEntries.push([ROOM_HOME_ENV, roomHome]);
    if (typeof env.PATH === "string" && env.PATH !== "" && !/[\r\n\0]/.test(env.PATH)) envEntries.push(["PATH", env.PATH]);
    const envBlock = envEntries.length ? `  <key>EnvironmentVariables</key>\n  <dict>\n${envEntries.map(([k, v]) => `    <key>${xmlEscape(k)}</key>\n    <string>${xmlEscape(v)}</string>`).join("\n")}\n  </dict>\n` : "";
    const content = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${AUTOSTART_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args.map((arg)=>`    <string>${xmlEscape(arg)}</string>`).join("\n")}
  </array>
${envBlock}  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <false/>
  <key>ProcessType</key>
  <string>Background</string>
</dict>
</plist>
`;
    return {
        path: join(home, "Library", "LaunchAgents", `${AUTOSTART_LABEL}.plist`),
        content
    };
}
export function enableAutostart(plan) {
    atomicWriteFile(plan.path, plan.content, {
        mode: 0o644
    });
    return plan.path;
}
export function disableAutostart(plan) {
    try {
        unlinkSync(plan.path);
        return true;
    } catch (error) {
        if (error.code === 'ENOENT') return false;
        throw error;
    }
}
function normalizeAutostartPlist(content) {
    return String(content)
        .replace(/\n?[ \t]*<key>PATH<\/key>\n?[ \t]*<string>[\s\S]*?<\/string>/, '')
        .replace(/\n?[ \t]*<key>EnvironmentVariables<\/key>\n?[ \t]*<dict>\s*<\/dict>/, '');
}
export function autostartState(plan) {
    try {
        const existing = readFileSync(plan.path, 'utf8');
        if (existing === plan.content) return 'on';
        return normalizeAutostartPlist(existing) === normalizeAutostartPlist(plan.content) ? 'on' : 'stale';
    } catch (error) {
        if (error.code === 'ENOENT') return 'off';
        throw error;
    }
}
