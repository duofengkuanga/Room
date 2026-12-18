export const DELIVERY_EXIT = Object.freeze({
  OK: 0,
  NOT_STORED: 1,
  WAKE_FAILED: 2,
  UNKNOWN_OUTCOME: 3
});

const wakeByDelivery = {
  unknown: 'unknown',
  unavailable: 'failed',
  failed: 'failed',
  stored: 'parked',
  parked: 'parked',
  deferred: 'deferred',
  queued: 'accepted',
  submitted: 'accepted',
  accepted: 'accepted',
  skipped: 'skipped',
  none: 'none'
};

export function wakeState(delivery) {
  return Object.hasOwn(wakeByDelivery, delivery) ? wakeByDelivery[delivery] : 'unknown';
}

export function classifyDeliveryExit(wake) {
  const state = wakeState(wake);
  if (state === 'unknown') return DELIVERY_EXIT.UNKNOWN_OUTCOME;
  if (state === 'failed') return DELIVERY_EXIT.WAKE_FAILED;
  return DELIVERY_EXIT.OK;
}

export function aggregateDeliveryOutcome(deliveries, quiet = false) {
  if (quiet && !deliveries.some(status => ['unknown', 'unavailable', 'failed'].includes(status))) return 'skipped';
  if (!deliveries.length) return 'none';
  return ['unknown', 'unavailable', 'failed', 'stored', 'parked', 'deferred', 'queued', 'submitted', 'skipped']
    .find(state => deliveries.includes(state)) ?? deliveries[0];
}

export function collectingSink({ quiet = false } = {}) {
  const list = [];
  return {
    record(entry) {
      list.push(entry);
    },
    entries() {
      return [...list];
    },
    outcome() {
      const statuses = list.map(item => (typeof item === 'string' ? item : item?.delivery ?? 'unknown'));
      return aggregateDeliveryOutcome(statuses, quiet);
    },
    wake() {
      return wakeState(this.outcome());
    },
    exitCode() {
      return classifyDeliveryExit(this.wake());
    }
  };
}

export function bufferedSink(delegate) {
  const pending = new Map();
  let next = 0;
  return {
    record(index, entry) {
      pending.set(index, entry);
      while (pending.has(next)) {
        delegate.record(pending.get(next));
        pending.delete(next);
        next++;
      }
    },
    flush() {
      for (const key of [...pending.keys()].sort((a, b) => a - b)) {
        delegate.record(pending.get(key));
        pending.delete(key);
      }
      return delegate;
    }
  };
}

export const REMOTE_RECEIPT_PREFIX = 'Remote commit confirmed: ';

export function committedReceipt(value) {
  return value && (value.stored === undefined || value.stored === true) &&
    ['stored', 'submitted', 'queued', 'skipped', 'deferred', 'parked', 'unavailable', 'unknown'].includes(value.delivery) &&
    typeof value.channel === 'string' && /^dm-[\da-f]{40}$/.test(value.channel) &&
    Number.isSafeInteger(value.seq) && value.seq >= 1;
}

export function remoteResult(result) {
  let receipt = null;
  if (result.detail?.startsWith(REMOTE_RECEIPT_PREFIX)) {
    try {
      const saved = JSON.parse(result.detail.slice(REMOTE_RECEIPT_PREFIX.length));
      if (committedReceipt(saved)) receipt = saved;
    } catch { /* An incomplete local receipt cannot establish a remote commit. */ }
  }
  const stored = receipt ? true : result.delivery === 'unavailable' && !result.detail?.startsWith(REMOTE_RECEIPT_PREFIX) ? false : null;
  const delivery = receipt?.delivery ?? result.delivery;
  const wake = stored === null ? 'unknown' : wakeState(delivery);
  return {
    ...result,
    local_channel: result.channel,
    local_seq: result.seq,
    channel: receipt?.channel ?? null,
    seq: receipt?.seq ?? null,
    remote: true,
    remote_stored: stored,
    stored,
    wake
  };
}
