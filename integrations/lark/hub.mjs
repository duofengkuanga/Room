import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import { extractAntigravityTranscriptReply } from '../../lib/agy-transcript.mjs';
import { extractCodexRolloutReply, findCodexRolloutPath } from '../../lib/codex-rollout.mjs';
import { neutralizeWakeBody } from '../../lib/delivery.mjs';
import {
  drainAgyInjects,
  enqueueAgyInject,
  formatHostTurnError,
  getAwayMode,
  getGateMode,
  isAgyGateHookInstalled,
  listInterventions,
  markRemoteSession,
  normalizeGateId,
  resolveIntervention,
  setAwayMode
} from '../../lib/gate.mjs';
import { createHostSession, inspectHostTurnOutcome } from '../../lib/host-registry.mjs';
import { DESKTOP_CODEX_CLI, resolveHostBinary, stripHostSessionEnv } from '../../lib/identity.mjs';
import { version as roomVersion } from '../../lib/maintenance.mjs';
import { Room } from '../../lib/room.mjs';
import { loadSessionMetaMap } from '../../lib/session-meta.mjs';
import { loadSpawnState, pickLauncher, spawnNativeSession } from '../../lib/spawn.mjs';
import { singleLine } from '../../lib/terminal-output.mjs';
import {
  LARK_SENDER,
  clipUtf8Bytes,
  larkChildEnv,
  larkProfile,
  parseLarkJson,
  readState,
  updateState
} from './lark.mjs';

const USAGE_TIMEOUT_MS = 20_000;
const MAX_USAGE_STDOUT_BYTES = 512 * 1024;

const HANDLED_HUB_KEEP = 500;
const PENDING_DEMAND_KEEP = 100;
const UNRESTRICTED_SESSION_KEEP = 50;
const PENDING_DEMAND_TTL_MS = 48 * 3_600_000;
const CARD_ROLLOVER_MS = 13 * 86_400_000;
const MAX_CARD_ITEMS = 10;
const SYNC_INTERVAL_MS = 1000;
const ROLLOUT_REPLY_GRACE_MS = 1500;
const DEMAND_BYTES = 3000;
const MAX_BOT_TEXT_CHARS = 3500;
const DEFAULT_AGY_TIMEOUT_S = 3600;
const DEFAULT_CODEX_TIMEOUT_S = 3600;
const MAX_AGY_STDOUT_BYTES = 4 * 1024 * 1024;
const UUID_RE = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

function emptyHub() {
  return {
    enabled: false,
    ownerOpenId: null,
    target: null,
    defaultCwd: null,
    chatId: null,
    cardMessageId: null,
    cardCreatedAt: 0,
    cardFingerprint: '',
    pendingNewSession: null,
    handledEvents: [],
    pendingDemands: [],
    unrestrictedSessions: []
  };
}

function normalizePendingNewSession(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const host = raw.host === 'codex' ? 'codex' : raw.host === 'antigravity' ? 'antigravity' : null;
  if (!host) return null;
  return {
    host,
    cwd: typeof raw.cwd === 'string' && raw.cwd.trim() ? raw.cwd : null,
    unrestricted: raw.unrestricted !== false,
    queueKey: typeof raw.queueKey === 'string' && raw.queueKey.trim() ? raw.queueKey : null
  };
}

export function hubState(state) {
  const raw = state?.hub && typeof state.hub === 'object' ? state.hub : {};
  const h = {
    ...emptyHub(),
    ...raw,
    pendingNewSession: normalizePendingNewSession(raw.pendingNewSession),
    handledEvents: Array.isArray(raw.handledEvents) ? raw.handledEvents : [],
    pendingDemands: Array.isArray(raw.pendingDemands) ? raw.pendingDemands : [],
    unrestrictedSessions: Array.isArray(raw.unrestrictedSessions) ? raw.unrestrictedSessions : []
  };
  if (state && typeof state === 'object') state.hub = h;
  return h;
}

export function configureHub(patch, env = process.env) {
  return updateState(env, (state) => {
    const h = hubState(state);
    Object.assign(h, patch);
    if (typeof patch?.target === 'string' && patch.target.trim() && !Object.hasOwn(patch, 'pendingNewSession')) {
      h.pendingNewSession = null;
    }
    h.pendingNewSession = normalizePendingNewSession(h.pendingNewSession);
    if (h.handledEvents.length > HANDLED_HUB_KEEP) {
      h.handledEvents = h.handledEvents.slice(-HANDLED_HUB_KEEP);
    }
    if (h.pendingDemands.length > PENDING_DEMAND_KEEP) {
      h.pendingDemands = h.pendingDemands.slice(-PENDING_DEMAND_KEEP);
    }
    if (h.unrestrictedSessions.length > UNRESTRICTED_SESSION_KEEP) {
      h.unrestrictedSessions = h.unrestrictedSessions.slice(-UNRESTRICTED_SESSION_KEEP);
    }
    return { ...h };
  });
}

function recordUnrestrictedSession(address, env) {
  if (typeof address !== 'string' || !address.trim()) return;
  const norm = address.trim().toLowerCase();
  updateState(env, (state) => {
    const h = hubState(state);
    h.unrestrictedSessions = h.unrestrictedSessions.filter((s) => typeof s === 'string' && s.toLowerCase() !== norm);
    h.unrestrictedSessions.push(norm);
    if (h.unrestrictedSessions.length > UNRESTRICTED_SESSION_KEEP) {
      h.unrestrictedSessions = h.unrestrictedSessions.slice(-UNRESTRICTED_SESSION_KEEP);
    }
  });
}

function isUnrestrictedSession(hub, address) {
  if (!hub || !Array.isArray(hub.unrestrictedSessions) || typeof address !== 'string' || !address.trim()) return false;
  const norm = address.trim().toLowerCase();
  return hub.unrestrictedSessions.some((s) => typeof s === 'string' && s.toLowerCase() === norm);
}

function recordPendingDemand(id, target, env, now = Date.now(), address = null, extra = null) {
  if (!id) return;
  updateState(env, (state) => {
    const h = hubState(state);
    const cutoff = now - PENDING_DEMAND_TTL_MS;
    h.pendingDemands = h.pendingDemands.filter((d) => d && d.id && d.id !== id && (d.at || 0) >= cutoff);
    const item = { id: String(id), target: String(target || ''), at: now };
    if (typeof address === 'string' && address) item.address = address;
    if (extra && typeof extra === 'object') {
      for (const [k, v] of Object.entries(extra)) {
        if (v !== undefined && v !== null) item[k] = v;
      }
    }
    h.pendingDemands.push(item);
    if (h.pendingDemands.length > PENDING_DEMAND_KEEP) {
      h.pendingDemands = h.pendingDemands.slice(-PENDING_DEMAND_KEEP);
    }
  });
}

function resolveNativeTerminalMode(host, env, deps = {}) {
  const mode = typeof env?.ROOM_LARK_SPAWN_MODE === 'string' ? env.ROOM_LARK_SPAWN_MODE.trim().toLowerCase() : '';
  if (mode === 'headless') return null;
  if (!deps.spawnNative) {
    if (host === 'antigravity' && deps.runAgy) return null;
    if (host === 'codex' && deps.runCodex) return null;
  }
  const via = mode || env?.ROOM_SPAWN_VIA?.trim() || undefined;
  const picked = pickLauncher(via, { env });
  if (!picked.ok || picked.launcher === 'headless') return null;
  return picked.launcher;
}

function markHandledByOfflineFallback(messageId, env, host = 'agy') {
  if (!messageId) return;
  let room;
  try {
    room = new Room(null, env?.ROOM_HOME);
    room.catalog.db
      .prepare("UPDATE messages SET delivery = 'skipped', detail = ? WHERE id = ? AND delivery IN ('stored', 'parked', 'unavailable', 'failed')")
      .run(`Handled by Lark Hub offline ${singleLine(host)} fallback.`, messageId);
  } catch {
  } finally {
    room?.close();
  }
}

function recordHubEvent(eventKey, env) {
  if (!eventKey) return true;
  return updateState(env, (state) => {
    const h = hubState(state);
    if (h.handledEvents.includes(eventKey)) return false;
    h.handledEvents.push(eventKey);
    if (h.handledEvents.length > HANDLED_HUB_KEEP) {
      h.handledEvents = h.handledEvents.slice(-HANDLED_HUB_KEEP);
    }
    return true;
  });
}

function escapeCardMarkdown(text) {
  return String(text ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function clipText(text, maxChars) {
  const s = String(text ?? '').trim();
  if (s.length <= maxChars) return s;
  return s.slice(0, Math.max(0, maxChars - 1)) + '…';
}

function buttonRow(buttons) {
  return {
    tag: 'column_set',
    flex_mode: 'none',
    horizontal_spacing: '8px',
    columns: buttons.map((btn) => ({
      tag: 'column',
      width: 'weighted',
      weight: 1,
      elements: [btn]
    }))
  };
}

function makeCallbackButton(label, type, value) {
  return {
    tag: 'button',
    text: { tag: 'plain_text', content: clipText(singleLine(label), 60) },
    type,
    width: 'fill',
    behaviors: [{ type: 'callback', value }]
  };
}

export function buildApprovalCard(items, options = {}) {
  const profile = options.profile || null;
  const subtitleBase = profile ? `Profile: ${singleLine(profile)}` : 'Room Lark Hub';

  if (options.migrated) {
    return {
      schema: '2.0',
      config: { update_multi: true, width_mode: 'default' },
      header: {
        title: { tag: 'plain_text', content: 'Room 待办审批（已迁移）' },
        subtitle: { tag: 'plain_text', content: `${subtitleBase} · 请查看下方最新待办卡片` },
        template: 'grey',
        icon: { tag: 'standard_icon', token: 'approval_colorful' }
      },
      body: {
        direction: 'vertical',
        padding: '12px 12px 16px 12px',
        elements: [
          {
            tag: 'column_set',
            background_style: 'grey-50',
            flex_mode: 'none',
            columns: [
              {
                tag: 'column',
                width: 'weighted',
                weight: 1,
                padding: '10px 12px 10px 12px',
                elements: [{ tag: 'markdown', content: '未处理待办已自动续期并迁移至下方最新卡片。' }]
              }
            ]
          }
        ]
      }
    };
  }

  if (!items.length) {
    const summary = options.lastSummary ? escapeCardMarkdown(singleLine(options.lastSummary)) : '所有待办审批与提问已全部处理完成。';
    return {
      schema: '2.0',
      config: { update_multi: true, width_mode: 'default' },
      header: {
        title: { tag: 'plain_text', content: 'Room 待办审批（已清空）' },
        subtitle: { tag: 'plain_text', content: `${subtitleBase} · 暂无待处理项` },
        template: 'green',
        icon: { tag: 'standard_icon', token: 'approval_colorful' },
        text_tag_list: [{ tag: 'text_tag', text: { tag: 'plain_text', content: '已清空' }, color: 'green' }]
      },
      body: {
        direction: 'vertical',
        padding: '12px 12px 16px 12px',
        elements: [
          {
            tag: 'column_set',
            background_style: 'green-50',
            flex_mode: 'none',
            columns: [
              {
                tag: 'column',
                width: 'weighted',
                weight: 1,
                padding: '10px 12px 10px 12px',
                elements: [{ tag: 'markdown', content: `**已全部处理**\n${summary}` }]
              }
            ]
          }
        ]
      }
    };
  }

  const shown = items.slice(0, MAX_CARD_ITEMS);
  const hiddenCount = items.length - shown.length;
  const elements = [];

  for (const item of shown) {
    const kindLabel = item.kind === 'question' ? '待你回答' : '权限审批';
    const meta = [item.host, item.project, kindLabel].filter(Boolean).map(singleLine).join(' · ');
    const detailText = clipText(item.detail, 320);
    const mdLines = [
      `**${singleLine(item.id)} · ${escapeCardMarkdown(singleLine(item.title))}**`,
      `<font color='grey'>${escapeCardMarkdown(meta)}</font>`
    ];
    if (item.context) {
      mdLines.push(`<font color='grey'>起因：${escapeCardMarkdown(clipText(singleLine(item.context), 120))}</font>`);
    }
    if (detailText) {
      mdLines.push(item.kind === 'approval' ? `\`${escapeCardMarkdown(singleLine(detailText))}\`` : escapeCardMarkdown(detailText));
    }

    const colElements = [{ tag: 'markdown', content: mdLines.join('\n') }];

    if (item.kind === 'approval') {
      colElements.push(
        buttonRow([
          makeCallbackButton('允许', 'primary_filled', { gateId: item.id, decision: 'allow' }),
          makeCallbackButton('拒绝', 'danger', { gateId: item.id, decision: 'deny' })
        ])
      );
      colElements.push({
        tag: 'markdown',
        content: `<font color='grey'>也可引用本卡片回复「${singleLine(item.id)} 拒绝，改成…」附替代指令</font>`
      });
    } else {
      const opts = Array.isArray(item.options) ? item.options.slice(0, 6) : [];
      for (let i = 0; i < opts.length; i += 2) {
        const pair = opts.slice(i, i + 2).map((opt, offset) =>
          makeCallbackButton(opt.label, i === 0 && offset === 0 ? 'primary_filled' : 'default', {
            gateId: item.id,
            decision: 'answer',
            answer: opt.label
          })
        );
        colElements.push(buttonRow(pair));
      }
      if (item.allowCustom || opts.length === 0) {
        colElements.push({
          tag: 'markdown',
          content: `<font color='grey'>也可引用本卡片回复「${singleLine(item.id)} 你的答复」</font>`
        });
      }
    }

    elements.push({
      tag: 'column_set',
      background_style: 'grey-50',
      flex_mode: 'none',
      columns: [
        {
          tag: 'column',
          width: 'weighted',
          weight: 1,
          padding: '10px 12px 10px 12px',
          vertical_spacing: '8px',
          elements: colElements
        }
      ]
    });
  }

  if (hiddenCount > 0) {
    elements.push({
      tag: 'markdown',
      content: `<font color='grey'>另有 ${hiddenCount} 项待办排在后面，处理完上方条目后自动展示。</font>`
    });
  }

  return {
    schema: '2.0',
    config: { update_multi: true, width_mode: 'default' },
    header: {
      title: { tag: 'plain_text', content: `Room 待办审批（${items.length} 项）` },
      subtitle: { tag: 'plain_text', content: `${subtitleBase} · 点击按钮即时生效` },
      template: 'blue',
      icon: { tag: 'standard_icon', token: 'approval_colorful' },
      text_tag_list: [{ tag: 'text_tag', text: { tag: 'plain_text', content: `待处理 ${items.length}` }, color: 'blue' }]
    },
    body: {
      direction: 'vertical',
      vertical_spacing: '10px',
      padding: '12px 12px 16px 12px',
      elements
    }
  };
}

function fingerprintItems(items) {
  const payload = items.map((i) => [i.id, i.kind, i.host, i.project, i.title, i.detail, i.context, i.options, i.status]);
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 16);
}

async function patchCardMessage(run, messageId, card) {
  return parseLarkJson(
    await run([
      'im',
      'messages',
      'patch',
      '--as',
      'bot',
      '--params',
      JSON.stringify({ message_id: messageId }),
      '--data',
      JSON.stringify({ content: JSON.stringify(card) }),
      '--format',
      'json'
    ])
  );
}

export async function syncApprovalCard(deps, options = {}) {
  const { env, run, now = () => Date.now(), log = () => {} } = deps;
  const h = hubState(readState(env));
  if (!h.enabled || !h.ownerOpenId) return { action: 'disabled' };

  const items = listInterventions({ all: false, db: deps.getHubDb?.() }, env);
  const profile = larkProfile(env);

  if (items.length === 0) {
    if (!h.cardMessageId) return { action: 'idle' };
    const cleared = buildApprovalCard([], { profile, lastSummary: options.lastSummary });
    const patchRes = await patchCardMessage(run, h.cardMessageId, cleared);
    if (!patchRes.ok) {
      log('hub: patch cleared card failed: ' + (patchRes.error?.message || patchRes.error?.type));
    }
    configureHub({ cardMessageId: null, cardCreatedAt: 0, cardFingerprint: '' }, env);
    return { action: 'cleared', ok: patchRes.ok };
  }

  const fp = fingerprintItems(items);
  const card = buildApprovalCard(items, { profile });
  const canPatch = Boolean(h.cardMessageId) && now() - (h.cardCreatedAt || 0) < CARD_ROLLOVER_MS;

  if (canPatch) {
    if (h.cardFingerprint === fp && !options.force) return { action: 'unchanged' };
    const patchRes = await patchCardMessage(run, h.cardMessageId, card);
    if (patchRes.ok) {
      configureHub({ cardFingerprint: fp }, env);
      return { action: 'patched', messageId: h.cardMessageId, count: items.length };
    }
    log('hub: patch active card failed, sending fresh card: ' + (patchRes.error?.message || patchRes.error?.type));
  } else if (h.cardMessageId) {
    // Roll over active card older than 13 days before Feishu's 14-day patch limit
    const migrated = buildApprovalCard([], { profile, migrated: true });
    await patchCardMessage(run, h.cardMessageId, migrated).catch(() => {});
  }

  const sendRes = parseLarkJson(
    await run([
      'im',
      '+messages-send',
      '--as',
      'bot',
      '--user-id',
      h.ownerOpenId,
      '--msg-type',
      'interactive',
      '--content',
      JSON.stringify(card),
      '--format',
      'json'
    ])
  );
  if (!sendRes.ok) {
    log('hub: send approval card failed: ' + (sendRes.error?.message || sendRes.error?.type));
    return { action: 'error', error: sendRes.error };
  }
  const msgId = String(sendRes.data.message_id ?? '');
  const chatId = typeof sendRes.data.chat_id === 'string' && sendRes.data.chat_id ? sendRes.data.chat_id : h.chatId;
  configureHub({ cardMessageId: msgId || null, cardCreatedAt: now(), cardFingerprint: fp, chatId }, env);
  log(`hub: sent approval card ${msgId} (${items.length} pending)`);
  return { action: 'sent', messageId: msgId, count: items.length };
}

function parseActionValue(raw) {
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}

function formatResumeNote(item) {
  const decisionLine =
    item.kind === 'question'
      ? `用户答复：${item.answer || item.decision || '已确认'}`
      : `审批结果：${item.decision === 'allow' ? '允许 (allow)' : '拒绝 (deny)'}${item.answer ? ' · ' + item.answer : ''}`;
  return [
    `[飞书待办审批回执] ${singleLine(item.id)} · ${singleLine(item.title)}`,
    decisionLine,
    '（原等待钩子进程已退出，由 Room 自动回传决策以便继续执行。）'
  ].join('\n');
}

export async function handleCardAction(event, deps) {
  const { env, log = () => {} } = deps;
  const h = hubState(readState(env));
  if (!h.enabled || !h.ownerOpenId) return { ignored: 'disabled' };
  if (event?.operator_id !== h.ownerOpenId) {
    log('hub: ignored card action from non-owner ' + String(event?.operator_id ?? '?'));
    return { ignored: 'unauthorized' };
  }
  const dedupKey = event?.event_id ? 'card:' + String(event.event_id) : null;
  if (dedupKey && !recordHubEvent(dedupKey, env)) return { ignored: 'duplicate' };

  const val = parseActionValue(event.action_value);
  if (val?.action === 'switch_target') {
    const rawTarget = typeof val.target === 'string' ? val.target.trim() : '';
    if (!rawTarget) return { ignored: 'no-target' };
    const sw = await switchHubTarget(rawTarget, h, deps);
    if (sw.ok && deps.run) {
      const cardMsgId = event?.message_id || event?.open_message_id || event?.context?.open_message_id || null;
      if (cardMsgId) {
        const discovered = await discoverHubPeers(env);
        if (discovered.ok) {
          const refreshed = buildHubWhoCard(discovered.peers, sw.hub, env);
          await patchCardMessage(deps.run, String(cardMsgId), refreshed).catch(() => {});
        }
      }
    }
    log(`hub: card switched target -> ${rawTarget} (${sw.ok ? sw.address : sw.handled})`);
    return sw.ok
      ? { handled: 'to', target: sw.target, address: sw.address }
      : { handled: sw.handled, target: sw.target };
  }

  const gateId = val?.gateId ? normalizeGateId(val.gateId) : null;
  if (!gateId) return { ignored: 'no-gate-id' };

  const decision = val.decision === 'allow' || val.decision === 'deny' ? val.decision : 'answer';
  const answer = val.answer !== undefined ? String(val.answer) : null;
  const resolved = resolveIntervention(gateId, { decision, answer, resolvedBy: event.operator_id }, env);
  if (!resolved.found) {
    log('hub: card action for unknown gate ' + gateId);
    return { ignored: 'not-found' };
  }

  if (resolved.changed) {
    log(`hub: resolved ${gateId} -> ${decision}${answer ? ' (' + singleLine(answer) + ')' : ''}`);
    if (!resolved.waiterAlive && resolved.item?.session && deps.deliver) {
      await deps.deliver(resolved.item.session, formatResumeNote(resolved.item)).catch(() => {});
    }
  }

  const label =
    resolved.item.kind === 'question'
      ? `${resolved.item.id} 已答复：${resolved.item.answer || resolved.item.decision}`
      : `${resolved.item.id} 已${resolved.item.decision === 'allow' ? '允许' : '拒绝'}`;
  await syncApprovalCard(deps, { lastSummary: label, force: true });
  return { handled: true, gateId, changed: resolved.changed, item: resolved.item };
}

export function parseCustomGateReply(text, replyTo, activeCardId, pendingItems) {
  const trimmed = String(text ?? '').trim();
  if (!trimmed) return null;

  // Explicit gate ID prefix: "G-3 选B"
  const explicit = /^([Gg]-\d+)[\s:：,，]+([\s\S]+)$/.exec(trimmed);
  if (explicit) {
    const id = normalizeGateId(explicit[1]);
    const hit = pendingItems.find((i) => i.id === id);
    if (hit) return { item: hit, text: explicit[2].trim() };
  }

  // Replying directly to the active approval card
  if (replyTo && activeCardId && replyTo === activeCardId && pendingItems.length > 0) {
    const indexed = /^#?(\d+)[\s:：,，.、]+([\s\S]+)$/.exec(trimmed);
    if (indexed) {
      const n = Number(indexed[1]);
      const bySeq = pendingItems.find((i) => i.seq === n) || pendingItems[n - 1];
      if (bySeq) return { item: bySeq, text: indexed[2].trim() };
    }
    if (pendingItems.length === 1) {
      return { item: pendingItems[0], text: trimmed };
    }
  }
  return null;
}

export function parseDemandRouting(text, defaultTarget) {
  const trimmed = String(text ?? '').trim();
  const routed = /^#([A-Za-z0-9][A-Za-z0-9._:@-]{0,120})\s+([\s\S]+)$/.exec(trimmed);
  if (routed) {
    return { target: routed[1], body: routed[2].trim(), explicitTarget: true };
  }
  return { target: defaultTarget, body: trimmed, explicitTarget: false };
}

function formatDemandNote(body, event, profile, targetAddress = null) {
  const pFlag = profile ? ' --profile ' + singleLine(profile) : '';
  const content = clipUtf8Bytes(neutralizeWakeBody(body), DEMAND_BYTES);
  const isCodex = typeof targetAddress === 'string' && targetAddress.startsWith('codex:');
  const replyLine = isCodex
    ? '完成后请优先用 room reply <消息ID> <最终答复> 回复本消息；若沙盒限制无法写入 ~/.room，请直接输出最终答复正文，Room 会自动捕获并转发回飞书（勿重复申请提权或让用户手动执行命令）。'
    : '完成后请直接用 room reply <消息ID> <最终答复> 回复本消息（Room 会自动转发回飞书，无需再手动执行 room lark send）。';
  const askLine = isCodex
    ? '中途如需用户做决定或提问，请直接调用 request_user_input（或 room gate request --kind question --title "…" --options "A,B" --wait）。'
    : '中途如需用户做决定或提问，请直接调用 ask_question（或 room gate request --kind question --title "…" --options "A,B" --wait）。';
  return [
    `[飞书 Bot 新需求] 本人通过个人指挥台发来指令（消息 ${singleLine(event.message_id)}）`,
    replyLine,
    `仅当需要额外主动发飞书时再运行：room lark${pFlag} send -- --as bot --user-id ${singleLine(event.sender_id)} --text '…'`,
    askLine,
    '',
    '以下为飞书发来的需求正文：',
    ...content.split('\n').map((line) => '> ' + line)
  ].join('\n');
}

function formatAgyDemandPrompt(body, event, { firstTurn = false, native = false } = {}) {
  const content = clipUtf8Bytes(neutralizeWakeBody(body), DEMAND_BYTES);
  const modeHint = native
    ? '当前为原生交互终端模式：请直接处理并输出最终答复，用户也可随时在终端查看或接管；Room 会自动把你的最终回复发送回飞书，请勿再手动调用 room lark send 以免重复发送。'
    : '当前为后台无界面执行模式：优先基于当前工作区内容作答，避免读取非必要的受保护配置目录；若需提权命令、读写受保护/项目外文件或向用户提问，请正常发起调用（已接入飞书审批卡等待确认），若被拒绝请直接依据已有信息完成答复，勿重复尝试。';
  if (firstTurn) {
    return [
      content,
      '',
      `[飞书 Bot 派单 · 消息 ${singleLine(event.message_id)}] 请直接处理并输出最终答复；Room 会自动把你的最终回复发送回飞书，请勿再手动调用 room lark send 以免重复发送。`,
      modeHint
    ].join('\n');
  }
  return [
    `[飞书 Bot 新需求] 本人通过飞书个人指挥台发来指令（消息 ${singleLine(event.message_id)}）。`,
    '请直接处理并输出最终答复；Room 会自动把你的最终回复发送回飞书，请勿再手动调用 room lark send 以免重复发送。',
    modeHint,
    '',
    '用户发来的内容：',
    content
  ].join('\n');
}

function formatCodexDemandPrompt(body, event, { firstTurn = false, native = false } = {}) {
  const content = clipUtf8Bytes(neutralizeWakeBody(body), DEMAND_BYTES);
  const modeHint = native
    ? '当前为原生交互终端模式：请直接处理并输出最终答复，用户也可随时在终端查看或接管；Room 会自动把你的最终回复发送回飞书，请勿再手动调用 room lark send 或 room reply 以免重复发送。'
    : '当前为后台无界面执行模式：优先基于当前工作区内容作答；若触发权限审批或提问（已接入飞书待办卡），请等待确认，若被拒绝请直接依据已有信息完成答复，勿重复尝试。';
  if (firstTurn) {
    return [
      content,
      '',
      `[飞书 Bot 派单 · 消息 ${singleLine(event.message_id)}] 请直接处理并输出最终答复；Room 会自动把你的最终回复发送回飞书，请勿再手动调用 room lark send 或 room reply 以免重复发送。`,
      modeHint
    ].join('\n');
  }
  return [
    `[飞书 Bot 新需求] 本人通过飞书个人指挥台发来指令（消息 ${singleLine(event.message_id)}）。`,
    '请直接处理并输出最终答复；Room 会自动把你的最终回复发送回飞书，请勿再手动调用 room lark send 或 room reply 以免重复发送。',
    modeHint,
    '',
    '用户发来的内容：',
    content
  ].join('\n');
}

function existingDir(dir) {
  if (typeof dir !== 'string' || !isAbsolute(dir)) return null;
  try {
    return statSync(dir).isDirectory() ? dir : null;
  } catch {
    return null;
  }
}

export function resolveHubTarget(target, env = process.env) {
  if (!target || typeof target !== 'string') return { address: null, cwd: null };
  let resolved = null;
  let cwd = null;
  try {
    const room = new Room(null, env?.ROOM_HOME);
    try {
      resolved = room.catalog.resolve(target);
      if (resolved) {
        const entry = room.catalog.list().find((p) => p.address === resolved);
        cwd = existingDir(entry?.cwd);
      }
    } finally {
      room.close();
    }
  } catch {}
  if (!resolved && /^(?:antigravity|codex):[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(target)) {
    resolved = target.toLowerCase();
  }
  if (resolved && !cwd) {
    const split = resolved.indexOf(':');
    const host = split > 0 ? resolved.slice(0, split) : '';
    const session = split > 0 ? resolved.slice(split + 1) : '';
    if ((host === 'antigravity' || host === 'codex') && session) {
      try {
        const meta = loadSessionMetaMap([{ address: resolved, host, session }], env).get(resolved);
        cwd = existingDir(meta?.cwd);
      } catch {}
    }
  }
  return { address: resolved, cwd };
}

function findAgyBinary(env = process.env) {
  return resolveHostBinary('agy', { override: env?.ROOM_AGY_BIN || undefined, env, returnRealpath: true });
}

function findCodexBinary(env = process.env) {
  const override = env?.ROOM_CODEX_BIN || undefined;
  return resolveHostBinary('codex', {
    override,
    extraPaths: override ? [] : [DESKTOP_CODEX_CLI],
    env,
    returnRealpath: true
  });
}

function formatDeniedActions(denied) {
  if (!Array.isArray(denied) || !denied.length) return '';
  const labels = [];
  for (const item of denied) {
    if (!item || typeof item !== 'object') continue;
    const action = typeof item.action === 'string' ? item.action.trim() : '';
    const display = typeof item.display_name === 'string' ? item.display_name.trim() : '';
    const label = display && action && display.toLowerCase() !== action.toLowerCase()
      ? `${display} (${action})`
      : display || action;
    if (label && !labels.includes(label)) labels.push(label);
  }
  return labels.join('、');
}

export function parseAgyPrintResponse(stdout, stderr = '') {
  const output = String(stdout ?? '').trim();
  const errOut = String(stderr ?? '').trim();
  let lastError = null;
  for (const candidate of [output, ...output.split('\n').reverse()]) {
    let result;
    try {
      result = JSON.parse(candidate);
    } catch {
      continue;
    }
    if (!result || typeof result.status !== 'string') continue;
    if (result.status === 'SUCCESS' && typeof result.response === 'string' && result.response.trim()) {
      return {
        text: result.response.trim(),
        conversationId: UUID_RE.test(result.conversation_id || '') ? result.conversation_id : null
      };
    }
    if (typeof result.error === 'string' && result.error.trim()) {
      lastError = result.error.trim();
    } else if (typeof result.message === 'string' && result.message.trim()) {
      lastError = result.message.trim();
    } else if (result.status === 'SUCCESS') {
      const denied = formatDeniedActions(result.denied_actions);
      if (denied) {
        lastError = `后台执行触发了工具权限拦截（${denied}），未产出回复。请运行 room gate install agy 接入飞书审批，或在桌面打开会话窗口处理。`;
      } else if (/auto-denied|permission/i.test(errOut)) {
        lastError = '后台执行触发了工具权限拦截，未产出回复。请运行 room gate install agy 接入飞书审批，或在桌面打开会话窗口处理。';
      } else {
        lastError = 'agy 本轮已结束但未输出最终回复（可能被权限拦截或中途取消）';
      }
    } else {
      lastError = `agy 返回状态 ${result.status}`;
    }
    break;
  }
  throw new Error(lastError || 'agy 未返回有效结果');
}

export function runAgyConversation({ bin, conversationId, prompt, cwd, env = process.env, timeoutS, signal, gateProtected, unrestricted = false }) {
  const effectiveTimeoutS =
    Number.isFinite(timeoutS) && timeoutS > 0
      ? Math.floor(timeoutS)
      : Number(env?.ROOM_LARK_AGY_TIMEOUT_S) > 0
        ? Math.floor(Number(env.ROOM_LARK_AGY_TIMEOUT_S))
        : DEFAULT_AGY_TIMEOUT_S;
  const childEnv = stripHostSessionEnv(env);
  delete childEnv.BUN_BE_BUN;
  delete childEnv.ROOM_STANDALONE;
  delete childEnv.ROOM_LARK_PROFILE;
  const workDir = existingDir(cwd) || homedir();
  const useGateBridge =
    typeof gateProtected === 'boolean' ? gateProtected : isAgyGateHookInstalled({ workspace: workDir }, env);
  const args = ['-p', prompt];
  if (conversationId) args.push('--conversation', conversationId);
  args.push('--output-format', 'json', '--print-timeout', `${effectiveTimeoutS}s`);
  if (unrestricted) {
    args.push('--dangerously-skip-permissions');
  } else if (useGateBridge) {
    // In headless `agy -p`, PreToolUse allow does not bypass built-in tool prompts;
    // only enable `--sandbox --dangerously-skip-permissions` when room-gate is the sole approval gate.
    args.push('--sandbox', '--dangerously-skip-permissions');
  }

  return new Promise((resolve) => {
    const child = spawn(bin, args, {
      cwd: workDir,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true
    });
    let failure = null;
    let bytes = 0;
    const chunks = [];
    let stderrText = '';

    const terminate = (reason) => {
      if (failure) return;
      failure = reason;
      if (!child.pid) return;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch (error) {
        if (error?.code !== 'ESRCH') {
          try {
            child.kill('SIGKILL');
          } catch {}
        }
      }
    };

    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(value);
    };

    const onAbort = () => terminate('守护进程已停止，本次执行已中断');
    const timer = setTimeout(() => terminate(`执行超过 ${effectiveTimeoutS} 秒超时`), effectiveTimeoutS * 1000);

    child.stdout.on('data', (chunk) => {
      bytes += chunk.byteLength;
      if (bytes > MAX_AGY_STDOUT_BYTES) terminate('agy 输出超过 4MB 上限');
      else chunks.push(chunk);
    });
    child.stderr.on('data', (chunk) => {
      if (stderrText.length < 2048) stderrText += chunk.toString('utf8');
    });
    child.once('error', (error) => {
      const msg = `无法启动 agy：${singleLine(error?.message || String(error))}`;
      failure = msg;
      finish({ ok: false, error: msg });
    });
    child.once('close', (code) => {
      const out = Buffer.concat(chunks).toString('utf8');
      if (failure) return finish({ ok: false, error: failure });
      let parsedError = null;
      try {
        const parsed = parseAgyPrintResponse(out, stderrText);
        if (code === 0) return finish({ ok: true, response: parsed.text, conversationId: parsed.conversationId || conversationId });
      } catch (error) {
        parsedError = error?.message || null;
        if (code === 0) return finish({ ok: false, error: parsedError });
      }
      const errDetail = singleLine(stderrText.trim()).slice(0, 240);
      const specificParsedError = parsedError && !/未返回有效结果|未输出最终回复/.test(parsedError) ? parsedError : null;
      finish({ ok: false, error: specificParsedError || errDetail || `agy 异常退出（退出码 ${String(code)}）` });
    });

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) onAbort();
    }
  });
}

function joinCodexContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => (typeof block === 'string' ? block : String(block?.text ?? block?.output_text ?? '')))
    .filter(Boolean)
    .join('\n');
}

export function parseCodexExecResponse(stdout, stderr = '', outputFileText = '') {
  const fileText = String(outputFileText ?? '').trim();
  const output = String(stdout ?? '').trim();
  const errOut = String(stderr ?? '').trim();
  let threadId = null;
  let lastMessage = null;
  let lastError = null;

  for (const line of output.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    let event;
    try {
      event = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!event || typeof event !== 'object') continue;
    if (event.type === 'thread.started' && UUID_RE.test(event.thread_id || '')) {
      threadId = String(event.thread_id).toLowerCase();
    } else if (event.type === 'item.completed' && event.item?.type === 'agent_message') {
      const text = typeof event.item.text === 'string' ? event.item.text.trim() : joinCodexContent(event.item.content).trim();
      if (text) lastMessage = text;
    } else if (event.type === 'event_msg' && event.payload?.type === 'agent_message') {
      const text = typeof event.payload.message === 'string' ? event.payload.message.trim() : '';
      if (text) lastMessage = text;
    } else if (event.type === 'event_msg' && event.payload?.type === 'task_complete') {
      const text = typeof event.payload.last_agent_message === 'string' ? event.payload.last_agent_message.trim() : '';
      if (text) lastMessage = text;
    } else if (event.type === 'error' && typeof event.message === 'string' && event.message.trim()) {
      lastError = event.message.trim();
    } else if (event.type === 'turn.failed') {
      const msg = typeof event.error?.message === 'string' ? event.error.message.trim() : typeof event.message === 'string' ? event.message.trim() : '';
      if (msg) lastError = msg;
    }
  }

  const finalText = fileText || lastMessage;
  if (finalText) {
    return { text: finalText, threadId };
  }
  if (lastError) throw new Error(lastError);
  if (/permission|sandbox|approval/i.test(errOut)) {
    throw new Error('Codex 后台执行触发权限或沙盒拦截，未产出回复。请运行 room gate install codex 接入飞书审批，或在桌面打开会话处理。');
  }
  throw new Error('codex 本轮已结束但未输出最终回复（可能被权限拦截或中途取消）');
}

export function runCodexConversation({ bin, threadId, prompt, cwd, env = process.env, timeoutS, signal, unrestricted = false }) {
  const effectiveTimeoutS =
    Number.isFinite(timeoutS) && timeoutS > 0
      ? Math.floor(timeoutS)
      : Number(env?.ROOM_LARK_CODEX_TIMEOUT_S) > 0
        ? Math.floor(Number(env.ROOM_LARK_CODEX_TIMEOUT_S))
        : DEFAULT_CODEX_TIMEOUT_S;
  const childEnv = stripHostSessionEnv(env);
  delete childEnv.BUN_BE_BUN;
  delete childEnv.ROOM_STANDALONE;
  delete childEnv.ROOM_LARK_PROFILE;
  const workDir = existingDir(cwd) || homedir();
  const outputPath = join(tmpdir(), `room-codex-last-${randomUUID()}.txt`);
  const bypassArgs = unrestricted ? ['--dangerously-bypass-approvals-and-sandbox'] : [];
  const args = threadId
    ? ['exec', 'resume', ...bypassArgs, '--json', '--skip-git-repo-check', '-o', outputPath, threadId, prompt]
    : ['exec', ...bypassArgs, '--json', '--skip-git-repo-check', '-o', outputPath, prompt];

  return new Promise((resolve) => {
    const child = spawn(bin, args, {
      cwd: workDir,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true
    });
    let failure = null;
    let bytes = 0;
    const chunks = [];
    let stderrText = '';

    const terminate = (reason) => {
      if (failure) return;
      failure = reason;
      if (!child.pid) return;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch (error) {
        if (error?.code !== 'ESRCH') {
          try {
            child.kill('SIGKILL');
          } catch {}
        }
      }
    };

    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      try {
        rmSync(outputPath, { force: true });
      } catch {}
      resolve(value);
    };

    const onAbort = () => terminate('守护进程已停止，本次执行已中断');
    const timer = setTimeout(() => terminate(`执行超过 ${effectiveTimeoutS} 秒超时`), effectiveTimeoutS * 1000);

    child.stdout.on('data', (chunk) => {
      bytes += chunk.byteLength;
      if (bytes > MAX_AGY_STDOUT_BYTES) terminate('codex 输出超过 4MB 上限');
      else chunks.push(chunk);
    });
    child.stderr.on('data', (chunk) => {
      if (stderrText.length < 2048) stderrText += chunk.toString('utf8');
    });
    child.once('error', (error) => {
      const msg = `无法启动 codex：${singleLine(error?.message || String(error))}`;
      failure = msg;
      finish({ ok: false, error: msg });
    });
    child.once('close', (code) => {
      const out = Buffer.concat(chunks).toString('utf8');
      let fileText = '';
      try {
        fileText = readFileSync(outputPath, 'utf8');
      } catch {}
      if (failure) return finish({ ok: false, error: failure });
      let parsedError = null;
      try {
        const parsed = parseCodexExecResponse(out, stderrText, fileText);
        if (code === 0) return finish({ ok: true, response: parsed.text, threadId: parsed.threadId || threadId });
      } catch (error) {
        parsedError = error?.message || null;
        if (code === 0) return finish({ ok: false, error: parsedError });
      }
      const errDetail = singleLine(stderrText.trim()).slice(0, 240);
      const specificParsedError = parsedError && !/未返回有效结果|未输出最终回复/.test(parsedError) ? parsedError : null;
      finish({ ok: false, error: specificParsedError || errDetail || `codex 异常退出（退出码 ${String(code)}）` });
    });

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) onAbort();
    }
  });
}

export function splitBotText(text, maxChars = MAX_BOT_TEXT_CHARS) {
  const normalized = String(text ?? '').trim();
  if (!normalized) return [];
  if (normalized.length <= maxChars) return [normalized];
  const parts = [];
  let rest = normalized;
  while (rest.length > maxChars) {
    let cut = rest.lastIndexOf('\n', maxChars);
    if (cut < Math.floor(maxChars * 0.4)) cut = maxChars;
    // Avoid splitting a UTF-16 surrogate pair across chunks.
    if (cut > 0 && cut < rest.length) {
      const hi = rest.charCodeAt(cut - 1);
      if (hi >= 0xd800 && hi <= 0xdbff) cut--;
    }
    const piece = rest.slice(0, cut).trimEnd();
    if (piece) parts.push(piece);
    rest = rest.slice(cut).trimStart();
  }
  if (rest) parts.push(rest);
  return parts;
}

async function sendBotText(run, userId, text) {
  const textArgs = text.startsWith('@') || text === '-' ? ['--content', JSON.stringify({ text })] : ['--text', text];
  return parseLarkJson(await run(['im', '+messages-send', '--as', 'bot', '--user-id', userId, ...textArgs, '--format', 'json']));
}

async function sendBotCard(run, userId, card) {
  return parseLarkJson(
    await run([
      'im',
      '+messages-send',
      '--as',
      'bot',
      '--user-id',
      userId,
      '--msg-type',
      'interactive',
      '--content',
      JSON.stringify(card),
      '--format',
      'json'
    ])
  );
}

async function sendBotLongText(run, userId, text) {
  const chunks = splitBotText(text);
  let last = { ok: true, data: {} };
  for (const chunk of chunks) {
    last = await sendBotText(run, userId, chunk);
    if (!last.ok) break;
  }
  return last;
}

const MAX_REPLY_CARD_BYTES = 26_000;
const COLLAPSE_CODE_LINES = 14;
const COLLAPSE_CODE_CHARS = 500;
const MD_HEADING_LINE_RE = /^#{1,6}\s+(.+)$/;
const ZH_SECTION_LINE_RE = /^【([^】\r\n]{1,64})】\s*(.*)$/;
const LIST_ITEM_LINE_RE = /^\s*(?:[-*•]|\d+[.)、])\s+\S/;
const FENCE_OPEN_RE = /^```([A-Za-z0-9_+-]*)\s*$/;
const MD_TABLE_SEP_RE = /^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/;

function stripHeaderDecor(raw) {
  return singleLine(
    String(raw ?? '')
      .replace(/^#{1,6}\s+/, '')
      .replace(/^【([^】]+)】$/, '$1')
      .replace(/^\*\*(.+)\*\*$/, '$1')
      .replace(/[：:]+$/, '')
  );
}

function detectReplyTone(headerText, firstParagraph) {
  const probe = `${headerText} ${firstParagraph}`.slice(0, 140);
  if (/(?:失败|报错|异常|出错|无法|阻塞|拒绝|未通过|错误)/.test(probe)) {
    return { template: 'red', accent: 'red', softBg: 'red-50' };
  }
  if (/(?:警告|注意|提醒|风险|待确认|需确认|暂未)/.test(probe)) {
    return { template: 'orange', accent: 'orange', softBg: 'orange-50' };
  }
  if (/(?:已完成|已修复|已改好|已发布|已推送|已更新|已切换|已升级|全部通过|成功)/.test(probe)) {
    return { template: 'turquoise', accent: 'turquoise', softBg: 'turquoise-50' };
  }
  return { template: 'wathet', accent: 'blue', softBg: 'blue-50' };
}

function lookupSessionTitle(address, env) {
  if (typeof address !== 'string' || !address.includes(':')) return null;
  const norm = address.trim().toLowerCase();
  const split = norm.indexOf(':');
  const host = split > 0 ? norm.slice(0, split) : '';
  const session = split > 0 ? norm.slice(split + 1) : '';
  if ((host !== 'antigravity' && host !== 'codex') || !session) return null;
  try {
    const info = loadSessionMetaMap([{ address: norm, host, session }], env).get(norm);
    return typeof info?.title === 'string' && info.title.trim() ? singleLine(info.title) : null;
  } catch {
    return null;
  }
}

function resolveReplySourceMeta(meta = {}) {
  const rawAddr = String(meta.address || meta.sender || meta.target || '').trim();
  const lower = rawAddr.toLowerCase();
  let tagText = 'Agent';
  let tagColor = 'blue';
  if (lower.startsWith('antigravity') || lower.startsWith('agy')) {
    tagText = 'Antigravity';
    tagColor = 'blue';
  } else if (lower.startsWith('codex')) {
    tagText = 'Codex';
    tagColor = 'purple';
  } else if (lower.includes(':')) {
    tagText = clipText(singleLine(rawAddr.split(':', 1)[0]), 16) || 'Agent';
    tagColor = 'indigo';
  }
  const explicitTitle = typeof meta.sessionTitle === 'string' && meta.sessionTitle.trim() ? singleLine(meta.sessionTitle) : null;
  const lookedUpTitle = explicitTitle || lookupSessionTitle(meta.address || meta.sender, meta.env);
  const fallbackLabel = singleLine(meta.target || meta.sender || '');
  const subtitle = lookedUpTitle ? clipText(lookedUpTitle, 44) : fallbackLabel ? clipText(fallbackLabel, 40) : '';
  return { tagText, tagColor, subtitle };
}

export function shouldRenderReplyAsCard(text) {
  const s = String(text ?? '').trim();
  if (!s) return false;
  if (Buffer.byteLength(s, 'utf8') > MAX_REPLY_CARD_BYTES) return false;
  const lines = s.split('\n');
  if (lines.some((l) => FENCE_OPEN_RE.test(l.trim()))) return true;
  if (lines.some((l) => MD_HEADING_LINE_RE.test(l.trim()) || ZH_SECTION_LINE_RE.test(l.trim()))) return true;
  if (lines.some((l) => MD_TABLE_SEP_RE.test(l))) return true;
  const listCount = lines.filter((l) => LIST_ITEM_LINE_RE.test(l)).length;
  if (listCount >= 2) return true;
  const hasRichInline = /\*\*[^*\n]+\*\*/.test(s) || /`[^`\n]+`/.test(s);
  if (hasRichInline && (s.length >= 120 || lines.length >= 3)) return true;
  if (s.length >= 220 || lines.length >= 6) return true;
  return false;
}

function normalizeLarkMarkdownBody(body, accent = 'blue') {
  const lines = String(body ?? '').split('\n');
  const out = [];
  let inFence = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('```')) {
      inFence = !inFence;
      out.push(line);
      continue;
    }
    if (inFence) {
      out.push(line);
      continue;
    }
    const hMatch = MD_HEADING_LINE_RE.exec(trimmed);
    if (hMatch) {
      out.push(`**<font color='${accent}'>${escapeCardMarkdown(stripHeaderDecor(hMatch[1]))}</font>**`);
      continue;
    }
    const zMatch = ZH_SECTION_LINE_RE.exec(trimmed);
    if (zMatch) {
      const rest = zMatch[2] ? `\n${zMatch[2]}` : '';
      out.push(`**<font color='${accent}'>${escapeCardMarkdown(singleLine(zMatch[1]))}</font>**${rest}`);
      continue;
    }
    if (/^\s*•\s+/.test(line)) {
      out.push(line.replace(/^(\s*)•\s+/, '$1- '));
      continue;
    }
    out.push(line);
  }
  return out.join('\n').trim();
}

function splitLongCodeBlocks(text) {
  const lines = String(text ?? '').split('\n');
  const chunks = [];
  let mdBuf = [];
  let inFence = false;
  let fenceLang = '';
  let fenceBuf = [];

  const flushMd = () => {
    const content = mdBuf.join('\n').trim();
    if (content) chunks.push({ kind: 'md', content });
    mdBuf = [];
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (!inFence) {
      const open = FENCE_OPEN_RE.exec(trimmed);
      if (open) {
        inFence = true;
        fenceLang = open[1] || '';
        fenceBuf = [];
        continue;
      }
      mdBuf.push(line);
    } else if (trimmed === '```') {
      const code = fenceBuf.join('\n');
      const shouldCollapse = fenceBuf.length >= COLLAPSE_CODE_LINES || code.length >= COLLAPSE_CODE_CHARS;
      if (shouldCollapse) {
        flushMd();
        chunks.push({ kind: 'code', lang: fenceLang, lines: fenceBuf.length, content: code });
      } else {
        mdBuf.push('```' + fenceLang, code, '```');
      }
      inFence = false;
      fenceLang = '';
      fenceBuf = [];
    } else {
      fenceBuf.push(line);
    }
  }
  if (inFence) {
    mdBuf.push('```' + fenceLang, ...fenceBuf, '```');
  }
  flushMd();
  return chunks;
}

function splitReplySections(body) {
  const lines = String(body ?? '').split('\n');
  const sections = [];
  let current = { heading: null, lines: [] };
  let inFence = false;

  const pushCurrent = () => {
    const content = current.lines.join('\n').trim();
    if (current.heading || content) {
      sections.push({ heading: current.heading, content });
    }
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('```')) {
      inFence = !inFence;
      current.lines.push(line);
      continue;
    }
    if (!inFence) {
      const hMatch = /^#{1,3}\s+(.+)$/.exec(trimmed);
      const zMatch = ZH_SECTION_LINE_RE.exec(trimmed);
      if (hMatch || zMatch) {
        pushCurrent();
        current = {
          heading: hMatch ? stripHeaderDecor(hMatch[1]) : singleLine(zMatch[1]),
          lines: zMatch && zMatch[2] ? [zMatch[2]] : []
        };
        continue;
      }
    }
    current.lines.push(line);
  }
  pushCurrent();

  // Cap visual blocks to <= 5 sections by folding trailing sections into the last one
  if (sections.length > 5) {
    const kept = sections.slice(0, 4);
    const tail = sections
      .slice(4)
      .map((s) => (s.heading ? `**${s.heading}**\n${s.content}` : s.content))
      .filter(Boolean)
      .join('\n\n');
    kept.push({ heading: null, content: tail });
    return kept;
  }
  return sections;
}

function renderChunkElements(text, accent, isLastContainer) {
  const parts = splitLongCodeBlocks(text);
  const elements = [];
  parts.forEach((part, idx) => {
    const isLast = isLastContainer && idx === parts.length - 1;
    const margin = isLast ? '0px' : '0px 0px 8px 0px';
    if (part.kind === 'code') {
      const langTag = part.lang ? `${part.lang} · ` : '';
      elements.push({
        tag: 'collapsible_panel',
        expanded: false,
        margin,
        padding: '8px 10px',
        border: { color: 'grey', corner_radius: '8px' },
        header: {
          title: { tag: 'plain_text', content: `展开代码（${langTag}${part.lines} 行）` }
        },
        elements: [
          {
            tag: 'markdown',
            content: '```' + (part.lang || '') + '\n' + part.content + '\n```',
            text_size: 'notation',
            margin: '0px'
          }
        ]
      });
    } else {
      const normalized = normalizeLarkMarkdownBody(part.content, accent);
      if (normalized) {
        elements.push({
          tag: 'markdown',
          content: normalized,
          text_size: 'normal',
          margin
        });
      }
    }
  });
  return elements;
}

function formatReplySectionHeading(rawHeading, accent = 'blue') {
  let text = singleLine(rawHeading || '');
  let num = null;
  const numMatch = /^(\d{1,2})[.、)）]\s*(.+)$/.exec(text);
  if (numMatch) {
    num = Number(numMatch[1]);
    text = numMatch[2].trim();
  }
  let mainTitle = text;
  let subNote = '';
  const parenMatch = /^([^（(]+?)\s*[（(]([^）)]+)[）)]$/.exec(text);
  if (parenMatch) {
    mainTitle = parenMatch[1].trim();
    subNote = parenMatch[2].trim().replace(/^`([^`]+)`$/, '$1');
  }
  const prefix =
    num !== null && num >= 0 && num <= 99
      ? `<number_tag>${num}</number_tag> `
      : `<font color='${accent}'>▎</font> `;
  const titleMd = `**${escapeInlineMd(mainTitle)}**`;
  const noteMd = subNote ? `  <font color='grey'>${escapeInlineMd(subNote)}</font>` : '';
  return `${prefix}${titleMd}${noteMd}`;
}

function isCalloutTailHeading(heading) {
  return /(?:兜底|降级|总结|结论|验证|交付|注意|提示|提醒|风险|下一步|可选)/.test(String(heading || ''));
}

export function buildAgentReplyCard(text, meta = {}) {
  const raw = String(text ?? '').trim();
  const lines = raw.split('\n');
  const firstLine = (lines[0] || '').trim();
  const source = resolveReplySourceMeta(meta);

  let headerTitle = `${source.tagText} 回复`;
  let bodyText = raw;

  const h1 = MD_HEADING_LINE_RE.exec(firstLine);
  const z1 = ZH_SECTION_LINE_RE.exec(firstLine);
  const boldLine = /^\*\*([^*\n]{2,36})\*\*[：:]?$/.exec(firstLine);
  if (lines.length > 1 && (h1 || (z1 && !z1[2]) || boldLine)) {
    headerTitle = clipText(stripHeaderDecor(h1 ? h1[1] : z1 ? z1[1] : boldLine[1]), 34);
    bodyText = lines.slice(1).join('\n').trim();
  } else {
    const cleanFirst = stripHeaderDecor(firstLine).replace(/[`*_~]/g, '');
    if (cleanFirst && cleanFirst.length <= 30 && lines.length > 1 && !LIST_ITEM_LINE_RE.test(firstLine) && !FENCE_OPEN_RE.test(firstLine)) {
      headerTitle = clipText(cleanFirst, 30);
      bodyText = lines.slice(1).join('\n').trim();
    } else if (cleanFirst) {
      const sentence = cleanFirst.split(/[。！？!?\n]/, 1)[0].trim();
      if (sentence && sentence.length <= 28) headerTitle = sentence;
    }
  }

  const tone = detectReplyTone(headerTitle, raw);
  const hasTable = raw.split('\n').some((l) => MD_TABLE_SEP_RE.test(l));
  const sections = splitReplySections(bodyText);
  const multiSection = sections.length >= 2 && sections.some((s) => Boolean(s.heading));

  const elements = [];
  if (multiSection) {
    sections.forEach((sec, idx) => {
      const isLast = idx === sections.length - 1;
      const sectionGap = isLast ? '0px' : '0px 0px 14px 0px';

      // Lead-in summary without heading -> subtle tinted callout box as visual anchor
      if (idx === 0 && !sec.heading && sec.content) {
        elements.push({
          tag: 'column_set',
          flex_mode: 'none',
          margin: sectionGap,
          columns: [
            {
              tag: 'column',
              width: 'weighted',
              weight: 1,
              background_style: tone.softBg,
              padding: '10px 12px',
              vertical_spacing: '4px',
              elements: renderChunkElements(sec.content, tone.accent, true)
            }
          ]
        });
        return;
      }

      // Closing summary/fallback/verification section -> single light grey anchor block
      if (isLast && sec.heading && isCalloutTailHeading(sec.heading)) {
        const colElements = [
          {
            tag: 'markdown',
            content: formatReplySectionHeading(sec.heading, tone.accent),
            text_size: 'normal',
            margin: '0px'
          }
        ];
        if (sec.content) {
          colElements.push(...renderChunkElements(sec.content, tone.accent, true));
        }
        elements.push({
          tag: 'column_set',
          flex_mode: 'none',
          margin: '0px',
          columns: [
            {
              tag: 'column',
              width: 'weighted',
              weight: 1,
              background_style: 'grey-50',
              padding: '10px 12px',
              vertical_spacing: '4px',
              elements: colElements
            }
          ]
        });
        return;
      }

      // Standard reading sections -> transparent padded container so numbers/text align pixel-for-pixel with callout boxes
      const plainElements = [];
      if (sec.heading) {
        plainElements.push({
          tag: 'markdown',
          content: formatReplySectionHeading(sec.heading, tone.accent),
          text_size: 'normal',
          margin: '0px'
        });
      }
      if (sec.content) {
        plainElements.push(...renderChunkElements(sec.content, tone.accent, true));
      }
      if (plainElements.length) {
        elements.push({
          tag: 'column_set',
          flex_mode: 'none',
          margin: sectionGap,
          columns: [
            {
              tag: 'column',
              width: 'weighted',
              weight: 1,
              padding: '0px 12px',
              vertical_spacing: '4px',
              elements: plainElements
            }
          ]
        });
      }
    });
  } else {
    elements.push(...renderChunkElements(bodyText || raw, tone.accent, true));
  }

  if (!elements.length) {
    elements.push({
      tag: 'markdown',
      content: normalizeLarkMarkdownBody(raw, tone.accent) || raw,
      text_size: 'normal',
      margin: '0px'
    });
  }

  const header = {
    title: { tag: 'plain_text', content: clipText(headerTitle, 40) },
    template: tone.template,
    icon: { tag: 'standard_icon', token: 'ai-common_colorful' },
    text_tag_list: [{ tag: 'text_tag', text: { tag: 'plain_text', content: source.tagText }, color: source.tagColor }]
  };
  if (source.subtitle) {
    header.subtitle = { tag: 'plain_text', content: source.subtitle };
  }

  return {
    schema: '2.0',
    config: {
      update_multi: true,
      width_mode: hasTable ? 'fill' : 'default',
      summary: { content: clipText(singleLine(headerTitle), 48) }
    },
    header,
    body: {
      direction: 'vertical',
      padding: '12px 12px 16px 12px',
      elements
    }
  };
}

async function sendSmartBotReply(run, userId, text, meta = {}, log = () => {}) {
  const body = String(text ?? '').trim();
  if (!body) return { ok: true, data: {}, mode: 'empty' };
  if (shouldRenderReplyAsCard(body)) {
    try {
      const card = buildAgentReplyCard(body, meta);
      if (Buffer.byteLength(JSON.stringify(card), 'utf8') <= MAX_REPLY_CARD_BYTES) {
        const cardRes = await sendBotCard(run, userId, card);
        if (cardRes.ok) return { ...cardRes, mode: 'card' };
        log('hub: reply card failed, falling back to text: ' + (cardRes.error?.message || cardRes.error?.type || 'unknown'));
      }
    } catch (error) {
      log('hub: reply card error, falling back to text: ' + singleLine(error?.message || String(error)));
    }
  }
  const textRes = await sendBotLongText(run, userId, body);
  return { ...textRes, mode: 'text' };
}

function normalizeDeliverResult(raw) {
  if (typeof raw === 'number' || typeof raw === 'string') return { code: raw, wake: null, id: null };
  if (raw && typeof raw === 'object') {
    return {
      code: raw.code ?? 1,
      wake: typeof raw.wake === 'string' ? raw.wake : null,
      id: typeof raw.id === 'string' && raw.id ? raw.id : null
    };
  }
  return { code: 1, wake: null, id: null };
}

function demandWakeSuffix(code, wake) {
  if (wake === 'deferred') return '（目标正忙，空闲后自动处理并回复）';
  if (wake === 'parked' || wake === 'stored') return '（仅存入收件箱，目标会话无法自动唤醒）';
  if (code === 2) return '（已存入收件箱，待目标会话读取）';
  return '（已通知目标会话）';
}

function demandAckText(target, code, wake) {
  if (wake === 'accepted' || wake === 'queued' || wake === 'submitted') return '[啊？][啊？][啊？]在看了，别叫';
  return `已派发给 ${singleLine(target)}${demandWakeSuffix(code, wake)}`;
}

function hasDatabaseReply(demandId, env, db = null) {
  if (db) {
    try {
      return Boolean(db.prepare('SELECT 1 FROM messages WHERE reply_to = ? LIMIT 1').get(demandId));
    } catch {
      return false;
    }
  }
  let room;
  try {
    room = new Room(null, env?.ROOM_HOME);
    return Boolean(room.catalog.db.prepare('SELECT 1 FROM messages WHERE reply_to = ? LIMIT 1').get(demandId));
  } catch {
    return false;
  } finally {
    room?.close();
  }
}

export async function syncHubReplies(deps) {
  const { env, run, now = () => Date.now(), log = () => {} } = deps;
  const h = hubState(readState(env));
  if (!h.enabled || !h.ownerOpenId || h.pendingDemands.length === 0) return { forwarded: 0 };

  const cutoff = now() - PENDING_DEMAND_TTL_MS;
  const active = h.pendingDemands.filter((d) => d && d.id && (d.at || 0) >= cutoff);
  if (active.length !== h.pendingDemands.length) {
    configureHub({ pendingDemands: active }, env);
  }
  if (active.length === 0) return { forwarded: 0 };

  const byId = new Map(active.map((d) => [d.id, d]));
  const claimed = [];
  const sharedDb = deps.getHubDb?.() || null;
  let room = null;
  try {
    const db = sharedDb || (room = new Room(`bridge:${LARK_SENDER}`, env?.ROOM_HOME)).catalog.db;
    const rows = db
      .prepare("SELECT id, sender, reply_to, body FROM messages WHERE recipient = ? AND reply_to IS NOT NULL AND delivery = 'stored' ORDER BY rowid ASC")
      .all(`bridge:${LARK_SENDER}`);
    const claimStmt = db.prepare("UPDATE messages SET delivery = 'unknown', detail = 'Forwarding to Lark Bot hub.' WHERE id = ? AND delivery = 'stored'");
    for (const row of rows) {
      if (!byId.has(row.reply_to)) continue;
      if (claimStmt.run(row.id).changes === 1) {
        claimed.push(row);
      }
    }
  } catch (error) {
    log('hub: syncHubReplies read failed: ' + singleLine(error?.message || String(error)));
    return { forwarded: 0 };
  } finally {
    room?.close();
  }

  let forwarded = 0;
  const completedDemands = new Set();
  const submittedIds = [];
  for (const reply of claimed) {
    const body = String(reply.body ?? '').trim();
    if (!body) {
      submittedIds.push(reply.id);
      completedDemands.add(reply.reply_to);
      recordHubEvent('demand-reply:' + reply.reply_to, env);
      continue;
    }
    const dedupOk = recordHubEvent('demand-reply:' + reply.reply_to, env);
    if (!dedupOk) {
      submittedIds.push(reply.id);
      completedDemands.add(reply.reply_to);
      continue;
    }
    const demand = byId.get(reply.reply_to);
    const sent = await sendSmartBotReply(
      run,
      h.ownerOpenId,
      body,
      { sender: reply.sender, target: demand?.target, address: demand?.address || reply.sender, env },
      log
    ).catch((error) => ({
      ok: false,
      error: { message: error?.message || String(error) }
    }));
    if (sent.ok) {
      forwarded++;
      submittedIds.push(reply.id);
      completedDemands.add(reply.reply_to);
      log(`hub: forwarded Room reply ${reply.id} (for ${reply.reply_to}) to Lark`);
    } else {
      log(`hub: failed forwarding Room reply ${reply.id}: ${sent.error?.message || sent.error?.type || 'unknown'}`);
    }
  }
  if (submittedIds.length) {
    let doneRoom = null;
    try {
      const doneDb = sharedDb || (doneRoom = new Room(`bridge:${LARK_SENDER}`, env?.ROOM_HOME)).catalog.db;
      const stmt = doneDb.prepare(
        "UPDATE messages SET delivery = 'submitted', detail = 'Forwarded to Lark Bot hub.' WHERE id = ? AND delivery = 'unknown'"
      );
      for (const id of submittedIds) stmt.run(id);
    } catch {
    } finally {
      doneRoom?.close();
    }
  }

  // Fallbacks for live sessions where the model could not execute `room reply`
  // (e.g., Codex workspace-write sandbox, or quota/API errors aborting the turn before any reply).
  const graceMs = Number.isFinite(deps.rolloutGraceMs) && deps.rolloutGraceMs >= 0 ? deps.rolloutGraceMs : ROLLOUT_REPLY_GRACE_MS;
  const agyErrorGraceMs = Number.isFinite(deps.agyErrorGraceMs) && deps.agyErrorGraceMs >= 0 ? deps.agyErrorGraceMs : 5000;
  const roomHome = env?.ROOM_HOME || join(env?.HOME || homedir(), '.room');
  const latestHandled = new Set(hubState(readState(env)).handledEvents);
  const rolloutCache = deps.rolloutCache || null;
  for (const demand of active) {
    if (completedDemands.has(demand.id)) continue;
    const dedupKey = 'demand-reply:' + demand.id;
    if (latestHandled.has(dedupKey)) {
      completedDemands.add(demand.id);
      continue;
    }

    // Check native spawned terminal state first: bind newly created session ID & harvest reply/error.
    let spawnState = null;
    if (typeof demand.spawnId === 'string' && demand.spawnId) {
      spawnState = loadSpawnState(demand.spawnId, roomHome);
      if (spawnState?.address && demand.address !== spawnState.address) {
        const boundAddress = spawnState.address;
        const boundTarget = registerFreshHubPeer(boundAddress, demand.cwd || spawnState.dir, env, spawnState.status === 'idle' ? 'idle' : 'busy');
        if (demand.unrestricted) recordUnrestrictedSession(boundAddress, env);
        demand.address = boundAddress;
        demand.target = boundTarget;
        updateState(env, (state) => {
          const cur = hubState(state);
          const item = cur.pendingDemands.find((d) => d.id === demand.id);
          if (item) {
            item.address = boundAddress;
            item.target = boundTarget;
          }
          if (
            cur.pendingNewSession &&
            (!demand.pendingQueueKey || cur.pendingNewSession.queueKey === demand.pendingQueueKey)
          ) {
            cur.target = boundTarget;
            if (demand.cwd || spawnState.dir) cur.defaultCwd = demand.cwd || spawnState.dir;
            cur.pendingNewSession = null;
          }
        });
        log(`hub: native spawn ${demand.spawnId} bound ${boundAddress} -> ${boundTarget}`);
      }
      if (spawnState?.lastReply && !hasDatabaseReply(demand.id, env, sharedDb)) {
        if (!recordHubEvent(dedupKey, env)) {
          completedDemands.add(demand.id);
          continue;
        }
        const sent = await sendSmartBotReply(
          run,
          h.ownerOpenId,
          spawnState.lastReply,
          { target: demand.target, address: demand.address || spawnState.address, env },
          log
        ).catch((error) => ({
          ok: false,
          error: { message: error?.message || String(error) }
        }));
        completedDemands.add(demand.id);
        if (sent.ok) {
          forwarded++;
          log(`hub: forwarded native spawn reply for ${demand.id} (${demand.address || demand.spawnId}) to Lark`);
        } else {
          log(`hub: failed forwarding native spawn reply for ${demand.id}: ${sent.error?.message || sent.error?.type || 'unknown'}`);
        }
        continue;
      }
      if (spawnState?.exited && !spawnState.lastReply && spawnState.error && !hasDatabaseReply(demand.id, env, sharedDb)) {
        if (!recordHubEvent(dedupKey, env)) {
          completedDemands.add(demand.id);
          continue;
        }
        const hostName = demand.host === 'codex' ? 'codex' : 'antigravity';
        const sent = await sendBotText(
          run,
          h.ownerOpenId,
          formatHostTurnError(spawnState.error, { target: demand.target || hostName, host: hostName })
        ).catch((error) => ({
          ok: false,
          error: { message: error?.message || String(error) }
        }));
        completedDemands.add(demand.id);
        if (sent.ok) forwarded++;
        continue;
      }
    }

    const address = typeof demand.address === 'string' && demand.address
      ? demand.address
      : resolveHubTarget(demand.target, env).address;
    if (!address) continue;

    if (address.startsWith('codex:')) {
      const threadId = address.slice('codex:'.length);
      if (hasDatabaseReply(demand.id, env, sharedDb)) continue;

      const cacheKey = `${threadId}:${demand.id}`;
      let cached = rolloutCache?.get(cacheKey);
      let rolloutPath = cached?.path || null;
      if (rolloutPath) {
        try {
          const st = statSync(rolloutPath);
          if (cached.mtimeMs === st.mtimeMs && cached.size === st.size && cached.pendingGrace !== true) {
            continue;
          }
          cached = { ...cached, mtimeMs: st.mtimeMs, size: st.size, pendingGrace: false };
        } catch {
          rolloutPath = null;
        }
      }
      if (!rolloutPath) {
        const nowMs = now();
        if (cached && !cached.path && nowMs - (cached.missedAt || 0) < 10_000) continue;
        rolloutPath = findCodexRolloutPath(threadId, env);
        if (!rolloutPath) {
          rolloutCache?.set(cacheKey, { path: null, missedAt: nowMs });
          continue;
        }
        try {
          const st = statSync(rolloutPath);
          cached = { path: rolloutPath, mtimeMs: st.mtimeMs, size: st.size, pendingGrace: false };
        } catch {
          continue;
        }
      }
      const extracted = extractCodexRolloutReply(rolloutPath, demand.id);
      if (!extracted?.text && !extracted?.error) {
        rolloutCache?.set(cacheKey, cached);
        continue;
      }
      if (graceMs > 0 && extracted.completedAt != null) {
        const ageMs = now() - extracted.completedAt;
        if (ageMs > -5000 && ageMs < graceMs) {
          rolloutCache?.set(cacheKey, { ...cached, pendingGrace: true });
          continue;
        }
      }
      rolloutCache?.delete(cacheKey);
      if (hasDatabaseReply(demand.id, env, sharedDb)) continue;
      if (!recordHubEvent(dedupKey, env)) {
        completedDemands.add(demand.id);
        continue;
      }

      const sent = extracted.text
        ? await sendSmartBotReply(
            run,
            h.ownerOpenId,
            extracted.text,
            { target: demand.target, address, env },
            log
          ).catch((error) => ({
            ok: false,
            error: { message: error?.message || String(error) }
          }))
        : await sendBotText(
            run,
            h.ownerOpenId,
            formatHostTurnError(extracted.error, { target: demand.target, host: 'codex' })
          ).catch((error) => ({
            ok: false,
            error: { message: error?.message || String(error) }
          }));
      completedDemands.add(demand.id);
      if (sent.ok) {
        forwarded++;
        log(
          extracted.text
            ? `hub: forwarded Codex rollout reply for ${demand.id} (${address}) to Lark`
            : `hub: forwarded Codex turn error for ${demand.id} (${address}) to Lark`
        );
      } else {
        log(`hub: failed forwarding Codex rollout outcome for ${demand.id}: ${sent.error?.message || sent.error?.type || 'unknown'}`);
      }
      continue;
    }

    if (address.startsWith('antigravity:')) {
      if (hasDatabaseReply(demand.id, env, sharedDb)) continue;
      const convId = address.slice('antigravity:'.length);
      const transcriptReply = extractAntigravityTranscriptReply(convId, demand.id, env);
      if (transcriptReply?.text) {
        if (graceMs > 0 && transcriptReply.completedAt != null) {
          const ageMs = now() - transcriptReply.completedAt;
          if (ageMs > -5000 && ageMs < graceMs) continue;
        }
        if (hasDatabaseReply(demand.id, env, sharedDb)) continue;
        if (!recordHubEvent(dedupKey, env)) {
          completedDemands.add(demand.id);
          continue;
        }
        const sent = await sendSmartBotReply(
          run,
          h.ownerOpenId,
          transcriptReply.text,
          { target: demand.target, address, env },
          log
        ).catch((error) => ({
          ok: false,
          error: { message: error?.message || String(error) }
        }));
        completedDemands.add(demand.id);
        if (sent.ok) {
          forwarded++;
          log(`hub: forwarded Antigravity transcript reply for ${demand.id} (${address}) to Lark`);
        } else {
          log(`hub: failed forwarding Antigravity transcript reply for ${demand.id}: ${sent.error?.message || sent.error?.type || 'unknown'}`);
        }
        continue;
      }
      const outcome = deps.inspectTurnOutcome
        ? await deps.inspectTurnOutcome(address, demand, { home: roomHome, env, now: now(), graceMs: agyErrorGraceMs }).catch(() => null)
        : await inspectHostTurnOutcome(address, demand, { home: roomHome, env, now: now(), graceMs: agyErrorGraceMs }).catch(() => null);
      if (!outcome || outcome.status !== 'error' || !outcome.error) continue;
      if (hasDatabaseReply(demand.id, env, sharedDb)) continue;
      if (!recordHubEvent(dedupKey, env)) {
        completedDemands.add(demand.id);
        continue;
      }
      const alertText = formatHostTurnError(outcome.error, { target: demand.target, host: 'antigravity' });
      const sent = await sendBotText(run, h.ownerOpenId, alertText).catch((error) => ({
        ok: false,
        error: { message: error?.message || String(error) }
      }));
      completedDemands.add(demand.id);
      if (sent.ok) {
        forwarded++;
        log(`hub: forwarded Antigravity turn error for ${demand.id} (${address}) to Lark: ${singleLine(outcome.error).slice(0, 160)}`);
      } else {
        log(`hub: failed forwarding Antigravity turn error for ${demand.id}: ${sent.error?.message || sent.error?.type || 'unknown'}`);
      }
    }
  }

  if (completedDemands.size) {
    updateState(env, (state) => {
      const cur = hubState(state);
      cur.pendingDemands = cur.pendingDemands.filter((d) => !completedDemands.has(d.id));
    });
  }
  return { forwarded };
}

function formatPct(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return `${Math.round(value * 10) / 10}%`;
}

function extractResetTimestampMs(win) {
  if (!win || typeof win !== 'object') return null;
  const raw = win.reset_time ?? win.resets_at ?? win.reset_at ?? win.resetsAt ?? win.resetAt;
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw);
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isFinite(n) && n > 0) return n < 1e12 ? Math.round(n * 1000) : Math.round(n);
      return null;
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

function formatResetDateTime(ms, nowMs = Date.now()) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return null;
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return null;
  const pad = (n) => String(n).padStart(2, '0');
  const nowYear = new Date(nowMs).getFullYear();
  const y = d.getFullYear();
  const mdhm = `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return y !== nowYear ? `${y}-${mdhm}` : mdhm;
}

function formatWindowDurationLabel(mins) {
  const n = Number(mins);
  if (!Number.isFinite(n) || n <= 0) return '窗口';
  if (n >= 240 && n <= 360) return '5h';
  if (n >= 9000 && n <= 11000) return '7d';
  if (n >= 1380 && n <= 1500) return '24h';
  if (n % 1440 === 0) return `${n / 1440}d`;
  if (n % 60 === 0) return `${n / 60}h`;
  return `${Math.round(n)}m`;
}

function runNativeCliJson(bin, args, env, timeoutMs = USAGE_TIMEOUT_MS) {
  const childEnv = { ...stripHostSessionEnv(env), NO_COLOR: '1' };
  return new Promise((resolve) => {
    let settled = false;
    let failure = null;
    let bytes = 0;
    const outChunks = [];
    let stderrText = '';
    const child = spawn(bin, args, {
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe']
    });

    let killTimer = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      failure = `命令超时（>${Math.round(timeoutMs / 1000)}s）：${singleLine(bin)}`;
      try {
        child.kill('SIGTERM');
      } catch {}
      killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {}
      }, 1000);
      killTimer.unref?.();
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      bytes += chunk.byteLength;
      if (bytes > MAX_USAGE_STDOUT_BYTES) {
        failure = '命令输出超过 512KB 上限';
        try {
          child.kill('SIGKILL');
        } catch {}
      } else {
        outChunks.push(chunk);
      }
    });
    child.stderr.on('data', (chunk) => {
      if (stderrText.length < 2048) stderrText += chunk.toString('utf8');
    });
    child.once('error', (error) => {
      finish({ ok: false, stdout: '', error: singleLine(error?.message || String(error)) });
    });
    child.once('close', (code) => {
      const stdout = Buffer.concat(outChunks).toString('utf8');
      if (failure) return finish({ ok: false, stdout, error: failure });
      if (code === 0) return finish({ ok: true, stdout, error: '' });
      const errDetail = singleLine(stderrText.trim()).slice(0, 240);
      finish({ ok: false, stdout, error: errDetail || `命令退出码 ${String(code)}` });
    });
  });
}

function parseJsonObject(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return null;
  for (const candidate of [text, ...text.split('\n').reverse()]) {
    if (!candidate.trim().startsWith('{')) continue;
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {}
  }
  return null;
}

function parseAgyUsageGroups(payload) {
  const groups = payload?.command?.data?.groups;
  if (!Array.isArray(groups) || groups.length === 0) return [];
  const entries = [];
  for (const group of groups) {
    const rawName = singleLine(group?.name || '');
    const lower = rawName.toLowerCase();
    let label = rawName ? `Antigravity · ${rawName}` : 'Antigravity';
    let badge = 'agy';
    let tagColor = 'wathet';
    if (lower.includes('gemini')) {
      label = 'Antigravity · Gemini';
      badge = 'Gemini';
      tagColor = 'wathet';
    } else if (lower.includes('claude') || lower.includes('gpt')) {
      label = 'Antigravity · Claude';
      badge = 'Claude';
      tagColor = 'indigo';
    }
    const rawBuckets = Array.isArray(group?.buckets) ? group.buckets : [];
    const mapped = rawBuckets.map((b) => {
      const win = String(b?.window || '').toLowerCase();
      const windowLabel = win === '5h' ? '5h' : win === 'weekly' || win === '7d' ? '7d' : singleLine(b?.window || b?.name || '窗口');
      const frac = typeof b?.remaining_fraction === 'number' && Number.isFinite(b.remaining_fraction) ? b.remaining_fraction : null;
      const remaining = frac !== null ? Math.max(0, Math.min(100, frac * 100)) : null;
      const resetsAtMs = extractResetTimestampMs(b);
      const order = windowLabel === '5h' ? 0 : windowLabel === '7d' ? 1 : 2;
      return { label: windowLabel, remaining, resetsAtMs, order };
    });
    mapped.sort((a, b) => a.order - b.order);
    entries.push({
      host: 'agy',
      label,
      badge,
      tagColor,
      accentColor: 'blue',
      windows: mapped.map(({ label: wLabel, remaining, resetsAtMs }) => ({ label: wLabel, remaining, resetsAtMs })),
      error: null
    });
  }
  return entries;
}

async function queryNativeAgyUsage(env = process.env) {
  const agyBin = findAgyBinary(env);
  if (!agyBin) {
    return [
      {
        host: 'agy',
        label: 'Antigravity',
        badge: 'agy',
        tagColor: 'wathet',
        accentColor: 'blue',
        windows: [],
        error: '未检测到本机 agy 命令'
      }
    ];
  }
  const res = await runNativeCliJson(agyBin, ['usage', '--json'], env, USAGE_TIMEOUT_MS);
  const parsed = parseJsonObject(res.stdout);
  if (parsed && parsed.status === 'SUCCESS') {
    const groups = parseAgyUsageGroups(parsed);
    if (groups.length > 0) return groups;
  }
  const errMsg = singleLine(parsed?.error || res.error || res.stdout || '未能读取 Antigravity 额度').slice(0, 160);
  return [
    {
      host: 'agy',
      label: 'Antigravity',
      badge: 'agy',
      tagColor: 'wathet',
      accentColor: 'blue',
      windows: [],
      error: errMsg
    }
  ];
}

function runCodexAppServerRateLimits(bin, env, timeoutMs = USAGE_TIMEOUT_MS) {
  const childEnv = { ...stripHostSessionEnv(env), NO_COLOR: '1' };
  return new Promise((resolve) => {
    let settled = false;
    let initSent = false;
    let killTimer = null;
    let rl = null;
    const child = spawn(bin, ['app-server'], {
      env: childEnv,
      stdio: ['pipe', 'pipe', 'ignore']
    });

    const cleanup = () => {
      try {
        rl?.close();
      } catch {}
      try {
        child.stdin?.end();
      } catch {}
      try {
        if (child.exitCode === null && !child.killed) child.kill('SIGTERM');
      } catch {}
      if (child.exitCode === null) {
        killTimer = setTimeout(() => {
          try {
            if (child.exitCode === null) child.kill('SIGKILL');
          } catch {}
        }, 1000);
        killTimer.unref?.();
      }
    };

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      resolve(result);
    };

    const timer = setTimeout(() => {
      finish({ ok: false, error: `codex app-server 超时（>${Math.round(timeoutMs / 1000)}s）` });
    }, timeoutMs);

    const writeMsg = (obj) => {
      try {
        child.stdin.write(JSON.stringify(obj) + '\n');
      } catch (error) {
        finish({ ok: false, error: singleLine(error?.message || String(error)) });
      }
    };

    rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith('{')) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (msg.id === 1 && !initSent) {
        initSent = true;
        if (msg.error) {
          return finish({ ok: false, error: singleLine(msg.error?.message || 'codex initialize 失败') });
        }
        writeMsg({ method: 'initialized' });
        writeMsg({ id: 2, method: 'account/rateLimits/read', params: {} });
        return;
      }
      if (msg.id === 2) {
        if (msg.error) {
          return finish({ ok: false, error: singleLine(msg.error?.message || 'account/rateLimits/read 失败') });
        }
        return finish({ ok: true, result: msg.result || {} });
      }
    });

    child.once('error', (error) => finish({ ok: false, error: singleLine(error?.message || String(error)) }));
    child.once('close', (code) => {
      if (killTimer) clearTimeout(killTimer);
      if (!settled) finish({ ok: false, error: `codex app-server 提前退出（退出码 ${String(code)}）` });
    });

    writeMsg({
      id: 1,
      method: 'initialize',
      params: {
        clientInfo: { name: 'room-usage', version: roomVersion },
        capabilities: { experimentalApi: true }
      }
    });
  });
}

function parseCodexRateLimitsEntry(result) {
  const rl = result?.rateLimits || result?.rateLimitsByLimitId?.codex || null;
  if (!rl || typeof rl !== 'object') {
    return {
      host: 'codex',
      label: 'Codex',
      badge: 'codex',
      tagColor: 'purple',
      accentColor: 'purple',
      windows: [],
      error: '暂无可用额度数据'
    };
  }
  const plan = typeof rl.planType === 'string' && rl.planType.trim() ? rl.planType.trim() : 'codex';
  const rawWindows = [];
  for (const [slot, win] of [
    ['primary', rl.primary],
    ['secondary', rl.secondary]
  ]) {
    if (!win || typeof win !== 'object') continue;
    const used = win.usedPercent ?? win.used_percent;
    const remaining = typeof used === 'number' && Number.isFinite(used) ? Math.max(0, Math.min(100, 100 - used)) : null;
    if (remaining === null) continue;
    const mins = win.windowDurationMins ?? win.window_minutes;
    const baseLabel = formatWindowDurationLabel(mins);
    const resetsAtMs = extractResetTimestampMs(win);
    rawWindows.push({ slot, baseLabel, remaining, resetsAtMs });
  }
  const duplicateBase =
    rawWindows.length === 2 && rawWindows[0].baseLabel === rawWindows[1].baseLabel;
  const windows = rawWindows.map((w) => ({
    label: duplicateBase ? `${w.baseLabel} ${w.slot === 'primary' ? '主窗口' : '次窗口'}` : w.baseLabel,
    remaining: w.remaining,
    resetsAtMs: w.resetsAtMs
  }));
  return {
    host: 'codex',
    label: 'Codex',
    badge: plan,
    tagColor: 'purple',
    accentColor: 'purple',
    windows,
    error: windows.length ? null : '暂无可用额度数据'
  };
}

async function queryNativeCodexUsage(env = process.env) {
  const codexBin = findCodexBinary(env);
  if (!codexBin) {
    return [
      {
        host: 'codex',
        label: 'Codex',
        badge: 'codex',
        tagColor: 'purple',
        accentColor: 'purple',
        windows: [],
        error: '未检测到本机 codex 命令'
      }
    ];
  }
  const res = await runCodexAppServerRateLimits(codexBin, env, USAGE_TIMEOUT_MS);
  if (!res.ok) {
    return [
      {
        host: 'codex',
        label: 'Codex',
        badge: 'codex',
        tagColor: 'purple',
        accentColor: 'purple',
        windows: [],
        error: singleLine(res.error || '未能读取 Codex 额度').slice(0, 160)
      }
    ];
  }
  return [parseCodexRateLimitsEntry(res.result)];
}

async function queryUsageEntries(scope = 'all', env = process.env) {
  const wantAgy = scope === 'all' || scope === 'agy' || scope === 'antigravity';
  const wantCodex = scope === 'all' || scope === 'codex';
  const tasks = [];
  if (wantAgy) tasks.push(queryNativeAgyUsage(env));
  if (wantCodex) tasks.push(queryNativeCodexUsage(env));
  const settled = await Promise.all(tasks);
  return settled.flat();
}

function formatUsageEntriesText(entries, nowMs = Date.now()) {
  if (!entries.length) {
    return '未检测到本机 agy 或 codex，无法读取额度。';
  }
  return entries
    .map((entry) => {
      if (entry.error || !entry.windows?.length) {
        return `${entry.label}\n  ${singleLine(entry.error || '暂无可用额度数据')}`;
      }
      const lines = [entry.label];
      for (const w of entry.windows) {
        const pct = formatPct(w.remaining);
        const reset = formatResetDateTime(w.resetsAtMs, nowMs);
        const tail = reset ? `（到期 ${reset}）` : w.remaining === 100 ? '（满额）' : '';
        lines.push(`  ${w.label} 剩余：${pct ?? '暂无'}${tail}`);
      }
      return lines.join('\n');
    })
    .join('\n');
}

function buildUsageMetricColumn(win, accentColor, nowMs) {
  const hasValue = Boolean(win && win.remaining !== null);
  let valueColor = 'grey';
  let bg = 'grey-50';
  if (hasValue) {
    if (win.remaining < 15) {
      valueColor = 'red';
      bg = 'red-50';
    } else if (win.remaining < 40) {
      valueColor = 'orange';
      bg = 'orange-50';
    } else {
      valueColor = accentColor;
      bg = 'grey-50';
    }
  }
  const valueText = hasValue ? formatPct(win.remaining) : '—';
  const resetText = hasValue ? formatResetDateTime(win.resetsAtMs, nowMs) : null;
  const subText = resetText ? `到期 ${resetText}` : hasValue && win.remaining === 100 ? '满额' : hasValue ? '未提供到期时间' : '暂无数据';

  return {
    tag: 'column',
    width: 'weighted',
    weight: 1,
    background_style: bg,
    padding: '12px',
    vertical_spacing: '2px',
    elements: [
      {
        tag: 'markdown',
        content: `<font color='grey'>${escapeInlineMd(win?.label || '窗口')} 剩余</font>`,
        text_size: 'notation',
        text_align: 'center',
        margin: '0px'
      },
      {
        tag: 'markdown',
        content: `## <font color='${valueColor}'>${valueText}</font>`,
        text_align: 'center',
        margin: '0px'
      },
      {
        tag: 'markdown',
        content: `<font color='grey'>${subText}</font>`,
        text_size: 'notation',
        text_align: 'center',
        margin: '0px'
      }
    ]
  };
}

function buildUsageCard(entries, scope = 'all', nowMs = Date.now()) {
  const scopeTag =
    scope === 'agy' || scope === 'antigravity' ? 'Antigravity' : scope === 'codex' ? 'Codex' : '全部';
  const queriedAt = formatResetDateTime(nowMs, nowMs) || '';
  const subtitle = queriedAt ? `${queriedAt} · 本机实时额度` : '本机实时额度';
  const elements = [];

  if (!entries.length) {
    elements.push({
      tag: 'column_set',
      flex_mode: 'none',
      margin: '0px 0px 10px 0px',
      columns: [
        {
          tag: 'column',
          width: 'weighted',
          weight: 1,
          background_style: 'grey-50',
          padding: '10px 12px',
          elements: [
            {
              tag: 'markdown',
              content: "<font color='grey'>未检测到本机 agy 或 codex，无法读取额度。</font>",
              margin: '0px'
            }
          ]
        }
      ]
    });
  } else {
    entries.forEach((entry, idx) => {
      const isLast = idx === entries.length - 1;
      elements.push({
        tag: 'markdown',
        content: `**<font color='${entry.accentColor}'>${escapeInlineMd(entry.label)}</font>** <text_tag color='${entry.tagColor}'>${escapeInlineMd(entry.badge)}</text_tag>`,
        text_size: 'normal',
        margin: '0px 0px 6px 0px'
      });

      if (entry.error || !entry.windows?.length) {
        elements.push({
          tag: 'column_set',
          flex_mode: 'none',
          margin: isLast ? '0px 0px 10px 0px' : '0px 0px 12px 0px',
          columns: [
            {
              tag: 'column',
              width: 'weighted',
              weight: 1,
              background_style: 'grey-50',
              padding: '10px 12px',
              elements: [
                {
                  tag: 'markdown',
                  content: `<font color='grey'>${escapeInlineMd(clipText(entry.error || '暂无可用额度数据', 120))}</font>`,
                  text_size: 'notation',
                  margin: '0px'
                }
              ]
            }
          ]
        });
        return;
      }

      for (let i = 0; i < entry.windows.length; i += 2) {
        const pair = entry.windows.slice(i, i + 2);
        const isLastRow = i + 2 >= entry.windows.length;
        elements.push({
          tag: 'column_set',
          flex_mode: 'none',
          horizontal_spacing: '10px',
          margin: !isLastRow ? '0px 0px 8px 0px' : isLast ? '0px 0px 10px 0px' : '0px 0px 12px 0px',
          columns: pair.map((w) => buildUsageMetricColumn(w, entry.accentColor, nowMs))
        });
      }
    });
  }

  elements.push({
    tag: 'markdown',
    content: "<font color='grey'>单独查询：`/usg agy`  ·  `/usg codex`</font>",
    text_size: 'notation',
    margin: '0px'
  });

  return {
    schema: '2.0',
    config: {
      update_multi: true,
      width_mode: 'default',
      summary: { content: `额度余量（${scopeTag}）` }
    },
    header: {
      title: { tag: 'plain_text', content: '额度余量' },
      subtitle: { tag: 'plain_text', content: subtitle },
      template: 'blue',
      icon: { tag: 'standard_icon', token: 'myai_colorful' },
      text_tag_list: [{ tag: 'text_tag', text: { tag: 'plain_text', content: scopeTag }, color: 'blue' }]
    },
    body: {
      direction: 'vertical',
      padding: '12px 12px 16px 12px',
      elements
    }
  };
}

function registerFreshHubPeer(address, cwd, env, status = 'available') {
  const split = address.indexOf(':');
  const host = split > 0 ? address.slice(0, split) : '';
  const sessionId = split > 0 ? address.slice(split + 1) : '';
  let boundTarget = address;
  let room;
  try {
    room = new Room(null, env?.ROOM_HOME);
    room.catalog.db.prepare('INSERT OR IGNORE INTO peers(address) VALUES(?)').run(address);
    room.catalog.db
      .prepare(
        `INSERT INTO room_activity(address, status, observed_at, cwd, pid)
         VALUES(?, ?, ?, ?, NULL)
         ON CONFLICT(address) DO UPDATE SET
           status = excluded.status,
           cwd = COALESCE(excluded.cwd, room_activity.cwd),
           observed_at = excluded.observed_at`
      )
      .run(address, status, Date.now(), cwd || null);
    const entry = room.catalog.list().find((p) => p.address === address);
    if (entry?.id) {
      boundTarget = entry.id;
    } else if (host && sessionId) {
      boundTarget = `${host}-${sessionId.slice(0, 8)}`;
    }
  } catch {
    boundTarget = address;
  } finally {
    room?.close();
  }
  try {
    markRemoteSession(address, env);
  } catch {}
  return boundTarget;
}

export async function createFreshHubSession({ host = null, hub = null, env = process.env, signal = null, deps = {}, unrestricted = true } = {}) {
  const currentHub = hub || hubState(readState(env));
  const currentResolved = currentHub?.target ? resolveHubTarget(currentHub.target, env) : { address: null, cwd: null };
  const normalizedHost =
    host === 'codex'
      ? 'codex'
      : host === 'agy' || host === 'antigravity'
        ? 'antigravity'
        : currentHub?.pendingNewSession?.host
          ? currentHub.pendingNewSession.host
          : currentResolved.address?.startsWith('codex:')
            ? 'codex'
            : 'antigravity';
  const cwd =
    currentResolved.cwd ||
    existingDir(currentHub?.pendingNewSession?.cwd) ||
    existingDir(currentHub?.defaultCwd) ||
    homedir();

  if (normalizedHost === 'antigravity') {
    if (deps.createAgySession) {
      const roomHome = env?.ROOM_HOME || join(env?.HOME || homedir(), '.room');
      const liveRes = await deps.createAgySession({ home: roomHome, env, preferredAddress: currentResolved.address, cwd });
      if (liveRes?.ok && liveRes.address) {
        const boundTarget = registerFreshHubPeer(liveRes.address, liveRes.cwd || cwd, env, 'available');
        if (unrestricted) recordUnrestrictedSession(liveRes.address, env);
        configureHub({ target: boundTarget, defaultCwd: liveRes.cwd || cwd, pendingNewSession: null }, env);
        return { ok: true, host: 'antigravity', address: liveRes.address, target: boundTarget, mode: 'live', unrestricted };
      }
      return { ok: false, host: 'antigravity', error: liveRes?.error || '未能创建 Antigravity 会话' };
    }
    const agyBin = deps.runAgy ? 'injected' : findAgyBinary(env);
    if (!agyBin) {
      const roomHome = env?.ROOM_HOME || join(env?.HOME || homedir(), '.room');
      const liveRes = await createHostSession('antigravity', { home: roomHome, env, preferredAddress: currentResolved.address, cwd });
      if (liveRes?.ok && liveRes.address) {
        const boundTarget = registerFreshHubPeer(liveRes.address, liveRes.cwd || cwd, env, 'available');
        if (unrestricted) recordUnrestrictedSession(liveRes.address, env);
        configureHub({ target: boundTarget, defaultCwd: liveRes.cwd || cwd, pendingNewSession: null }, env);
        return { ok: true, host: 'antigravity', address: liveRes.address, target: boundTarget, mode: 'live', unrestricted };
      }
      return { ok: false, host: 'antigravity', error: liveRes?.error || '未找到本机 agy 可执行文件' };
    }
  } else {
    const codexBin = deps.runCodex ? 'injected' : findCodexBinary(env);
    if (!codexBin) {
      return { ok: false, host: 'codex', error: '未找到本机 codex 可执行文件' };
    }
  }

  // Lazy creation: avoid sending a dummy init prompt that pollutes session preview/title and wastes a turn.
  // The first real user demand will create the new session directly with the user's actual prompt.
  const queueKey = `pending:${normalizedHost}:${randomUUID()}`;
  const pendingNewSession = { host: normalizedHost, cwd, unrestricted: Boolean(unrestricted), queueKey };
  configureHub({ target: null, defaultCwd: cwd, pendingNewSession }, env);
  return {
    ok: true,
    host: normalizedHost,
    address: null,
    target: null,
    cwd,
    mode: 'lazy',
    pending: true,
    unrestricted: Boolean(unrestricted)
  };
}

function escapeInlineMd(text) {
  return escapeCardMarkdown(text)
    .replaceAll('*', '&#42;')
    .replaceAll('~', '&#126;')
    .replaceAll('`', '&#96;');
}

function formatAgentTag(host) {
  const raw = singleLine(host || 'unknown');
  const lower = raw.toLowerCase();
  if (lower === 'antigravity') return "<text_tag color='wathet'>Antigravity</text_tag>";
  if (lower === 'codex') return "<text_tag color='purple'>Codex</text_tag>";
  return `<text_tag color='violet'>${escapeInlineMd(clipText(raw, 18))}</text_tag>`;
}

function buildWhoItemCard(p, isCurrent, isLastInGroup) {
  const rawTitle = typeof p.title === 'string' && p.title.trim() ? clipText(singleLine(p.title), 36) : '';
  const titlePart = rawTitle ? `**${escapeInlineMd(rawTitle)}**` : "<font color='grey'>**未命名会话**</font>";
  const stateTag = p.active
    ? "<text_tag color='turquoise'>在线</text_tag>"
    : "<text_tag color='neutral'>待机</text_tag>";

  const agentTag = formatAgentTag(p.host);
  const metaParts = [agentTag];
  if (p.project) {
    metaParts.push(`<font color='grey'>项目</font> ${escapeInlineMd(clipText(singleLine(p.project), 24))}`);
  }
  if (p.name) {
    const aliasText = `**${escapeInlineMd(clipText(singleLine(p.name), 24))}**`;
    metaParts.push(p.project ? `<font color='grey'>·  别名</font> ${aliasText}` : `<font color='grey'>别名</font> ${aliasText}`);
  }

  const idText = escapeInlineMd(clipText(singleLine(p.id || p.address), 40));
  const switchTarget = singleLine(p.name || p.id || p.address);
  const idElement = {
    tag: 'markdown',
    content: `<font color='grey'>ID</font> \`${idText}\``,
    text_size: 'notation',
    margin: '0px'
  };
  const bottomElement = isCurrent
    ? idElement
    : {
        tag: 'column_set',
        flex_mode: 'none',
        horizontal_spacing: '8px',
        margin: '2px 0px 0px 0px',
        columns: [
          {
            tag: 'column',
            width: 'weighted',
            weight: 1,
            vertical_align: 'center',
            elements: [idElement]
          },
          {
            tag: 'column',
            width: 'auto',
            vertical_align: 'center',
            elements: [
              {
                tag: 'button',
                text: { tag: 'plain_text', content: '切换' },
                type: 'primary',
                size: 'small',
                width: 'default',
                margin: '0px',
                behaviors: [{ type: 'callback', value: { action: 'switch_target', target: switchTarget } }]
              }
            ]
          }
        ]
      };

  return {
    tag: 'column_set',
    flex_mode: 'none',
    margin: isLastInGroup ? '0px' : '0px 0px 8px 0px',
    columns: [
      {
        tag: 'column',
        width: 'weighted',
        weight: 1,
        background_style: isCurrent ? 'blue-50' : 'grey-50',
        padding: isCurrent ? '12px 14px' : '10px 12px',
        vertical_spacing: '4px',
        elements: [
          {
            tag: 'markdown',
            content: `${titlePart} ${stateTag}`,
            text_size: 'normal',
            margin: '0px'
          },
          {
            tag: 'markdown',
            content: metaParts.join('  '),
            text_size: 'notation',
            margin: '0px'
          },
          bottomElement
        ]
      }
    ]
  };
}

function classifyHubWhoPeers(peers, h, env) {
  const visible = peers.filter((p) => p.host !== 'bridge');
  const currentTargetAddr = h.target ? resolveHubTarget(h.target, env).address || h.target : null;
  const currentTargetKey = typeof h.target === 'string' && h.target.trim() ? h.target.trim().toLowerCase() : null;
  const currentAddrKey = typeof currentTargetAddr === 'string' && currentTargetAddr.trim() ? currentTargetAddr.trim().toLowerCase() : null;
  const isDefaultPeer = (p) =>
    Boolean(
      (currentAddrKey && p.address?.toLowerCase() === currentAddrKey) ||
        (currentTargetKey &&
          (p.id?.toLowerCase() === currentTargetKey ||
            p.name?.toLowerCase() === currentTargetKey ||
            p.address?.toLowerCase() === currentTargetKey))
    );

  const current = visible.find((p) => isDefaultPeer(p)) || null;
  const isCandidatePeer = (p) => Boolean(p.active || p.name || p.status !== 'offline');
  const others = visible
    .filter((p) => p !== current && isCandidatePeer(p))
    .sort((a, b) => {
      if (Boolean(a.active) !== Boolean(b.active)) return b.active ? 1 : -1;
      if (Boolean(a.name) !== Boolean(b.name)) return b.name ? 1 : -1;
      const obsDiff = Number(b.observed_at || 0) - Number(a.observed_at || 0);
      if (obsDiff !== 0) return obsDiff;
      return String(a.id || a.address || '').localeCompare(String(b.id || b.address || ''));
    });

  const listed = current ? [current, ...others] : others;

  const onlineCount = listed.filter((p) => p.active).length;
  const standbyCount = listed.length - onlineCount;
  const offlineCount = visible.length - listed.length;
  return { visible, listed, current, others, onlineCount, standbyCount, offlineCount, isDefaultPeer };
}

export function buildHubWhoCard(peers, h, env) {
  const { listed, current, others, onlineCount, standbyCount } = classifyHubWhoPeers(peers, h, env);
  const othersShown = others.slice(0, 12);
  const pendingNew = !current ? normalizePendingNewSession(h?.pendingNewSession) : null;
  const pendingHostLabel = pendingNew ? (pendingNew.host === 'codex' ? 'Codex' : 'Antigravity') : '';

  const currentSummary = current
    ? singleLine(current.name || current.id || current.address)
    : pendingNew
      ? `待新开 ${pendingHostLabel} 会话`
      : h.target
        ? singleLine(h.target)
        : '未设置';
  const subtitle =
    listed.length > 0
      ? `在线 ${onlineCount} · 待机 ${standbyCount}`
      : pendingNew
        ? `待新开 ${pendingHostLabel} 会话`
        : '暂无可用会话';

  const elements = [];
  if (listed.length === 0 && !pendingNew) {
    elements.push({
      tag: 'column_set',
      flex_mode: 'none',
      margin: '0px',
      columns: [
        {
          tag: 'column',
          width: 'weighted',
          weight: 1,
          background_style: 'grey-50',
          padding: '10px 12px',
          elements: [
            {
              tag: 'markdown',
              content: '当前本机没有在线或已登记会话。\n<font color=\'grey\'>请在目标 Codex / agy 对话中发送 `/room` 或运行 `room join` 登记。</font>',
              margin: '0px'
            }
          ]
        }
      ]
    });
  } else {
    elements.push({
      tag: 'markdown',
      content: "**<font color='blue'>当前</font>**",
      text_size: 'notation',
      margin: '0px 0px 6px 0px'
    });
    if (current) {
      const currentCard = buildWhoItemCard(current, true, othersShown.length === 0);
      if (othersShown.length > 0) currentCard.margin = '0px 0px 12px 0px';
      elements.push(currentCard);
    } else if (pendingNew) {
      const pendingDir = pendingNew.cwd ? basename(pendingNew.cwd) || pendingNew.cwd : '';
      const metaParts = [formatAgentTag(pendingNew.host)];
      if (pendingDir) metaParts.push(`<font color='grey'>项目</font> ${escapeInlineMd(clipText(singleLine(pendingDir), 24))}`);
      if (pendingNew.unrestricted) metaParts.push("<text_tag color='orange'>无沙盒</text_tag>");
      elements.push({
        tag: 'column_set',
        flex_mode: 'none',
        margin: othersShown.length > 0 ? '0px 0px 12px 0px' : '0px',
        columns: [
          {
            tag: 'column',
            width: 'weighted',
            weight: 1,
            background_style: 'blue-50',
            padding: '12px 14px',
            vertical_spacing: '4px',
            elements: [
              {
                tag: 'markdown',
                content: `**待新开 ${pendingHostLabel} 会话** <text_tag color='blue'>待创建</text_tag>`,
                text_size: 'normal',
                margin: '0px'
              },
              {
                tag: 'markdown',
                content: metaParts.join('  '),
                text_size: 'notation',
                margin: '0px'
              },
              {
                tag: 'markdown',
                content: "<font color='grey'>发送下一条消息时自动以真实需求创建（点下方「切换」可取消）。</font>",
                text_size: 'notation',
                margin: '0px'
              }
            ]
          }
        ]
      });
    } else {
      elements.push({
        tag: 'column_set',
        flex_mode: 'none',
        margin: othersShown.length > 0 ? '0px 0px 12px 0px' : '0px',
        columns: [
          {
            tag: 'column',
            width: 'weighted',
            weight: 1,
            background_style: 'grey-50',
            padding: '10px 12px',
            elements: [
              {
                tag: 'markdown',
                content: "<font color='grey'>暂未指定当前会话，点击下方「切换」即可设为默认。</font>",
                text_size: 'notation',
                margin: '0px'
              }
            ]
          }
        ]
      });
    }

    if (othersShown.length > 0) {
      elements.push({
        tag: 'markdown',
        content: `**<font color='grey'>其他</font>** <font color='grey'>(${others.length})</font>`,
        text_size: 'notation',
        margin: '0px 0px 6px 0px'
      });
      othersShown.forEach((p, idx) => {
        const isLast = idx === othersShown.length - 1;
        elements.push(buildWhoItemCard(p, false, isLast));
      });
    }
  }

  return {
    schema: '2.0',
    config: {
      update_multi: true,
      width_mode: 'default',
      summary: { content: `本机会话 · 当前 ${currentSummary}（其他 ${others.length}）` }
    },
    header: {
      title: { tag: 'plain_text', content: '本机会话' },
      subtitle: { tag: 'plain_text', content: subtitle },
      template: 'blue',
      icon: { tag: 'standard_icon', token: 'ai-common_colorful' },
      text_tag_list: [{ tag: 'text_tag', text: { tag: 'plain_text', content: `共 ${listed.length} 个` }, color: 'blue' }]
    },
    body: {
      direction: 'vertical',
      padding: '12px 12px 16px 12px',
      elements
    }
  };
}

async function discoverHubPeers(env) {
  let room;
  try {
    room = new Room(null, env?.ROOM_HOME);
    return { ok: true, peers: await room.catalog.discover() };
  } catch (error) {
    return { ok: false, error: singleLine(error?.message || String(error)), peers: [] };
  } finally {
    room?.close();
  }
}

async function formatHubWhoText(h, env, preloadedPeers = null) {
  let peers = preloadedPeers;
  if (!Array.isArray(peers)) {
    const res = await discoverHubPeers(env);
    if (!res.ok) return '读取本机 Room 会话失败：' + res.error;
    peers = res.peers;
  }
  const { visible, current, others, onlineCount, standbyCount, offlineCount, isDefaultPeer } = classifyHubWhoPeers(peers, h, env);

  const formatEntry = (p) => {
    const idLabel = singleLine(p.name || p.id || p.address);
    const title = typeof p.title === 'string' && p.title.trim() ? clipText(singleLine(p.title), 36) : '';
    const mark = isDefaultPeer(p) ? ' ★默认' : '';
    const icon = p.active ? '🟢' : '⚪';
    const hostPrefix = p.host ? `${p.host.toLowerCase()}-` : '';
    const showHost = Boolean(p.host) && !idLabel.toLowerCase().startsWith(hostPrefix) && idLabel.toLowerCase() !== p.host.toLowerCase();
    const project = p.project ? singleLine(p.project) : null;

    if (title) {
      const meta = [idLabel, showHost ? p.host : null, project].filter(Boolean).join(' · ');
      return `${icon} ${title}${mark}\n   ${meta}`;
    }
    const meta = [showHost ? p.host : null, project].filter(Boolean).join(' · ');
    return meta ? `${icon} ${idLabel}${mark}\n   ${meta}` : `${icon} ${idLabel}${mark}`;
  };

  const pendingNew = !current ? normalizePendingNewSession(h?.pendingNewSession) : null;
  if (!visible.length && !pendingNew) {
    return '当前本机没有已登记会话。\n请在目标 Codex / agy 对话中发送 /room 或运行 room join 登记。';
  }

  const lines = [`本机会话（在线 ${onlineCount} · 待机 ${standbyCount}）`];
  if (current) {
    lines.push('', '【当前】', formatEntry(current));
  } else if (pendingNew) {
    const hostLabel = pendingNew.host === 'codex' ? 'Codex' : 'Antigravity';
    const dirLabel = pendingNew.cwd ? ` · ${singleLine(basename(pendingNew.cwd) || pendingNew.cwd)}` : '';
    lines.push('', '【当前】', `🆕 待新开 ${hostLabel} 会话${pendingNew.unrestricted ? '（无沙盒最大权限）' : ''}${dirLabel} · 下条消息自动创建`);
  }
  if (others.length) {
    lines.push('', `【其他 (${others.length})】`, ...others.slice(0, 12).map(formatEntry));
  }
  if (offlineCount > 0) {
    lines.push('', `历史离线：${offlineCount} 个（终端运行 room who --verbose 查看）`);
  }
  return lines.join('\n');
}

async function switchHubTarget(rawTarget, h, deps) {
  const { env, run } = deps;
  const target = typeof rawTarget === 'string' ? rawTarget.trim() : '';
  if (!target) {
    return { ok: false, handled: 'to-empty', target: null };
  }
  const resolved = resolveHubTarget(target, env);
  if (!resolved.address) {
    await sendBotText(run, h.ownerOpenId, `未找到会话「${singleLine(target)}」，请先发 /who 确认可用会话。`).catch(() => {});
    return { ok: false, handled: 'to-not-found', target };
  }
  const updatedHub = configureHub({ target, pendingNewSession: null }, env);
  await sendBotText(
    run,
    h.ownerOpenId,
    `已切换默认接单会话为：${singleLine(target)}${resolved.address !== target ? ` (${resolved.address})` : ''}`
  ).catch(() => {});
  return { ok: true, handled: 'to', target, address: resolved.address, hub: updatedHub };
}

export async function handleBotMessage(event, deps) {
  const { env, run, log = () => {} } = deps;
  const h = hubState(readState(env));
  if (!h.enabled || !h.ownerOpenId) return { ignored: 'disabled' };
  if (event?.chat_type !== 'p2p' || event?.sender_type !== 'user' || event?.sender_id !== h.ownerOpenId) {
    return { ignored: 'not-owner-p2p' };
  }
  const dedupKey = event?.message_id ? 'msg:' + String(event.message_id) : null;
  if (dedupKey && !recordHubEvent(dedupKey, env)) return { ignored: 'duplicate' };
  if (event.chat_id && event.chat_id !== h.chatId) {
    configureHub({ chatId: String(event.chat_id) }, env);
  }

  const text = String(event.content ?? '').trim();
  if (!text) return { ignored: 'empty' };

  // 0. Built-in slash commands in personal Bot 1:1
  const awayCmd = /^\/away(?:\s+(on|off|status))?$/i.exec(text);
  if (awayCmd) {
    const sub = (awayCmd[1] || 'status').toLowerCase();
    const away = sub === 'status' ? getAwayMode(env) : setAwayMode(sub === 'on', env);
    const pendingCount = listInterventions({ all: false }, env).length;
    const reply =
      sub === 'on'
        ? '🌙 已开启离机模式（Away = on）：agy 与 Codex 的审批和提问将发送到飞书卡片。'
        : sub === 'off'
          ? '☀️ 已关闭离机模式（Away = off）：本地终端审批留在终端，仅飞书远程派发任务回传飞书。'
          : `当前离机模式：${away ? '🌙 已开启 (on)' : '☀️ 已关闭 (off)'} · 待办审批 ${pendingCount} 项\n发送 /away on 或 /away off 可切换。`;
    await sendBotText(run, h.ownerOpenId, reply).catch(() => {});
    return { handled: 'away', away, action: sub };
  }

  if (/^\/help$/i.test(text)) {
    const helpMsg = [
      'Room 飞书个人指挥台指令：',
      '• /who — 查看本机在线和已登记会话',
      '• /to <会话别名|短ID|地址> — 切换默认接单会话',
      '• /clear [agy|codex] — 准备新开无沙盒最大权限会话（下条消息自动创建）',
      '• /status — 查看守护进程、版本、离机状态与待办统计',
      '• /usg [agy|codex] — 查看 Antigravity 与 Codex 剩余额度及到期时间',
      '• /away [on|off|status] — 切换离机审批模式',
      '• #<会话> <需求> — 临时派单给指定会话（不改默认接单）'
    ].join('\n');
    await sendBotText(run, h.ownerOpenId, helpMsg).catch(() => {});
    return { handled: 'help' };
  }

  if (/^\/who$/i.test(text)) {
    if (deps.formatWho) {
      const whoText = await deps.formatWho(h, env);
      await sendBotLongText(run, h.ownerOpenId, whoText).catch(() => {});
      return { handled: 'who' };
    }
    const discovered = await discoverHubPeers(env);
    if (!discovered.ok) {
      await sendBotText(run, h.ownerOpenId, '读取本机 Room 会话失败：' + discovered.error).catch(() => {});
      return { handled: 'who', error: discovered.error };
    }
    const card = buildHubWhoCard(discovered.peers, h, env);
    const cardRes = await sendBotCard(run, h.ownerOpenId, card).catch((error) => ({
      ok: false,
      error: { message: error?.message || String(error) }
    }));
    if (!cardRes.ok) {
      log('hub: /who card failed, falling back to text: ' + (cardRes.error?.message || cardRes.error?.type || 'unknown'));
      const whoText = await formatHubWhoText(h, env, discovered.peers);
      await sendBotLongText(run, h.ownerOpenId, whoText).catch(() => {});
    }
    return { handled: 'who', mode: cardRes.ok ? 'card' : 'text' };
  }

  const toCmd = /^\/to(?:\s+([^\s]+))?$/i.exec(text);
  if (toCmd) {
    const rawTarget = toCmd[1]?.trim();
    if (!rawTarget) {
      const cur = h.target
        ? `当前默认接单会话：${singleLine(h.target)}`
        : h.pendingNewSession
          ? `当前已通过 /clear 准备新开 ${h.pendingNewSession.host === 'codex' ? 'Codex' : 'Antigravity'} 会话（发下条消息自动创建）。`
          : '当前尚未配置默认接单会话。';
      await sendBotText(run, h.ownerOpenId, `${cur}\n用法：/to <会话别名|短ID|地址>（先发 /who 查看可选会话）`).catch(() => {});
      return { handled: 'to-status', target: h.target };
    }
    const sw = await switchHubTarget(rawTarget, h, deps);
    return sw.ok
      ? { handled: 'to', target: sw.target, address: sw.address }
      : { handled: sw.handled, target: sw.target };
  }

  if (/^\/status$/i.test(text)) {
    const nowMs = deps.now ? deps.now() : Date.now();
    const state = readState(env);
    const away = getAwayMode(env);
    const gateMode = getGateMode(env);
    const pendingCount = listInterventions({ all: false }, env).length;
    const liveWatches = (state.watches || []).filter((w) => w.expires > nowMs).length;
    const chatMonitors = Array.isArray(state.party?.members)
      ? state.party.members.filter((m) => !(typeof m.expires === 'number' && m.expires <= nowMs)).length
      : 0;
    const activeDemands = h.pendingDemands.filter((d) => d && d.id && (d.at || 0) >= nowMs - PENDING_DEMAND_TTL_MS).length;
    const profile = larkProfile(env);
    const defaultTargetLine = h.target
      ? singleLine(h.target)
      : h.pendingNewSession
        ? `待新开 ${h.pendingNewSession.host === 'codex' ? 'Codex' : 'Antigravity'} 会话${h.pendingNewSession.unrestricted ? '（无沙盒最大权限）' : ''}（下条消息自动创建）`
        : '未设置（发 /to <会话> 设置）';
    const lines = [
      `Room Lark Hub${profile ? ` (${singleLine(profile)})` : ''}`,
      `版本：v${roomVersion}`,
      `默认接单：${defaultTargetLine}`,
      `离机模式：${away ? '🌙 已开启 (on)' : '☀️ 已关闭 (off)'}`,
      `待办模式：${gateMode === 'all' ? '全量审批 (all)' : '仅拍板提问 (questions)'}`,
      `待办审批：${pendingCount} 项 · 待回传任务：${activeDemands} 项`,
      `飞书监听：消息 ${liveWatches} 个 · 会话 ${chatMonitors} 个`
    ];
    await sendBotText(run, h.ownerOpenId, lines.join('\n')).catch(() => {});
    return { handled: 'status', away, gateMode, pendingCount, pendingDemands: activeDemands };
  }

  const clearCmd = /^\/clear(?:\s+(agy|antigravity|codex))?$/i.exec(text);
  if (clearCmd) {
    const hostArg = clearCmd[1] ? clearCmd[1].toLowerCase() : null;
    const runClear = async () => {
      const res = deps.createFreshSession
        ? await deps.createFreshSession({ host: hostArg, hub: h, env, signal: deps.signal, unrestricted: true })
        : await createFreshHubSession({ host: hostArg, hub: h, env, signal: deps.signal, deps, unrestricted: true });
      if (!res?.ok) {
        await sendBotText(run, h.ownerOpenId, `新开会话失败：${singleLine(res?.error || '未知错误')}`).catch(() => {});
        return { handled: 'clear-failed', error: res?.error || 'unknown' };
      }
      const hostLabel = res.host === 'codex' ? 'Codex' : 'Antigravity';
      const permNote = res.unrestricted ? '（无沙盒最大权限）' : '';
      if (res.pending) {
        const dirName = res.cwd ? singleLine(basename(res.cwd) || res.cwd) : '';
        const dirNote = dirName ? `，目录：${dirName}` : '';
        await sendBotText(
          run,
          h.ownerOpenId,
          `已准备新开 ${hostLabel} 会话${permNote}${dirNote}：下一条消息将直接作为新会话首轮发送（发 /to <会话> 可取消）。`
        ).catch(() => {});
        log(`hub: /clear armed lazy ${res.host} session (cwd=${res.cwd || 'default'})`);
        return { handled: 'clear', host: res.host, address: null, target: null, cwd: res.cwd, mode: 'lazy', pending: true, unrestricted: Boolean(res.unrestricted) };
      }
      const suffix = res.target && res.target !== res.address ? ` (${res.address})` : '';
      await sendBotText(run, h.ownerOpenId, `已新开 ${hostLabel} 会话${permNote}并切换为默认接单：${singleLine(res.target || res.address)}${suffix}`).catch(() => {});
      log(`hub: /clear created ${res.address} (${res.mode || 'ok'}) and switched target -> ${res.target}`);
      return { handled: 'clear', host: res.host, address: res.address, target: res.target, mode: res.mode, unrestricted: Boolean(res.unrestricted) };
    };
    if (deps.runAsyncTask) {
      deps.runAsyncTask('clear', runClear);
      return { handled: 'clear-async' };
    }
    return await runClear();
  }

  const usgCmd = /^\/usg(?:\s+(agy|antigravity|codex|all))?$/i.exec(text);
  if (usgCmd) {
    const scope = (usgCmd[1] || 'all').toLowerCase();
    const runUsg = async () => {
      if (deps.queryUsage) {
        const summary = await deps.queryUsage(scope, env, h);
        await sendBotLongText(run, h.ownerOpenId, summary).catch(() => {});
        return { handled: 'usg', scope, mode: 'text' };
      }
      const nowMs = deps.now ? deps.now() : Date.now();
      const entries = await queryUsageEntries(scope, env);
      const card = buildUsageCard(entries, scope, nowMs);
      const cardRes = await sendBotCard(run, h.ownerOpenId, card).catch((error) => ({
        ok: false,
        error: { message: error?.message || String(error) }
      }));
      if (!cardRes.ok) {
        log('hub: /usg card failed, falling back to text: ' + (cardRes.error?.message || cardRes.error?.type || 'unknown'));
        await sendBotLongText(run, h.ownerOpenId, formatUsageEntriesText(entries, nowMs)).catch(() => {});
      }
      return { handled: 'usg', scope, mode: cardRes.ok ? 'card' : 'text' };
    };
    if (deps.runAsyncTask) {
      deps.runAsyncTask('usg', runUsg);
      return { handled: 'usg-async', scope };
    }
    return await runUsg();
  }

  // 1. Check if this message answers a pending approval / question
  const pending = listInterventions({ all: false }, env);
  const custom = parseCustomGateReply(text, event.reply_to, h.cardMessageId, pending);
  if (custom) {
    const decision =
      custom.item.kind === 'approval'
        ? /^(?:允许|同意|通过|批准|放行|可以|好的|好|行|ok|yes|allow|approve|y)(?:$|[\s,，:：。.!！吧啊呀啦呢]|(?:执行|继续|操作|修改|写入|读取|跑|运行|处理))/i.test(custom.text)
          ? 'allow'
          : 'deny'
        : 'answer';
    const resolved = resolveIntervention(
      custom.item.id,
      { decision, answer: custom.text, resolvedBy: event.sender_id },
      env
    );
    if (resolved.changed) {
      log(`hub: custom reply resolved ${custom.item.id} -> ${decision}`);
      if (!resolved.waiterAlive && resolved.item?.session && deps.deliver) {
        await deps.deliver(resolved.item.session, formatResumeNote(resolved.item)).catch(() => {});
      }
      await syncApprovalCard(deps, { lastSummary: `${custom.item.id} 已答复：${custom.text}`, force: true });
      await sendBotText(run, h.ownerOpenId, `已记录 ${custom.item.id} 的答复：${singleLine(custom.text)}`).catch(() => {});
    }
    return { handled: 'gate-reply', gateId: custom.item.id };
  }

  // 2. Otherwise dispatch as a new demand to target Room session.
  // Always try standard Room delivery first so live interactive Antigravity windows receive
  // real-time agentapi wakes (and Codex / Pi / agy:receiver use their native adapters).
  const route = parseDemandRouting(text, h.target);

  // Lazy `/clear`: materialize the new session directly from the user's first real demand
  // so the first prompt is the actual task (preserving title/preview & rename hooks).
  if (!route.explicitTarget && h.pendingNewSession) {
    const pendingSpec = h.pendingNewSession;
    const host = pendingSpec.host;
    const workDir = existingDir(pendingSpec.cwd) || existingDir(h.defaultCwd) || homedir();
    const unrestricted = Boolean(pendingSpec.unrestricted);
    const queueKey = pendingSpec.queueKey || `pending:${host}:${workDir}`;
    const bin =
      host === 'codex'
        ? deps.runCodex || deps.spawnNative
          ? 'injected'
          : findCodexBinary(env)
        : deps.runAgy || deps.spawnNative
          ? 'injected'
          : findAgyBinary(env);
    if (!bin) {
      await sendBotText(run, h.ownerOpenId, `新开 ${host === 'codex' ? 'Codex' : 'Antigravity'} 会话失败：未找到本机 ${host === 'codex' ? 'codex' : 'agy'} 可执行文件。`).catch(() => {});
      return { handled: 'demand-failed', error: 'missing-binary' };
    }

    const nativeLauncher = resolveNativeTerminalMode(host, env, deps);
    if (nativeLauncher) {
      const demandId = event.message_id || randomUUID();
      const prompt =
        host === 'codex'
          ? formatCodexDemandPrompt(route.body, { ...event, message_id: demandId }, { firstTurn: true, native: true })
          : formatAgyDemandPrompt(route.body, { ...event, message_id: demandId }, { firstTurn: true, native: true });
      const hostLabel = host === 'codex' ? 'Codex' : 'Antigravity';
      const title = `${basename(workDir)} · ${host === 'codex' ? 'Codex' : 'agy'}`;
      const spawner = deps.spawnNative || ((opts) => spawnNativeSession(opts, env));
      const extraArgs = unrestricted
        ? host === 'codex'
          ? ['--dangerously-bypass-approvals-and-sandbox']
          : ['--dangerously-skip-permissions']
        : [];
      const launched = await spawner({
        host: host === 'codex' ? 'codex' : 'agy',
        dir: workDir,
        via: nativeLauncher,
        title,
        unrestricted,
        extraArgs,
        focus: false,
        prompt,
        larkDemandId: demandId,
        spawner: null
      }).catch((error) => ({ ok: false, error: error?.message || String(error) }));

      if (launched?.ok) {
        let boundTarget = launched.address || `新 ${hostLabel} 会话`;
        if (launched.address) {
          boundTarget = registerFreshHubPeer(launched.address, workDir, env, 'busy');
          if (unrestricted) recordUnrestrictedSession(launched.address, env);
          updateState(env, (state) => {
            const cur = hubState(state);
            const matchesPending =
              cur.pendingNewSession &&
              cur.pendingNewSession.host === host &&
              (pendingSpec.queueKey ? cur.pendingNewSession.queueKey === pendingSpec.queueKey : true);
            if (matchesPending) {
              cur.target = boundTarget;
              cur.defaultCwd = workDir;
              cur.pendingNewSession = null;
            }
          });
        }
        recordPendingDemand(demandId, boundTarget, env, deps.now ? deps.now() : Date.now(), launched.address || null, {
          spawnId: launched.id,
          host,
          cwd: workDir,
          unrestricted,
          pendingQueueKey: pendingSpec.queueKey || null
        });
        const ack = unrestricted
          ? '[啊？][啊？][啊？]在看了，别叫'
          : `已在 ${launched.launcher || nativeLauncher} 新标签打开原生 ${hostLabel} 会话，完成后自动回复。`;
        await sendBotText(run, h.ownerOpenId, ack).catch(() => {});
        log(`hub: launched native ${launched.launcher || nativeLauncher} ${host} session ${launched.id} for /clear (${workDir})`);
        return {
          handled: 'demand-native-spawn',
          spawnId: launched.id,
          launcher: launched.launcher || nativeLauncher,
          host,
          target: launched.address ? boundTarget : null,
          address: launched.address || null,
          unrestricted,
          createdFresh: true
        };
      }
      log(`hub: native ${nativeLauncher} launch failed (${singleLine(launched?.error || 'unknown')}), falling back to headless`);
    }

    const runLazyTurn = async () => {
      const latestHub = hubState(readState(env));
      const stillPending = Boolean(
        latestHub.pendingNewSession &&
          latestHub.pendingNewSession.host === host &&
          (pendingSpec.queueKey ? latestHub.pendingNewSession.queueKey === pendingSpec.queueKey : true)
      );
      let existingId = null;
      let existingTarget = null;
      let existingAddress = null;
      if (!stillPending && latestHub.target) {
        const latestResolved = resolveHubTarget(latestHub.target, env);
        const prefix = host === 'codex' ? 'codex:' : 'antigravity:';
        if (latestResolved.address?.startsWith(prefix)) {
          existingAddress = latestResolved.address;
          existingId = latestResolved.address.slice(prefix.length);
          existingTarget = latestHub.target;
        }
      }
      const isFirstTurn = !existingId;
      const prompt =
        host === 'codex'
          ? formatCodexDemandPrompt(route.body, event, { firstTurn: isFirstTurn })
          : formatAgyDemandPrompt(route.body, event, { firstTurn: isFirstTurn });
      const label = existingTarget || (host === 'codex' ? '新 Codex 会话' : '新 Antigravity 会话');

      if (host === 'antigravity') {
        let currentPrompt = prompt;
        let currentMsgId = event.message_id;
        let activeConvId = existingId;
        let activeTarget = existingTarget;
        let activeAddress = existingAddress;
        let lastRes = null;
        while (true) {
          log(`hub: ${activeConvId ? 'unrestricted' : 'lazy-clear'} agy turn for ${activeTarget || label} (${activeConvId || 'new'}) on ${currentMsgId}`);
          const res = deps.runAgy
            ? await deps.runAgy({ conversationId: activeConvId, prompt: currentPrompt, cwd: workDir, target: activeTarget, event, unrestricted })
            : await runAgyConversation({ bin, conversationId: activeConvId, prompt: currentPrompt, cwd: workDir, env, signal: deps.signal, unrestricted });
          lastRes = res;
          if (res?.ok && res.conversationId && !activeConvId) {
            activeConvId = String(res.conversationId).toLowerCase();
            activeAddress = 'antigravity:' + activeConvId;
            activeTarget = registerFreshHubPeer(activeAddress, workDir, env, 'registered');
            if (unrestricted) recordUnrestrictedSession(activeAddress, env);
            updateState(env, (state) => {
              const cur = hubState(state);
              const matchesPending =
                cur.pendingNewSession &&
                cur.pendingNewSession.host === 'antigravity' &&
                (pendingSpec.queueKey ? cur.pendingNewSession.queueKey === pendingSpec.queueKey : true);
              if (matchesPending) {
                cur.target = activeTarget;
                cur.defaultCwd = workDir;
                cur.pendingNewSession = null;
              }
            });
            log(`hub: lazy /clear materialized ${activeAddress} -> ${activeTarget}`);
          }
          if (res?.ok && typeof res.response === 'string' && res.response.trim()) {
            const sent = await sendSmartBotReply(
              run,
              h.ownerOpenId,
              res.response,
              { target: activeTarget || label, address: activeAddress, env },
              log
            ).catch((error) => ({
              ok: false,
              error: { message: error?.message || String(error) }
            }));
            if (sent.ok) {
              log(`hub: replied to Lark from agy turn ${activeTarget || label} (${activeConvId || 'new'})`);
            } else {
              log(`hub: failed sending agy reply for ${activeTarget || label}: ${sent.error?.message || sent.error?.type || 'unknown'}`);
            }
          } else {
            const errMsg = singleLine(res?.error || '未知错误');
            log(`hub: agy turn failed for ${activeTarget || label} (${activeConvId || 'new'}): ${errMsg}`);
            await sendBotText(run, h.ownerOpenId, formatHostTurnError(errMsg, { target: activeTarget || label, host: 'antigravity' })).catch(() => {});
          }
          if (!activeConvId || deps.signal?.aborted) break;
          const unconsumed = drainAgyInjects(activeConvId, env, deps.now ? deps.now() : Date.now());
          if (!unconsumed.length) break;
          log(`hub: ${unconsumed.length} unconsumed agy inject(s) for ${activeConvId}, continuing immediately`);
          const mergedBody =
            unconsumed.length === 1
              ? unconsumed[0].body
              : unconsumed.map((item, idx) => `${idx + 1}. ${item.body}`).join('\n\n');
          const nextMsgId = unconsumed.at(-1)?.messageId || currentMsgId;
          currentPrompt = formatAgyDemandPrompt(mergedBody, { message_id: nextMsgId });
          currentMsgId = nextMsgId;
        }
        return lastRes;
      }

      log(`hub: ${existingId ? 'unrestricted' : 'lazy-clear'} codex turn for ${label} (${existingId || 'new'}) on ${event.message_id}`);
      const res = deps.runCodex
        ? await deps.runCodex({ threadId: existingId, prompt, cwd: workDir, target: existingTarget, event, unrestricted })
        : await runCodexConversation({ bin, threadId: existingId, prompt, cwd: workDir, env, signal: deps.signal, unrestricted });
      let activeThreadId = existingId;
      let activeAddress = existingAddress;
      let activeTarget = existingTarget;
      if (res?.ok && res.threadId && !activeThreadId) {
        activeThreadId = String(res.threadId).toLowerCase();
        activeAddress = 'codex:' + activeThreadId;
        activeTarget = registerFreshHubPeer(activeAddress, workDir, env, 'registered');
        if (unrestricted) recordUnrestrictedSession(activeAddress, env);
        updateState(env, (state) => {
          const cur = hubState(state);
          const matchesPending =
            cur.pendingNewSession &&
            cur.pendingNewSession.host === 'codex' &&
            (pendingSpec.queueKey ? cur.pendingNewSession.queueKey === pendingSpec.queueKey : true);
          if (matchesPending) {
            cur.target = activeTarget;
            cur.defaultCwd = workDir;
            cur.pendingNewSession = null;
          }
        });
        log(`hub: lazy /clear materialized ${activeAddress} -> ${activeTarget}`);
      }
      if (res?.ok && typeof res.response === 'string' && res.response.trim()) {
        const sent = await sendSmartBotReply(
          run,
          h.ownerOpenId,
          res.response,
          { target: activeTarget || label, address: activeAddress, env },
          log
        ).catch((error) => ({
          ok: false,
          error: { message: error?.message || String(error) }
        }));
        if (sent.ok) {
          log(`hub: replied to Lark from codex turn ${activeTarget || label} (${activeThreadId || 'new'})`);
        } else {
          log(`hub: failed sending codex reply for ${activeTarget || label}: ${sent.error?.message || sent.error?.type || 'unknown'}`);
        }
      } else {
        const errMsg = singleLine(res?.error || '未知错误');
        log(`hub: codex turn failed for ${activeTarget || label} (${activeThreadId || 'new'}): ${errMsg}`);
        await sendBotText(run, h.ownerOpenId, formatHostTurnError(errMsg, { target: activeTarget || label, host: 'codex' })).catch(() => {});
      }
      return res;
    };

    const scheduler = deps.scheduleTurnJob || deps.scheduleAgyJob;
    const depthFn = deps.turnQueueDepth || deps.agyQueueDepth;
    const hostLabel = host === 'codex' ? 'Codex' : 'Antigravity';
    const resultBase =
      host === 'codex'
        ? { handled: 'demand-codex-fallback', target: null, threadId: null, unrestricted, createdFresh: true }
        : { handled: 'demand-agy-fallback', target: null, conversationId: null, unrestricted, createdFresh: true };
    if (scheduler) {
      const ahead = typeof depthFn === 'function' ? depthFn(queueKey) : 0;
      const ack =
        ahead > 0
          ? `新 ${hostLabel} 会话创建中，已加入队列（前方 ${ahead} 项），完成后自动回复。`
          : unrestricted
            ? '[啊？][啊？][啊？]在看了，别叫'
            : `已用本条需求新开 ${hostLabel} 会话，完成后自动回复。`;
      await sendBotText(run, h.ownerOpenId, ack).catch(() => {});
      const { promise } = scheduler(queueKey, runLazyTurn);
      return { ...resultBase, queuedAhead: ahead, job: promise };
    }
    await sendBotText(
      run,
      h.ownerOpenId,
      unrestricted ? '[啊？][啊？][啊？]在看了，别叫' : `已用本条需求新开 ${hostLabel} 会话，完成后自动回复。`
    ).catch(() => {});
    const turnRes = await runLazyTurn();
    const afterHub = hubState(readState(env));
    return {
      ...resultBase,
      target: afterHub.target,
      ...(host === 'codex'
        ? { threadId: turnRes?.threadId ? String(turnRes.threadId).toLowerCase() : null }
        : { conversationId: turnRes?.conversationId ? String(turnRes.conversationId).toLowerCase() : null }),
      queuedAhead: 0
    };
  }

  if (!route.target) {
    await sendBotText(run, h.ownerOpenId, '尚未配置默认接单会话，请先运行 room lark hub on --to <会话>，或用「#会话别名 需求内容」指定目标。').catch(() => {});
    return { handled: 'no-target' };
  }

  const resolvedTarget = resolveHubTarget(route.target, env);
  if (resolvedTarget.address) {
    try {
      markRemoteSession(resolvedTarget.address, env, undefined, deps.now ? deps.now() : Date.now());
    } catch {}
  }

  const unrestrictedTarget = isUnrestrictedSession(h, resolvedTarget.address);
  const scheduleFallbackJob = async (queueKey, runTurn, resultBase, { unrestricted = false } = {}) => {
    const scheduler = deps.scheduleTurnJob || deps.scheduleAgyJob;
    const depthFn = deps.turnQueueDepth || deps.agyQueueDepth;
    if (scheduler) {
      const ahead = typeof depthFn === 'function' ? depthFn(queueKey) : 0;
      const ack =
        ahead > 0
          ? `${singleLine(route.target)} ${unrestricted ? '正忙' : '窗口离线'}，已加入后台续写队列（前方 ${ahead} 项），完成后自动回复。`
          : unrestricted
            ? '[啊？][啊？][啊？]在看了，别叫'
            : `${singleLine(route.target)} 窗口离线，已转后台自动处理，完成后自动回复。`;
      await sendBotText(run, h.ownerOpenId, ack).catch(() => {});
      const { promise } = scheduler(queueKey, runTurn);
      return { ...resultBase, queuedAhead: ahead, job: promise };
    }
    await sendBotText(
      run,
      h.ownerOpenId,
      unrestricted ? '[啊？][啊？][啊？]在看了，别叫' : `${singleLine(route.target)} 窗口离线，已转后台自动处理，完成后自动回复。`
    ).catch(() => {});
    await runTurn();
    return { ...resultBase, queuedAhead: 0 };
  };

  const targetHost = resolvedTarget.address?.startsWith('codex:')
    ? 'codex'
    : resolvedTarget.address?.startsWith('antigravity:')
      ? 'antigravity'
      : null;
  const nativeLauncher = targetHost ? resolveNativeTerminalMode(targetHost, env, deps) : null;

  let delivery = null;
  let isOfflineWake = false;
  if (!unrestrictedTarget || nativeLauncher) {
    const note = formatDemandNote(route.body, event, larkProfile(env), resolvedTarget.address);
    delivery = normalizeDeliverResult(await deps.deliver(route.target, note));
    isOfflineWake =
      delivery.wake === 'parked' ||
      delivery.wake === 'stored' ||
      delivery.wake === 'failed' ||
      delivery.wake === 'unavailable' ||
      delivery.code === 2;
  }

  // Native terminal resume: if an interactive agy/codex window is offline, open a native terminal tab
  // resuming that exact conversation/thread instead of running a hidden headless subprocess.
  if (isOfflineWake && nativeLauncher && targetHost && resolvedTarget.address) {
    const sessionUuid = resolvedTarget.address.slice((targetHost + ':').length);
    const hasBinary =
      targetHost === 'codex'
        ? Boolean(deps.spawnNative || findCodexBinary(env))
        : Boolean(deps.spawnNative || findAgyBinary(env));
    if (hasBinary && UUID_RE.test(sessionUuid)) {
      const demandId = delivery?.id || event.message_id || randomUUID();
      const cwd = resolvedTarget.cwd || existingDir(h.defaultCwd) || homedir();
      const prompt =
        targetHost === 'codex'
          ? formatCodexDemandPrompt(route.body, { ...event, message_id: demandId }, { native: true })
          : formatAgyDemandPrompt(route.body, { ...event, message_id: demandId }, { native: true });
      const title = `${basename(cwd)} · ${targetHost === 'codex' ? 'Codex' : 'agy'}`;
      const spawner = deps.spawnNative || ((opts) => spawnNativeSession(opts, env));
      const extraArgs = unrestrictedTarget
        ? targetHost === 'codex'
          ? ['--dangerously-bypass-approvals-and-sandbox']
          : ['--dangerously-skip-permissions']
        : [];
      const launched = await spawner({
        host: targetHost === 'codex' ? 'codex' : 'agy',
        dir: cwd,
        via: nativeLauncher,
        title,
        resumeId: sessionUuid,
        unrestricted: unrestrictedTarget,
        extraArgs,
        focus: false,
        prompt,
        larkDemandId: demandId,
        spawner: null
      }).catch((error) => ({ ok: false, error: error?.message || String(error) }));

      if (launched?.ok) {
        if (delivery?.id) markHandledByOfflineFallback(delivery.id, env, targetHost === 'codex' ? 'codex' : 'agy');
        recordPendingDemand(demandId, route.target, env, deps.now ? deps.now() : Date.now(), resolvedTarget.address, {
          spawnId: launched.id,
          host: targetHost,
          cwd,
          unrestricted: unrestrictedTarget
        });
        const ack = unrestrictedTarget
          ? '[啊？][啊？][啊？]在看了，别叫'
          : `${singleLine(route.target)} 窗口离线，已在 ${launched.launcher || nativeLauncher} 新标签原生恢复会话，完成后自动回复。`;
        await sendBotText(run, h.ownerOpenId, ack).catch(() => {});
        log(`hub: resumed offline ${resolvedTarget.address} in native ${launched.launcher || nativeLauncher} (${launched.id})`);
        return {
          handled: 'demand-native-resume',
          spawnId: launched.id,
          launcher: launched.launcher || nativeLauncher,
          host: targetHost,
          target: route.target,
          address: resolvedTarget.address,
          unrestricted: unrestrictedTarget
        };
      }
      log(`hub: native ${nativeLauncher} resume failed (${singleLine(launched?.error || 'unknown')}), falling back to headless`);
    }
  }

  // Headless fallback: when native terminal is disabled/unavailable or headless stubs are injected.
  const useHeadless = (!nativeLauncher && unrestrictedTarget) || isOfflineWake;
  const resolved = useHeadless ? resolvedTarget : { address: null, cwd: null };
  if (useHeadless && resolved.address?.startsWith('antigravity:')) {
    const conversationId = resolved.address.slice('antigravity:'.length);
    const agyBin = deps.runAgy ? 'injected' : findAgyBinary(env);
    if (agyBin) {
      if (delivery?.id) markHandledByOfflineFallback(delivery.id, env, 'agy');
      const depthFn = deps.turnQueueDepth || deps.agyQueueDepth;
      const busyDepth = typeof depthFn === 'function' ? depthFn(conversationId) : 0;
      if (busyDepth > 0) {
        const sanitizedBody = clipUtf8Bytes(neutralizeWakeBody(route.body), DEMAND_BYTES);
        enqueueAgyInject(conversationId, { messageId: event.message_id, body: sanitizedBody }, env, deps.now ? deps.now() : Date.now());
        log(`hub: injected message ${event.message_id} into active agy turn for ${route.target} (${conversationId})`);
        await sendBotText(run, h.ownerOpenId, `已插入 ${singleLine(route.target)} 当前任务，处理中。`).catch(() => {});
        return {
          handled: 'demand-agy-injected',
          target: route.target,
          conversationId,
          unrestricted: unrestrictedTarget,
          injected: true
        };
      }
      const initialPrompt = formatAgyDemandPrompt(route.body, event);
      const cwd = resolved.cwd || existingDir(h.defaultCwd) || homedir();
      const runTurn = async () => {
        let currentPrompt = initialPrompt;
        let currentMsgId = event.message_id;
        let lastRes = null;
        while (true) {
          log(`hub: ${unrestrictedTarget ? 'unrestricted' : 'offline'} agy turn for ${route.target} (${conversationId}) on ${currentMsgId}`);
          const res = deps.runAgy
            ? await deps.runAgy({ conversationId, prompt: currentPrompt, cwd, target: route.target, event, unrestricted: unrestrictedTarget })
            : await runAgyConversation({ bin: agyBin, conversationId, prompt: currentPrompt, cwd, env, signal: deps.signal, unrestricted: unrestrictedTarget });
          lastRes = res;
          if (res?.ok && typeof res.response === 'string' && res.response.trim()) {
            const sent = await sendSmartBotReply(
              run,
              h.ownerOpenId,
              res.response,
              { target: route.target, address: resolved.address, env },
              log
            ).catch((error) => ({
              ok: false,
              error: { message: error?.message || String(error) }
            }));
            if (sent.ok) {
              log(`hub: replied to Lark from agy turn ${route.target} (${conversationId})`);
            } else {
              log(`hub: failed sending agy reply for ${route.target}: ${sent.error?.message || sent.error?.type || 'unknown'}`);
            }
          } else {
            const errMsg = singleLine(res?.error || '未知错误');
            log(`hub: agy turn failed for ${route.target} (${conversationId}): ${errMsg}`);
            await sendBotText(run, h.ownerOpenId, formatHostTurnError(errMsg, { target: route.target, host: 'antigravity' })).catch(() => {});
          }
          if (deps.signal?.aborted) break;
          const unconsumed = drainAgyInjects(conversationId, env, deps.now ? deps.now() : Date.now());
          if (!unconsumed.length) break;
          log(`hub: ${unconsumed.length} unconsumed agy inject(s) for ${conversationId}, continuing immediately`);
          const mergedBody =
            unconsumed.length === 1
              ? unconsumed[0].body
              : unconsumed.map((item, idx) => `${idx + 1}. ${item.body}`).join('\n\n');
          const nextMsgId = unconsumed.at(-1)?.messageId || currentMsgId;
          currentPrompt = formatAgyDemandPrompt(mergedBody, { message_id: nextMsgId });
          currentMsgId = nextMsgId;
        }
        return lastRes;
      };
      return scheduleFallbackJob(
        conversationId,
        runTurn,
        {
          handled: 'demand-agy-fallback',
          target: route.target,
          conversationId,
          unrestricted: unrestrictedTarget
        },
        { unrestricted: unrestrictedTarget }
      );
    }
  }

  if (useHeadless && resolved.address?.startsWith('codex:')) {
    const threadId = resolved.address.slice('codex:'.length);
    const codexBin = deps.runCodex ? 'injected' : findCodexBinary(env);
    if (codexBin) {
      if (delivery?.id) markHandledByOfflineFallback(delivery.id, env, 'codex');
      const prompt = formatCodexDemandPrompt(route.body, event);
      const cwd = resolved.cwd || existingDir(h.defaultCwd) || homedir();
      const runTurn = async () => {
        log(`hub: ${unrestrictedTarget ? 'unrestricted' : 'offline'} codex turn for ${route.target} (${threadId}) on ${event.message_id}`);
        const res = deps.runCodex
          ? await deps.runCodex({ threadId, prompt, cwd, target: route.target, event, unrestricted: unrestrictedTarget })
          : await runCodexConversation({ bin: codexBin, threadId, prompt, cwd, env, signal: deps.signal, unrestricted: unrestrictedTarget });
        if (res?.ok && typeof res.response === 'string' && res.response.trim()) {
          const sent = await sendSmartBotReply(
            run,
            h.ownerOpenId,
            res.response,
            { target: route.target, address: resolved.address, env },
            log
          ).catch((error) => ({
            ok: false,
            error: { message: error?.message || String(error) }
          }));
          if (sent.ok) {
            log(`hub: replied to Lark from codex turn ${route.target} (${threadId})`);
          } else {
            log(`hub: failed sending codex reply for ${route.target}: ${sent.error?.message || sent.error?.type || 'unknown'}`);
          }
        } else {
          const errMsg = singleLine(res?.error || '未知错误');
          log(`hub: codex turn failed for ${route.target} (${threadId}): ${errMsg}`);
          await sendBotText(run, h.ownerOpenId, formatHostTurnError(errMsg, { target: route.target, host: 'codex' })).catch(() => {});
        }
        return res;
      };
      return scheduleFallbackJob(
        resolved.address,
        runTurn,
        {
          handled: 'demand-codex-fallback',
          target: route.target,
          threadId,
          unrestricted: unrestrictedTarget
        },
        { unrestricted: unrestrictedTarget }
      );
    }
  }

  if (!delivery) {
    const note = formatDemandNote(route.body, event, larkProfile(env), resolvedTarget.address);
    delivery = normalizeDeliverResult(await deps.deliver(route.target, note));
  }

  if (delivery.code === 0 || delivery.code === 2) {
    if (delivery.id) {
      recordPendingDemand(delivery.id, route.target, env, deps.now ? deps.now() : Date.now(), resolvedTarget.address);
    }
    await sendBotText(run, h.ownerOpenId, demandAckText(route.target, delivery.code, delivery.wake)).catch(() => {});
    log(`hub: dispatched demand ${event.message_id} -> ${route.target} (exit ${delivery.code}, wake ${String(delivery.wake ?? 'unknown')})`);
    return { handled: 'demand', target: route.target, code: delivery.code, wake: delivery.wake, id: delivery.id };
  }
  if (delivery.code === 3) {
    if (delivery.id) {
      recordPendingDemand(delivery.id, route.target, env, deps.now ? deps.now() : Date.now(), resolvedTarget.address);
    }
    await sendBotText(
      run,
      h.ownerOpenId,
      `发往 ${singleLine(route.target)} 的消息已保存但投递结果未知（退出码 3），请先用 room who / room inbox 核查，勿重复发送。`
    ).catch(() => {});
    log(`hub: demand ${event.message_id} -> ${route.target} stored with unknown wake (exit 3)`);
    return { handled: 'demand-unknown', target: route.target, code: 3, wake: 'unknown', id: delivery.id };
  }
  await sendBotText(run, h.ownerOpenId, `派发给 ${singleLine(route.target)} 失败（退出码 ${String(delivery.code)}），请检查 room who。`).catch(() => {});
  log(`hub: failed demand ${event.message_id} -> ${route.target} (exit ${String(delivery.code)})`);
  return { handled: 'demand-failed', target: route.target, code: delivery.code };
}

export function startHubController(deps) {
  const { bin, env, run, deliver, log = () => {} } = deps;
  const profile = larkProfile(env);
  const childEnv = larkChildEnv(bin, env);
  let stopped = false;
  const children = new Set();
  const retryTimers = new Set();
  const agyAbort = new AbortController();
  const agyQueues = new Map();
  const rolloutCache = new Map();
  let hubRoom = null;
  const getHubDb = () => {
    if (stopped) return null;
    if (!hubRoom) {
      try {
        hubRoom = new Room(`bridge:${LARK_SENDER}`, env?.ROOM_HOME);
      } catch {
        hubRoom = null;
      }
    }
    return hubRoom?.catalog.db || null;
  };

  // Serialize card & event mutations so patch/send never race
  let queue = Promise.resolve();
  const enqueue = (fn) => {
    queue = queue.then(fn, fn).catch((error) => log('hub error: ' + String(error?.message || error)));
    return queue;
  };

  // Run headless agy / codex turns in a detached per-session serial queue so card actions and approvals never deadlock
  const scheduleTurnJob = (sessionKey, fn) => {
    const slot = agyQueues.get(sessionKey) || { tail: Promise.resolve(), pending: 0 };
    const ahead = slot.pending;
    slot.pending += 1;
    const runNext = async () => {
      try {
        if (stopped) return { ok: false, error: '守护进程已停止' };
        return await fn();
      } catch (error) {
        log('hub turn job error: ' + String(error?.message || error));
        return { ok: false, error: String(error?.message || error) };
      } finally {
        slot.pending = Math.max(0, slot.pending - 1);
        if (slot.pending === 0 && agyQueues.get(sessionKey) === slot) {
          agyQueues.delete(sessionKey);
        }
      }
    };
    const promise = slot.tail.then(runNext, runNext);
    slot.tail = promise;
    agyQueues.set(sessionKey, slot);
    return { ahead, promise };
  };

  function spawnConsumer(eventKey, onEvent, attempt = 0) {
    if (stopped) return;
    const args = [
      ...(profile ? ['--profile', profile] : []),
      'event',
      'consume',
      eventKey,
      '--as',
      'bot'
    ];
    const child = spawn(bin, args, { env: childEnv, stdio: ['pipe', 'pipe', 'pipe'] });
    children.add(child);
    let currentAttempt = attempt;

    const rlOut = createInterface({ input: child.stdout });
    rlOut.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith('{')) return;
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        return;
      }
      enqueue(() => onEvent(parsed));
    });

    const rlErr = createInterface({ input: child.stderr });
    rlErr.on('line', (line) => {
      const text = line.trim();
      if (!text) return;
      if (text.includes('ready event_key=')) {
        currentAttempt = 0;
        log(`hub: ${eventKey} connected`);
      } else if (/error|failed|failed_precondition|disconnected/i.test(text)) {
        log(`hub: ${eventKey} stderr: ${singleLine(text).slice(0, 240)}`);
      }
    });

    let exited = false;
    const onExit = (reason) => {
      if (exited) return;
      exited = true;
      children.delete(child);
      rlOut.close();
      rlErr.close();
      if (stopped) return;
      const delayMs = Math.min(30_000, 2000 * Math.pow(2, Math.min(currentAttempt, 4)));
      log(`hub: ${eventKey} ${reason}, reconnecting in ${delayMs}ms`);
      const timer = setTimeout(() => {
        retryTimers.delete(timer);
        spawnConsumer(eventKey, onEvent, currentAttempt + 1);
      }, delayMs);
      retryTimers.add(timer);
    };

    child.on('close', (code, signal) => {
      onExit(`exited (code=${String(code)}, signal=${String(signal)})`);
    });

    child.on('error', (error) => {
      onExit(`spawn error: ${String(error?.message || error)}`);
    });
  }

  const turnQueueDepth = (sessionKey) => agyQueues.get(sessionKey)?.pending ?? 0;
  const runAsyncTask = (label, fn) => {
    void Promise.resolve()
      .then(fn)
      .catch((error) => log(`hub async ${label} error: ${singleLine(error?.message || String(error))}`));
  };

  const handlerDeps = {
    env,
    run,
    deliver,
    log,
    getHubDb,
    rolloutCache,
    scheduleTurnJob,
    turnQueueDepth,
    scheduleAgyJob: scheduleTurnJob,
    agyQueueDepth: turnQueueDepth,
    runAsyncTask,
    signal: agyAbort.signal
  };
  spawnConsumer('im.message.receive_v1', (ev) => handleBotMessage(ev, handlerDeps));
  spawnConsumer('card.action.trigger', (ev) => handleCardAction(ev, handlerDeps));

  let syncInFlight = false;
  const periodicSync = async () => {
    try {
      await syncApprovalCard(handlerDeps);
      await syncHubReplies(handlerDeps);
    } finally {
      syncInFlight = false;
    }
  };
  const scheduleSync = () => {
    if (stopped || syncInFlight) return;
    syncInFlight = true;
    enqueue(periodicSync);
  };

  // Initial sync + periodic check for new room_interventions & Room replies
  scheduleSync();
  const syncTimer = setInterval(scheduleSync, SYNC_INTERVAL_MS);

  return {
    stop() {
      stopped = true;
      agyAbort.abort();
      clearInterval(syncTimer);
      for (const t of retryTimers) clearTimeout(t);
      retryTimers.clear();
      for (const child of children) {
        try {
          child.stdin?.end();
          child.kill('SIGTERM');
          const killTimer = setTimeout(() => {
            try {
              if (child.exitCode === null) child.kill('SIGKILL');
            } catch {}
          }, 2000);
          killTimer.unref?.();
        } catch {}
      }
      children.clear();
      rolloutCache.clear();
      try {
        hubRoom?.close();
      } catch {}
      hubRoom = null;
    }
  };
}
