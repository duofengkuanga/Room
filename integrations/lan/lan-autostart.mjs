// Adapted from Open Cross-session, Copyright (c) 2026 leeguooooo, MIT. See LICENSE.upstream.
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { LAN_DAEMON_COMMAND } from "./lan-daemon.mjs";
import { ROOM_HOME_ENV } from "./state-lock.mjs";
export const AUTOSTART_LABEL = "com.duofengkuanga.room.lan";
const WINDOWS_RUN_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const WINDOWS_RUN_VALUE = "room-lan";
function xmlEscape(value) {
    return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
function quoteWindows(arg) {
    return /[\s"]/.test(arg) ? '"' + arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/g, '$1$1') + '"' : arg;
}
function quoteSystemd(arg) {
    return /[\s"\\]/.test(arg) ? `"${arg.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"` : arg;
}
export function autostartPlan(platform, selfCommand, env = process.env, home = homedir()) {
    const roomHome = env[ROOM_HOME_ENV];
    if ([...selfCommand,roomHome || ""].some(part => /[\r\n\0]/.test(part))) throw new Error("Invalid autostart argument.");
    if (platform === "darwin") {
        const args = [
            ...selfCommand,
            LAN_DAEMON_COMMAND
        ];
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
    if (platform === "win32") {
        const args = [...selfCommand];
        if (roomHome) args.push("--room-home", roomHome);
        args.push("up");
        return { kind: "registry", key: WINDOWS_RUN_KEY, value: WINDOWS_RUN_VALUE,
            data: args.map(quoteWindows).join(" ") };
    }
    if (platform === "linux") {
        const envLine = typeof roomHome === "string" && roomHome !== "" ? `Environment=${quoteSystemd(`${ROOM_HOME_ENV}=${roomHome}`)}\n` : "";
        const content = `[Unit]
Description=Room LAN daemon

[Service]
ExecStart=${[
            ...selfCommand,
            LAN_DAEMON_COMMAND
        ].map(quoteSystemd).join(" ")}
${envLine}Restart=no

[Install]
WantedBy=default.target
`;
        return {
            kind: "file",
            path: join(home, ".config", "systemd", "user", "room-lan.service"),
            content,
            activate: [
                "systemctl",
                "--user",
                "enable",
                "room-lan.service"
            ]
        };
    }
    return null;
}
export function enableAutostart(plan) {
    if (plan.kind === "file") {
        mkdirSync(dirname(plan.path), {
            recursive: true
        });
        writeFileSync(plan.path, plan.content, {
            mode: 0o644
        });
        if (plan.activate !== undefined) {
            const [cmd, ...args] = plan.activate;
            const result = spawnSync(cmd, args, {encoding:"utf8"});
            if (result.status !== 0) throw new Error("systemd could not enable Room LAN autostart.");
        }
        return plan.path;
    }
    const out = spawnSync("reg", [
        "add",
        plan.key,
        "/v",
        plan.value,
        "/t",
        "REG_SZ",
        "/d",
        plan.data,
        "/f"
    ], {
        encoding: "utf8",
        windowsHide: true
    });
    if (out.status !== 0) throw new Error(`reg add failed: ${out.stderr ?? out.error}`);
    return `${plan.key}\\${plan.value}`;
}
export function disableAutostart(plan) {
    if (plan.kind === "file") {
        if (plan.activate !== undefined) spawnSync("systemctl", [
            "--user",
            "disable",
            "room-lan.service"
        ], {
            stdio: "ignore"
        });
        try {
            unlinkSync(plan.path);
            return true;
        } catch  {
            return false;
        }
    }
    const out = spawnSync("reg", [
        "delete",
        plan.key,
        "/v",
        plan.value,
        "/f"
    ], {
        windowsHide: true,
        stdio: "ignore"
    });
    return out.status === 0;
}
export function autostartState(plan) {
    if (plan.kind === "file") {
        try {
            return readFileSync(plan.path, "utf8") === plan.content ? "on" : "stale";
        } catch  {
            return "off";
        }
    }
    const out = spawnSync("reg", [
        "query",
        plan.key,
        "/v",
        plan.value
    ], {
        encoding: "utf8",
        windowsHide: true
    });
    if (out.status !== 0 || typeof out.stdout !== "string") return "off";
    return out.stdout.includes(plan.data) ? "on" : "stale";
}
