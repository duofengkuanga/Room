import { createRequire } from 'node:module';
import { assertAllowedHost } from './identity.mjs';
import { singleLine } from './terminal-output.mjs';

const requireModule = createRequire(import.meta.url);
const customDeliveryAdapters = new Map();
const customDiscoveryAdapters = new Map();

const builtinDeliveryAdapters = [
  {
    name: 'grok',
    match: recipient => recipient.startsWith('grok:'),
    async deliver(message, options) {
      const { deliverGrok } = await import('../integrations/hosts/grok.mjs');
      return deliverGrok(message, options);
    }
  },
  {
    name: 'antigravity',
    match: recipient => recipient.startsWith('antigravity:'),
    async deliver(message, options) {
      const { deliverAntigravity } = await import('../integrations/hosts/agy-session.mjs');
      return deliverAntigravity(message, options);
    }
  },
  {
    name: 'agy',
    match: recipient => recipient === 'agy:receiver',
    async deliver(message, options) {
      const { enqueueAgy } = await import('../integrations/hosts/agy.mjs');
      return enqueueAgy(message, options);
    }
  },
  {
    name: 'lan',
    match: recipient => recipient.startsWith('lan:'),
    async deliver(message, options) {
      const { deliverRemote } = await import('../integrations/lan/index.mjs');
      return deliverRemote(message, options);
    }
  }
];

const builtinDiscoveryAdapters = [
  {
    name: 'grok',
    async discover() {
      const { listGrokSessions } = await import('../integrations/hosts/grok.mjs');
      const { sessions } = await listGrokSessions();
      return sessions.map(entry => ({
        host: 'grok',
        id: entry.id,
        status: entry.status || 'available',
        cwd: entry.cwd ?? null
      }));
    }
  },
  {
    name: 'antigravity',
    async discover(context) {
      const { discoverAntigravitySessions } = await import('../integrations/hosts/agy-session.mjs');
      return discoverAntigravitySessions(context);
    }
  }
];

function validateAdapterName(name) {
  if (typeof name !== 'string' || !name.trim()) {
    throw new Error('Adapter name is required.');
  }
  assertAllowedHost(name);
  return name.trim().toLowerCase();
}

export function registerDeliveryAdapter(name, adapter) {
  const key = validateAdapterName(name);
  if (typeof adapter?.match !== 'function' || typeof adapter?.deliver !== 'function') {
    throw new Error('Delivery adapter must provide match(recipient) and deliver(message, options).');
  }
  customDeliveryAdapters.set(key, { name: key, match: adapter.match, deliver: adapter.deliver });
}

export function unregisterDeliveryAdapter(name) {
  return customDeliveryAdapters.delete(String(name ?? '').trim().toLowerCase());
}

export function registerDiscoveryAdapter(name, adapter) {
  const key = validateAdapterName(name);
  if (typeof adapter?.discover !== 'function') {
    throw new Error('Discovery adapter must provide discover().');
  }
  customDiscoveryAdapters.set(key, { name: key, discover: adapter.discover });
}

export function resolveDeliveryAdapter(recipient) {
  for (const adapter of customDeliveryAdapters.values()) {
    if (adapter.match(recipient)) return adapter.deliver;
  }
  for (const adapter of builtinDeliveryAdapters) {
    if (adapter.match(recipient)) return adapter.deliver;
  }
  return null;
}

export async function discoverExternalSessions(filterName, context) {
  const key = filterName ? String(filterName).toLowerCase() : null;
  const adapters = [...customDiscoveryAdapters.values(), ...builtinDiscoveryAdapters]
    .filter(adapter => !key || adapter.name === key);
  const results = [];
  for (const adapter of adapters) {
    try {
      const entries = await adapter.discover(context);
      if (Array.isArray(entries)) results.push(...entries);
    } catch (error) {
      console.error('Room discovery adapter failed (' + adapter.name + '):', singleLine(error?.message || String(error)));
    }
  }
  return results;
}

export function registerHostEndpoint(session, home, env = process.env, cwd = process.cwd()) {
  if (typeof session === 'string' && session.startsWith('antigravity:')) {
    const { registerAntigravityEndpoint } = requireModule('../integrations/hosts/agy-session.mjs');
    return registerAntigravityEndpoint(session, home, env, cwd);
  }
  return false;
}

export async function unregisterHostEndpoint(session, home, env = process.env, aliases = []) {
  let endpointRemoved = false;
  if (typeof session === 'string' && session.startsWith('antigravity:')) {
    const { removeAntigravityEndpoint } = await import('../integrations/hosts/agy-session.mjs');
    endpointRemoved = removeAntigravityEndpoint(session, home, env);
  }
  let lark = { watches: 0, partyMembers: 0, partyAsks: 0, hubTargets: 0 };
  if (typeof session === 'string' && session) {
    const { removeSessionBindings } = await import('../integrations/lark/lark.mjs');
    lark = removeSessionBindings([session, ...aliases], { ...env, ROOM_HOME: home });
  }
  return { endpointRemoved, lark };
}

export async function inspectHostLeases(db, fix = false) {
  const { inspectAgyWorkerLease } = await import('../integrations/hosts/agy.mjs');
  return {
    agy: inspectAgyWorkerLease(db, fix)
  };
}

export async function createHostSession(host, options = {}) {
  const key = validateAdapterName(host);
  if (key === 'antigravity') {
    const { createAntigravityConversation } = await import('../integrations/hosts/agy-session.mjs');
    return createAntigravityConversation(options);
  }
  return { ok: false, reason: 'unsupported', error: `Host ${key} does not support live session creation.` };
}

export async function inspectHostTurnOutcome(address, demand, options = {}) {
  if (typeof address === 'string' && address.startsWith('antigravity:')) {
    const { inspectAntigravityTurnOutcome } = await import('../integrations/hosts/agy-session.mjs');
    return inspectAntigravityTurnOutcome(address, demand, options);
  }
  return null;
}

export async function listLiveHostWindows(host, options = {}) {
  const key = validateAdapterName(host);
  if (key === 'agy' || key === 'antigravity') {
    const { listLiveAgyWindows } = await import('../integrations/hosts/agy-session.mjs');
    return listLiveAgyWindows(options);
  }
  return [];
}
