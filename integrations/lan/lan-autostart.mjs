// Adapted from Open Cross-session, Copyright (c) 2026 leeguooooo, MIT. See LICENSE.upstream.
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { LAN_DAEMON_COMMAND } from "./lan-daemon.mjs";
import { ROOM_HOME_ENV } from "./state-lock.mjs";
export const AUTOSTART_LABEL = "com.duofengkuanga.room.lan";
function xmlEscape(value) {
    return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
export function autostartPlan(platform, selfCommand, env = process.env, home = homedir()) {
    if (platform !== 'darwin' || process.arch !== 'arm64') throw new Error('Room LAN autostart requires an Apple Silicon Mac.');
    const roomHome = env[ROOM_HOME_ENV];
    if ([...selfCommand,roomHome || ""].some(part => /[\r\n\0]/.test(part))) throw new Error("Invalid autostart argument.");
    const args = [...selfCommand, LAN_DAEMON_COMMAND];
    const envBlock = typeof roomHome === "string" && roomHome !== "" ? `  <key>EnvironmentVariables</key>\n  <dict>\n    <key>${ROOM_HOME_ENV}</key>\n    <string>${xmlEscape(roomHome)}</string>\n  </dict>\n` : "";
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
        kind: "file",
        path: join(home, "Library", "LaunchAgents", `${AUTOSTART_LABEL}.plist`),
        content
    };
}
export function enableAutostart(plan) {
    mkdirSync(dirname(plan.path), {
        recursive: true
    });
    writeFileSync(plan.path, plan.content, {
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
export function autostartState(plan) {
    try {
        return readFileSync(plan.path, 'utf8') === plan.content ? 'on' : 'stale';
    } catch (error) {
        if (error.code === 'ENOENT') return 'off';
        throw error;
    }
}
