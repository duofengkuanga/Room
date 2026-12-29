import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inspectCodexSandboxConfig } from './codex-rollout.mjs';
import { assertAllowedRuntime, DESKTOP_CODEX_CLI, isStandaloneRuntime, resolveHostBinary } from './identity.mjs';
import { inspectHostLeases } from './host-registry.mjs';
import { processOwnsLease } from './process-owner.mjs';
import { singleLine } from './terminal-output.mjs';
import { acquireLock, atomicWriteFile, isStaleLockFile, safeUpdateJsonFile } from './fs-store.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
const repo = 'duofengkuanga/Room';
const checksum = (text) => createHash('sha256').update(text).digest('hex');
function managed(content, markdown) {
  const mark = 'room-managed:v1 sha256=' + checksum(content);
  return markdown ? content + '\n<!-- ' + mark + ' -->\n' : '// ' + mark + '\n' + content;
}
function isManaged(text, markdown) {
  const body = markdown
    ? text.replace(/\n<!-- room-managed:v1 sha256=[0-9a-f]{64} -->\n$/, '')
    : text.replace(/^\/\/ room-managed:v1 sha256=[0-9a-f]{64}\n/, '');
  return text === managed(body, markdown);
}

export const skillAgents = Object.freeze(['codex', 'agy', 'pi', 'opencode']);
function configHome() {
  const xdg = process.env.XDG_CONFIG_HOME;
  return xdg && isAbsolute(xdg) ? xdg : join(homedir(), '.config');
}
const selectionPath = () => join(configHome(), 'room', 'skill-agents.json');

function checkedAgents(agents) {
  if (!Array.isArray(agents) || agents.some(agent => !skillAgents.includes(agent)) || new Set(agents).size !== agents.length)
    throw new Error('Choose each agent at most once from codex,agy,pi,opencode, or use none.');
  return skillAgents.filter(agent => agents.includes(agent));
}

export function parseAgentSelection(csv) {
  if (typeof csv !== 'string') throw new Error('Expected a comma-separated agent selection or none.');
  return checkedAgents(csv.trim() === 'none' ? [] : csv.split(',').map(name => name.trim()));
}

// Resolve symlinks even when the final resource, or a symlink's destination, is still missing.
function physicalPath(path, hops = 0) {
  try { return realpathSync(path); }
  catch (error) {
    if (['ENOTDIR', 'ELOOP', 'EACCES', 'EPERM'].includes(error.code)) return null;
    if (error.code !== 'ENOENT') throw error;
  }
  const parent = physicalPath(dirname(path), hops);
  if (!parent) return null;
  const physical = join(parent, basename(path));
  if (!lstatSync(physical, {throwIfNoEntry:false})?.isSymbolicLink()) return physical;
  return hops < 40 ? physicalPath(resolve(parent, readlinkSync(physical)), hops + 1) : null;
}

function resourceText(target) {
  try {
    const st = target && lstatSync(target, {throwIfNoEntry:false});
    if (!st) return null;
    return st.isFile() ? readFileSync(target, 'utf8') : undefined;
  } catch (error) {
    if (['EACCES', 'EPERM'].includes(error.code)) return undefined;
    throw error;
  }
}

function resources() {
  const home = homedir();
  const codex = process.env.CODEX_HOME || join(home, '.codex');
  const pi = process.env.PI_CODING_AGENT_DIR || join(home, '.pi', 'agent');
  const oc = process.env.OPENCODE_CONFIG_DIR || join(configHome(), 'opencode');
  const command = isStandaloneRuntime()
    ? [process.execPath] : [process.execPath, join(root, 'bin', 'room.mjs')];
  const skillSource = readFileSync(join(root, 'skills', 'room', 'SKILL.md'), 'utf8').trimEnd();
  const skill = managed(
    skillSource +
      '\n\n## Installation command\n\nRun Room commands with this argument vector followed by the subcommand and its arguments:\n\n```json\n' +
      JSON.stringify(command) +
      '\n```\n',
    true
  );
  const loader = (file) =>
    managed('export { default } from ' + JSON.stringify(pathToFileURL(join(root, file)).href) + ';\n', false);
  const agy = join(home, '.gemini', 'config');
  const entry = (agent, base, relative, content) => {
    const path = join(base, relative);
    const target = physicalPath(path);
    const hostRoot = physicalPath(base);
    return {agent, path, target, content, local: Boolean(hostRoot && join(hostRoot, relative) === target)};
  };
  return [
    entry('codex', codex, 'skills/room/SKILL.md', skill),
    entry('agy', agy, 'skills/room/SKILL.md', skill),
    entry('pi', pi, 'skills/room/SKILL.md', skill),
    entry('pi', pi, 'extensions/room.js', loader('integrations/pi.js')),
    entry('opencode', oc, 'skills/room/SKILL.md', skill),
    entry('opencode', oc, 'plugins/room.js', loader('integrations/hosts/opencode.mjs'))
  ];
}

export function selectedAgents() {
  const state = selectionPath();
  const stat = lstatSync(state, {throwIfNoEntry:false});
  if (stat) {
    if (!stat.isFile()) throw new Error('Invalid Room agent selection file: ' + state);
    const text = readFileSync(state, 'utf8');
    try { return checkedAgents(JSON.parse(text)?.agents); }
    catch { throw new Error('Invalid Room agent selection in ' + state); }
  }
  // Old installs may have lost the loader or skill. A linked shared skill alone doesn't identify an integration.
  const legacy = resources().filter(file => {
    if (!['pi', 'opencode'].includes(file.agent)) return false;
    const markdown = file.path.endsWith('SKILL.md');
    if (markdown && !file.local) return false;
    const text = resourceText(file.target);
    return typeof text === 'string' && isManaged(text, markdown);
  });
  return [...new Set(['codex', 'agy', ...legacy.map(file => file.agent)])];
}

const legacyAgySkill = () => join(homedir(), '.gemini', 'antigravity-cli', 'skills', 'room', 'SKILL.md');

function skillPlan(agents) {
  const all = resources();
  const files = all.filter(file => agents.includes(file.agent));
  const original = new Map();
  const external = new Set([join(homedir(), '.agents', 'skills', 'room', 'SKILL.md'), legacyAgySkill()].map(path => physicalPath(path)));
  for (const file of files) {
    const {target, content, path} = file;
    if (!original.has(target)) original.set(target, resourceText(target));
    const text = original.get(target);
    const aliases = all.filter(other => other.target === target);
    const conflict = aliases.some(other => agents.includes(other.agent) && other.content !== content);
    const shared = external.has(target) || !aliases.some(other => other.local) || aliases.some(other => !agents.includes(other.agent));
    if (!target || conflict) file.reason = 'conflict';
    else if (text !== content) {
      if (shared || text === undefined || (text !== null && !isManaged(text, path.endsWith('SKILL.md')))) file.reason = 'conflict';
      else file.reason = text === null ? 'missing' : 'outdated';
    }
  }
  return {all, files, original, external};
}

function skillStatus(agents = selectedAgents()) {
  return skillPlan(agents).files.map(({agent, path, reason}) =>
    reason ? {agent, path, installed:false, reason} : {agent, path, installed:true});
}

function reconcileSkills(agents, state) {
  const {all, files, original, external} = skillPlan(agents);
  const conflict = files.find(file => file.reason === 'conflict');
  if (conflict) throw new Error('Conflicting shared or unmanaged Room resource: ' + conflict.path);
  // Record the desired set first so doctor --fix can finish an interrupted installation.
  const preferences = JSON.stringify({agents}) + '\n';
  if (!existsSync(state) || readFileSync(state, 'utf8') !== preferences) {
    safeUpdateJsonFile(state, () => ({ agents }), { mode: 0o600, pretty: false, backup: true });
  }
  for (const {path:entry, target:path, content, reason} of files) {
    if (!reason) continue;
    if (physicalPath(entry) !== path) throw new Error('Resource path changed during installation: ' + entry);
    if (existsSync(path) && lstatSync(path).isFile() && readFileSync(path, 'utf8') === content) continue;
    atomicWriteFile(path, content, {
      mode: 0o600,
      publish(tmp, dest) {
        if (original.get(dest) === null) {
          try {
            linkSync(tmp, dest);
          } catch (error) {
            if (error.code !== 'EEXIST' || !lstatSync(dest).isFile() || readFileSync(dest, 'utf8') !== content)
              throw error;
          }
          return;
        }
        if (!lstatSync(dest).isFile() || readFileSync(dest, 'utf8') !== original.get(dest))
          throw new Error('Resource changed during installation: ' + dest);
        renameSync(tmp, dest);
      }
    });
  }
  // A host's skill can share its physical file with another host or the user's skills library.
  const protectedPaths = new Set([...external, ...files.map(file => file.target), ...all.filter(file => !file.local).map(file => file.target)]);
  for (const file of all) {
    if (agents.includes(file.agent)) continue;
    const {path} = file;
    if (!existsSync(path)) continue;
    const stat = lstatSync(path);
    if (!stat.isFile() || protectedPaths.has(file.target) || physicalPath(path) !== file.target ||
        !isManaged(readFileSync(path, 'utf8'), path.endsWith('SKILL.md'))) {
      console.warn('Room kept a shared or unmanaged entry: ' + singleLine(path));
      continue;
    }
    rmSync(path);
  }
  const legacyAgy = legacyAgySkill();
  if (!agents.includes('agy') && existsSync(legacyAgy)) console.warn('Room kept an external Antigravity CLI skill: ' + singleLine(legacyAgy));
  return skillStatus(agents);
}

export function installSkills(csv) {
  const requested = csv === undefined ? undefined : parseAgentSelection(csv);
  const state = selectionPath();
  mkdirSync(dirname(state), {recursive:true, mode:0o700});
  const unlock = acquireLock(state + '.lock', process.env);
  try {
    const previous = selectedAgents();
    return reconcileSkills(requested ?? previous, state);
  } finally { unlock(); }
}

export function checkPermissionsAt(home, fix = false) {
  const issues = [];
  let fixed = false;
  const targets = [
    { path: home, wantMode: 0o700, mask: 0o077 },
    { path: join(home, 'room.sqlite'), wantMode: 0o600, mask: 0o077 },
    { path: join(home, 'agy-endpoints.json'), wantMode: 0o600, mask: 0o077 }
  ];
  const lanDir = join(home, 'lan');
  if (existsSync(lanDir)) {
    targets.push({ path: lanDir, wantMode: 0o700, mask: 0o077 });
    for (const file of ['identity.json', 'config.json', 'peers.json', 'daemon.json']) {
      targets.push({ path: join(lanDir, file), wantMode: 0o600, mask: 0o077 });
    }
  }
  for (const target of targets) {
    let st;
    try {
      st = lstatSync(target.path);
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      issues.push({ path: target.path, detail: error.message });
      continue;
    }
    if (st.isSymbolicLink() || st.uid !== process.getuid()) {
      issues.push({ path: target.path, detail: 'untrusted owner or symlink' });
      continue;
    }
    if ((st.mode & target.mask) !== 0) {
      if (fix) {
        try {
          chmodSync(target.path, target.wantMode);
          const rechecked = lstatSync(target.path);
          if ((rechecked.mode & target.mask) === 0) {
            fixed = true;
            continue;
          }
        } catch (error) {
          issues.push({ path: target.path, detail: 'chmod failed: ' + error.message });
          continue;
        }
      }
      issues.push({ path: target.path, detail: 'mode ' + (st.mode & 0o777).toString(8) });
    }
  }
  return {
    name: 'permissions',
    status: issues.length ? 'fail' : 'ok',
    fixed,
    issues
  };
}

async function checkStaleLeases(room, fix) {
  const db = room.catalog.db;
  const staleActivity = [];
  for (const row of db.prepare("SELECT address, pid, observed_at FROM room_activity WHERE status != 'offline' AND pid IS NOT NULL").all()) {
    if (!processOwnsLease(row.pid, null, row.observed_at)) staleActivity.push(row.address);
  }
  const hostLeases = await inspectHostLeases(db, false);
  const staleWorker = Boolean(hostLeases.agy?.stale);
  const staleLocks = [];
  for (const dir of [room.home, join(room.home, 'lan')]) {
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.lock')) continue;
      const lockPath = join(dir, entry.name);
      if (isStaleLockFile(lockPath).stale) staleLocks.push(lockPath);
    }
  }

  let fixed = false;
  if (fix && (staleActivity.length || staleWorker || staleLocks.length)) {
    let repaired = 0;
    for (const address of staleActivity) {
      repaired += db.prepare("UPDATE room_activity SET status='offline', pid=NULL, observed_at=? WHERE address=?").run(Date.now(), address).changes;
    }
    if (staleWorker) {
      const res = await inspectHostLeases(db, true);
      if (res.agy?.fixed) repaired++;
    }
    for (const lockPath of staleLocks) {
      try {
        const unlock = acquireLock(lockPath, { ROOM_LOCK_TIMEOUT_MS: '500' });
        unlock();
        repaired++;
      } catch (error) {
        console.error('Room doctor stale lock cleanup failed:', singleLine(error?.message || String(error)));
      }
    }
    fixed = repaired > 0;
    const after = await checkStaleLeases(room, false);
    return { ...after, fixed };
  }

  const count = staleActivity.length + (staleWorker ? 1 : 0) + staleLocks.length;
  return {
    name: 'stale_leases',
    status: count ? 'fail' : 'ok',
    fixed,
    count,
    staleActivity,
    staleWorker,
    staleLocks
  };
}

function checkHostBinaries(agents) {
  const binaryByAgent = {
    codex: { bin: 'codex', env: 'ROOM_CODEX_BIN', desktop: DESKTOP_CODEX_CLI },
    agy: { bin: 'agy', env: 'ROOM_AGY_BIN' },
    pi: { bin: 'pi' },
    opencode: { bin: 'opencode' }
  };
  const missing = [];
  for (const agent of agents) {
    const spec = binaryByAgent[agent];
    if (!spec) continue;
    const override = spec.env ? process.env[spec.env] : undefined;
    const found = Boolean(
      resolveHostBinary(spec.bin, {
        override,
        extraPaths: override ? [] : spec.desktop ? [spec.desktop] : []
      })
    );
    if (!found) missing.push(agent);
  }
  return {
    name: 'host_binaries',
    status: missing.length ? 'warn' : 'ok',
    missing
  };
}

function checkCodexSandbox(home, agents) {
  if (!agents.includes('codex')) return null;
  const info = inspectCodexSandboxConfig(home, process.env);
  if (!info.codexDirExists || !info.configExists) return null;
  return {
    name: 'codex_sandbox',
    status: info.roomWritable ? 'ok' : 'warn',
    mode: info.mode,
    configPath: info.configPath,
    roomHome: info.roomHome,
    roomWritable: info.roomWritable,
    writableRoots: info.writableRoots,
    snippet: info.snippet
  };
}

export async function doctor(room, fix, { permissionsFixed = false } = {}) {
  const skills = fix ? installSkills() : skillStatus();
  const database = room.catalog.db.prepare('PRAGMA quick_check').get().quick_check;
  const agents = [...new Set(skills.map(s => s.agent))];
  const perm = checkPermissionsAt(room.home, fix);
  if (permissionsFixed) perm.fixed = true;
  const sandbox = checkCodexSandbox(room.home, agents);
  const checks = [
    perm,
    await checkStaleLeases(room, fix),
    checkHostBinaries(agents),
    ...(sandbox ? [sandbox] : [])
  ];
  return {
    version,
    node: process.versions.node,
    database,
    registered: room.peers().length,
    agents,
    skills,
    checks,
    ok: database === 'ok' && skills.every((s) => s.installed) && checks.every((c) => c.status !== 'fail')
  };
}

export function degradedDoctor(home, dbError, fix = false) {
  const skills = fix ? installSkills() : skillStatus();
  const agents = [...new Set(skills.map(s => s.agent))];
  const perm = checkPermissionsAt(home, fix);
  const sandbox = checkCodexSandbox(home, agents);
  const checks = [perm, checkHostBinaries(agents), ...(sandbox ? [sandbox] : [])];
  return {
    version,
    node: process.versions.node,
    database: 'permission-error: ' + dbError.message,
    registered: 0,
    agents,
    skills,
    checks,
    ok: false
  };
}

export function codexRollout(name) {
  const match = /^rollout-(\d{4}-.+?)-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl$/i.exec(name);
  const id = match?.[2].toLowerCase();
  return match && { threadId: id, address: 'codex:' + id, timestamp: match[1] };
}

// Read the standard rollout filenames, never transcript bodies.
export function codexHistory(limit = 20) {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('Expected a positive integer limit.');
  const dir = join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'sessions');
  if (!existsSync(dir)) return [];
  const walk = (folder, depth) =>
    readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
      const path = join(folder, entry.name);
      if (entry.isDirectory() && depth < 3 && /^\d{2,4}$/.test(entry.name)) return walk(path, depth + 1);
      const rollout = entry.isFile() && codexRollout(entry.name);
      return rollout ? [rollout] : [];
    });
  return walk(dir, 0)
    .sort((a, b) => b.timestamp.localeCompare(a.timestamp))
    .slice(0, limit);
}

function git(...args) {
  return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', timeout: 40000 }).trim();
}

const numberPart = '(0|[1-9][0-9]*)';
const prePart = '(' + numberPart + '|[0-9]*[A-Za-z-][A-Za-z0-9-]*)';
const buildPart = '[A-Za-z0-9-]+';
const releaseVersionPattern = new RegExp('^v?' + numberPart + '[.]' + numberPart + '[.]' + numberPart +
  '(-' + prePart + '([.]' + prePart + ')*)?([+]' + buildPart + '([.]' + buildPart + ')*)?$');

export function isReleaseVersion(value) {
  return typeof value === 'string' && releaseVersionPattern.test(value);
}

function newerRelease(candidate, installed) {
  const parts = (v) => v.replace(/^v/, '').split('+')[0].split(/-(.*)/).slice(0, 2);
  const [v, pre] = parts(candidate),
    [current, oldPre] = parts(installed);
  const a = v.split('.').map(BigInt),
    b = current.split('.').map(BigInt);
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  if (!pre || !oldPre) return !pre && Boolean(oldPre);
  const x = pre.split('.'),
    y = oldPre.split('.');
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    if (x[i] === y[i]) continue;
    const xn = /^\d+$/.test(x[i]),
      yn = /^\d+$/.test(y[i]);
    if (xn && yn) return BigInt(x[i]) > BigInt(y[i]);
    return xn !== yn ? yn : x[i] > y[i];
  }
  return x.length > y.length;
}

const DEFAULT_UPGRADE_TIMEOUT_MS = 600_000;

function downloadViaGh(assetId, timeoutMs) {
  return new Promise((resolveDownload, rejectDownload) => {
    const child = spawn(
      'gh',
      [
        'api',
        '--hostname',
        'github.com',
        '-H',
        'Accept: application/octet-stream',
        'repos/' + repo + '/releases/assets/' + assetId
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] }
    );
    const chunks = [];
    let size = 0;
    let stderr = '';
    let settled = false;
    const finish = (err, buf) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) rejectDownload(err);
      else resolveDownload(buf);
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      finish(new Error('gh asset download timed out'));
    }, timeoutMs);
    child.stdout.on('data', (chunk) => {
      size += chunk.byteLength;
      if (size > 256 * 1024 * 1024) {
        try { child.kill('SIGKILL'); } catch {}
        finish(new Error('Release asset exceeds 256MB limit.'));
        return;
      }
      chunks.push(chunk);
    });
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 2048) stderr += chunk.toString('utf8');
    });
    child.once('error', (err) => finish(err));
    child.once('close', (code) => {
      if (code === 0) finish(null, Buffer.concat(chunks));
      else finish(new Error(stderr.trim() || 'gh asset download failed (exit ' + String(code) + ')'));
    });
  });
}

async function downloadViaFetch(latest, assetName, timeoutMs) {
  const res = await fetch(
    'https://github.com/' + repo + '/releases/download/' + encodeURIComponent(latest) + '/' + assetName,
    { signal: AbortSignal.timeout(timeoutMs) }
  );
  if (!res.ok) throw new Error('Release asset download failed: ' + res.status);
  return Buffer.from(await res.arrayBuffer());
}

export async function upgrade(check) {
  assertAllowedRuntime();
  // Source installs follow the exact Git upstream selected by their owner.
  if (existsSync(join(root, '.git'))) {
    const remote = git('remote', 'get-url', 'origin');
    if (!/^(?:https:\/\/github\.com\/|git@github\.com:)duofengkuanga\/Room(?:\.git)?$/i.test(remote))
      throw new Error('Unexpected update repository.');
    const branch = git('symbolic-ref', '--short', 'HEAD');
    const upstream = git('rev-parse', '--abbrev-ref', '@{u}');
    if (!upstream.startsWith('origin/')) throw new Error('Expected an origin tracking branch.');
    const source = upstream.slice('origin/'.length);
    const latest = git('ls-remote', '--exit-code', '--heads', 'origin', 'refs/heads/' + source).split(
      /\s/
    )[0];
    const current = git('rev-parse', 'HEAD');
    let ahead = false;
    if (current !== latest) {
      try {
        git('merge-base', '--is-ancestor', latest, current);
        ahead = true;
      } catch {
        /* Remote hash may not be local yet. */
      }
    }
    const result = {
      name: 'room',
      version,
      current,
      latest,
      branch,
      update_available: current !== latest && !ahead
    };
    if (!check && result.update_available) {
      if (git('status', '--porcelain')) throw new Error('The checkout contains local changes.');
      git('fetch', 'origin', 'refs/heads/' + source);
      if (git('rev-parse', 'FETCH_HEAD') !== latest)
        throw new Error('Remote changed during update. Check again.');
      git('merge-base', '--is-ancestor', current, latest);
      git('merge', '--ff-only', latest);
      if (git('rev-parse', 'HEAD') !== latest) throw new Error('Local branch is ahead of the update.');
      result.updated = true;
    }
    return result;
  }
  const endpoint = 'repos/' + repo + '/releases/latest';
  let info, authenticated = false;
  try {
    info = JSON.parse(execFileSync('gh', ['api', '--hostname', 'github.com', endpoint], {
      encoding:'utf8',timeout:20000,stdio:['ignore','pipe','pipe']
    }));
    authenticated = true;
  } catch {
    const res=await fetch('https://api.github.com/'+endpoint,{signal:AbortSignal.timeout(20000)});
    if(!res.ok) throw new Error('No accessible Room release (HTTP '+res.status+'). Private releases need an authenticated gh installation.');
    info=await res.json();
  }
  const latest = info.tag_name;
  if (!isReleaseVersion(latest)) throw new Error('Unexpected release tag.');
  const result = {
    name: 'room',
    current: version,
    latest,
    update_available: newerRelease(latest, version)
  };
  if (!check && result.update_available) {
    const asset = info.assets?.find((a) => a.name === 'room-darwin-arm64');
    if (!asset || !/^sha256:[0-9a-f]{64}$/.test(asset.digest || ''))
      throw new Error('No verified executable for this platform.');
    const bin = process.execPath;
    if (!process.versions.bun || process.env.ROOM_STANDALONE !== '1' || !/^room$/i.test(basename(bin)))
      throw new Error('Use the install manager that owns this source installation.');
    const originalDigest = 'sha256:' + checksum(readFileSync(bin));
    if(!Number.isSafeInteger(asset.id) || asset.id<=0) throw new Error('Invalid release asset ID.');
    const envTimeout = Number(process.env.ROOM_UPGRADE_TIMEOUT_MS);
    const downloadTimeoutMs = Number.isFinite(envTimeout) && envTimeout > 0 ? Math.floor(envTimeout) : DEFAULT_UPGRADE_TIMEOUT_MS;
    let bytes;
    if (authenticated) {
      try {
        bytes = await downloadViaGh(asset.id, downloadTimeoutMs);
      } catch {
        bytes = await downloadViaFetch(latest, asset.name, downloadTimeoutMs);
      }
    } else {
      bytes = await downloadViaFetch(latest, asset.name, downloadTimeoutMs);
    }
    if ('sha256:' + checksum(bytes) !== asset.digest) throw new Error('Release digest mismatch.');
    atomicWriteFile(bin, bytes, {
      mode: 0o755,
      publish(tmp, dest) {
        if (!lstatSync(dest).isFile() || 'sha256:' + checksum(readFileSync(dest)) !== originalDigest)
          throw new Error('Installed executable changed during update.');
        renameSync(tmp, dest);
      }
    });
    result.updated = true;
  }
  return result;
}
