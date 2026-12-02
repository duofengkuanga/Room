import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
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

function resources() {
  const home = homedir();
  const codex = process.env.CODEX_HOME || join(home, '.codex');
  const pi = process.env.PI_CODING_AGENT_DIR || join(home, '.pi', 'agent');
  const oc =
    process.env.OPENCODE_CONFIG_DIR || join(process.env.XDG_CONFIG_HOME || join(home, '.config'), 'opencode');
  const command = process.versions.bun && process.env.ROOM_STANDALONE === '1'
    ? [process.execPath] : [process.execPath, join(root, 'bin', 'room.mjs')];
  const skill = managed(readFileSync(join(root, 'skills', 'room', 'SKILL.md'), 'utf8') +
    '\nFor this installation, run Room commands with this argument vector followed by the subcommand and its arguments:\n\n' +
    JSON.stringify(command) + '\n', true);
  const loader = (file) =>
    managed('export { default } from ' + JSON.stringify(pathToFileURL(join(root, file)).href) + ';\n', false);
  return [
    [join(codex, 'skills', 'room', 'SKILL.md'), skill],
    [join(pi, 'skills', 'room', 'SKILL.md'), skill],
    [join(oc, 'skills', 'room', 'SKILL.md'), skill],
    [join(pi, 'extensions', 'room.js'), loader('integrations/pi.js')],
    [join(oc, 'plugins', 'room.js'), loader('integrations/hosts/opencode.mjs')]
  ];
}

export function skillStatus() {
  return resources().map(([path, content]) => ({
    path,
    installed: existsSync(path) && lstatSync(path).isFile() && readFileSync(path, 'utf8') === content
  }));
}

export function installSkills() {
  const files = resources();
  const original = new Map();
  for (const [path, content] of files) {
    const st = lstatSync(path, { throwIfNoEntry: false });
    if (!st) continue;
    if (!st.isFile()) throw new Error('Existing unmanaged resource: ' + path);
    const text = readFileSync(path, 'utf8');
    if (text !== content && !isManaged(text, path.endsWith('SKILL.md')))
      throw new Error('Existing unmanaged resource: ' + path);
    original.set(path, text);
  }
  for (const [path, content] of files) {
    if (existsSync(path) && readFileSync(path, 'utf8') === content) continue;
    mkdirSync(dirname(path), { recursive: true });
    const tmp = path + '.' + randomUUID() + '.tmp';
    try {
      writeFileSync(tmp, content, { mode: 0o600, flag: 'wx' });
      if (!original.has(path)) {
        try {
          linkSync(tmp, path);
        } catch (error) {
          if (error.code !== 'EEXIST' || !lstatSync(path).isFile() || readFileSync(path, 'utf8') !== content)
            throw error;
        }
      } else {
        if (!lstatSync(path).isFile() || readFileSync(path, 'utf8') !== original.get(path))
          throw new Error('Resource changed during installation: ' + path);
        renameSync(tmp, path);
      }
    } finally {
      rmSync(tmp, { force: true });
    }
  }
  return skillStatus();
}

export function doctor(room, fix) {
  const skills = fix ? installSkills() : skillStatus();
  const database = room.catalog.db.prepare('PRAGMA quick_check').get().quick_check;
  return {
    version,
    node: process.versions.node,
    database,
    registered: room.peers().length,
    skills,
    ok: database === 'ok' && skills.every((s) => s.installed)
  };
}

export function codexRollout(name) {
  const match = /^rollout-(\d{4}-.+?)-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl$/i.exec(name);
  return match && { threadId: match[2], address: 'codex:' + match[2], timestamp: match[1] };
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

export async function upgrade(check) {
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
    const asset = info.assets?.find(
      (a) =>
        a.name ===
        'room-' + process.platform + '-' + process.arch + (process.platform === 'win32' ? '.exe' : '')
    );
    if (!asset || !/^sha256:[0-9a-f]{64}$/.test(asset.digest || ''))
      throw new Error('No verified executable for this platform.');
    const bin = process.execPath;
    if (!process.versions.bun || process.env.ROOM_STANDALONE !== '1' || !/^room(?:\.exe)?$/i.test(basename(bin)))
      throw new Error('Use the install manager that owns this source installation.');
    const originalDigest = 'sha256:' + checksum(readFileSync(bin));
    if(!Number.isSafeInteger(asset.id) || asset.id<=0) throw new Error('Invalid release asset ID.');
    let bytes;
    if(authenticated) bytes = execFileSync(
      'gh',
      [
        'api',
        '--hostname',
        'github.com',
        '-H',
        'Accept: application/octet-stream',
        'repos/' + repo + '/releases/assets/' + asset.id
      ],
      { maxBuffer: 256 * 1024 * 1024, timeout: 120000 }
    );
    else {
      const res=await fetch('https://github.com/'+repo+'/releases/download/'+encodeURIComponent(latest)+'/'+asset.name,
        {signal:AbortSignal.timeout(120000)});
      if(!res.ok) throw new Error('Release asset download failed: '+res.status);
      bytes=Buffer.from(await res.arrayBuffer());
    }
    if (process.platform === 'win32') {
      const { scheduleWindowsUpgrade } = await import('./windows-upgrade.mjs');
      const pending = await scheduleWindowsUpgrade({ target: bin, bytes, digest: asset.digest, version: latest, originalDigest });
      return { ...result, ...pending };
    }
    if ('sha256:' + checksum(bytes) !== asset.digest) throw new Error('Release digest mismatch.');
    const tmp = bin + '.' + randomUUID() + '.tmp';
    try {
      writeFileSync(tmp, bytes, { mode: 0o755, flag: 'wx' });
      if (!lstatSync(bin).isFile() || 'sha256:' + checksum(readFileSync(bin)) !== originalDigest)
        throw new Error('Installed executable changed during update.');
      renameSync(tmp, bin);
    } finally {
      rmSync(tmp, { force: true });
    }
    result.updated = true;
  }
  return result;
}
