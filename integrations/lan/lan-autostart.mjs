// Adapted from Open Cross-session, Copyright (c) 2026 leeguooooo, MIT. See LICENSE.upstream.
import { spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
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
        if (plan.activate !== undefined) {
            try {
                lstatSync(plan.path);
            } catch (error) {
                if (error.code === 'ENOENT') return false;
                throw error;
            }
            const result = spawnSync('systemctl', ['--user', 'disable', 'room-lan.service'], {stdio:'ignore'});
            if (result.error) throw result.error;
            if (result.status !== 0) throw new Error('systemd could not disable Room LAN autostart.');
        }
        try {
            unlinkSync(plan.path);
            return true;
        } catch (error) {
            if (error.code === 'ENOENT') return false;
            throw error;
        }
    }
    if (autostartState(plan) === 'off') return false;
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
    if (out.error) throw out.error;
    if (out.status !== 0) {
        if (autostartState(plan) === 'off') return false;
        throw new Error('reg could not remove Room LAN autostart.');
    }
    return true;
}
export function autostartState(plan) {
    if (plan.kind === "file") {
        try {
            if (readFileSync(plan.path, 'utf8') !== plan.content) return 'stale';
        } catch (error) {
            if (error.code === 'ENOENT') return 'off';
            throw error;
        }
        if (plan.activate === undefined) return 'on';
        const result = spawnSync('systemctl', ['--user', 'is-enabled', 'room-lan.service'], {encoding:'utf8'});
        if (result.error) throw result.error;
        const state = result.stdout?.trim();
        if (result.status === 0 && state === 'enabled') return 'on';
        if (['disabled', 'masked', 'enabled-runtime', 'masked-runtime'].includes(state)) return 'off';
        throw new Error('systemd could not confirm Room LAN autostart.');
    }
    const query = key => spawnSync('reg', ['query', key], {encoding:'utf8', windowsHide:true});
    const out = query(plan.key);
    if (out.error) throw out.error;
    if (out.status !== 0) {
        // reg reports the same status for a missing key and denied access.
        const parent = query(plan.key.slice(0, plan.key.lastIndexOf('\\')));
        if (parent.error) throw parent.error;
        const fullKey = plan.key.replace(/^HKCU\\/i, 'HKEY_CURRENT_USER\\').toLowerCase();
        if (parent.status === 0 && !parent.stdout.split(/\r?\n/).some(line => line.trim().toLowerCase() === fullKey)) return 'off';
        throw new Error('reg could not read Room LAN autostart.');
    }
    for (const line of out.stdout.split(/\r?\n/)) {
        const row = /^\s*(.*?)\s+(REG_\w+)(?:\s+(.*))?$/.exec(line);
        if (row && row[1].toLowerCase() === plan.value.toLowerCase()) {
            return row[2] === 'REG_SZ' && row[3] === plan.data ? 'on' : 'stale';
        }
    }
    return 'off';
}
