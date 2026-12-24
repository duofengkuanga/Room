import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline';
import { neutralizeWakeBody } from '../../lib/delivery.mjs';
import { listInterventions, normalizeGateId, resolveIntervention } from '../../lib/gate.mjs';
import { singleLine } from '../../lib/terminal-output.mjs';
import {
  clipUtf8Bytes,
  larkChildEnv,
  larkProfile,
  parseLarkJson,
  readState,
  updateState
} from './lark.mjs';

const HANDLED_HUB_KEEP = 500;
const CARD_ROLLOVER_MS = 13 * 86_400_000;
const MAX_CARD_ITEMS = 10;
const SYNC_INTERVAL_MS = 1000;
const DEMAND_BYTES = 3000;

export function emptyHub() {
  return {
    enabled: false,
    ownerOpenId: null,
    target: null,
    chatId: null,
    cardMessageId: null,
    cardCreatedAt: 0,
    cardFingerprint: '',
    handledEvents: []
  };
}

export function hubState(state) {
  const raw = state?.hub && typeof state.hub === 'object' ? state.hub : {};
  const h = { ...emptyHub(), ...raw, handledEvents: Array.isArray(raw.handledEvents) ? raw.handledEvents : [] };
  if (state && typeof state === 'object') state.hub = h;
  return h;
}

export function configureHub(patch, env = process.env) {
  return updateState(env, (state) => {
    const h = hubState(state);
    Object.assign(h, patch);
    if (h.handledEvents.length > HANDLED_HUB_KEEP) {
      h.handledEvents = h.handledEvents.slice(-HANDLED_HUB_KEEP);
    }
    return { ...h };
  });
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

export function fingerprintItems(items) {
  const payload = items.map((i) => [i.id, i.kind, i.host, i.project, i.title, i.detail, i.options, i.status]);
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 16);
}

export async function syncApprovalCard(deps, options = {}) {
  const { env, run, now = () => Date.now(), log = () => {} } = deps;
  const h = hubState(readState(env));
  if (!h.enabled || !h.ownerOpenId) return { action: 'disabled' };

  const items = listInterventions({ all: false }, env);
  const profile = larkProfile(env);

  if (items.length === 0) {
    if (!h.cardMessageId) return { action: 'idle' };
    const cleared = buildApprovalCard([], { profile, lastSummary: options.lastSummary });
    const patchRes = parseLarkJson(
      await run([
        'im',
        'messages',
        'patch',
        '--as',
        'bot',
        '--params',
        JSON.stringify({ message_id: h.cardMessageId }),
        '--data',
        JSON.stringify({ content: JSON.stringify(cleared) }),
        '--format',
        'json'
      ])
    );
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
    const patchRes = parseLarkJson(
      await run([
        'im',
        'messages',
        'patch',
        '--as',
        'bot',
        '--params',
        JSON.stringify({ message_id: h.cardMessageId }),
        '--data',
        JSON.stringify({ content: JSON.stringify(card) }),
        '--format',
        'json'
      ])
    );
    if (patchRes.ok) {
      configureHub({ cardFingerprint: fp }, env);
      return { action: 'patched', messageId: h.cardMessageId, count: items.length };
    }
    log('hub: patch active card failed, sending fresh card: ' + (patchRes.error?.message || patchRes.error?.type));
  } else if (h.cardMessageId) {
    // Roll over active card older than 13 days before Feishu's 14-day patch limit
    const migrated = buildApprovalCard([], { profile, migrated: true });
    await run([
      'im',
      'messages',
      'patch',
      '--as',
      'bot',
      '--params',
      JSON.stringify({ message_id: h.cardMessageId }),
      '--data',
      JSON.stringify({ content: JSON.stringify(migrated) }),
      '--format',
      'json'
    ]).catch(() => {});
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

function formatDemandNote(body, event, profile) {
  const pFlag = profile ? ' --profile ' + singleLine(profile) : '';
  const content = clipUtf8Bytes(neutralizeWakeBody(body), DEMAND_BYTES);
  return [
    `[飞书 Bot 新需求] 本人通过个人指挥台发来指令（消息 ${singleLine(event.message_id)}）`,
    `完成后汇报给飞书请运行：room lark${pFlag} send -- --as bot --user-id ${singleLine(event.sender_id)} --text '…'`,
    '中途如需用户决策或提问，请运行：room gate request --kind question --title "…" --options "选项A,选项B" --wait',
    '',
    '以下为飞书发来的需求正文：',
    ...content.split('\n').map((line) => '> ' + line)
  ].join('\n');
}

async function sendBotText(run, userId, text) {
  const textArgs = text.startsWith('@') || text === '-' ? ['--content', JSON.stringify({ text })] : ['--text', text];
  return parseLarkJson(await run(['im', '+messages-send', '--as', 'bot', '--user-id', userId, ...textArgs, '--format', 'json']));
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

  // 1. Check if this message answers a pending approval / question
  const pending = listInterventions({ all: false }, env);
  const custom = parseCustomGateReply(text, event.reply_to, h.cardMessageId, pending);
  if (custom) {
    const decision =
      custom.item.kind === 'approval'
        ? /^(?:允许|同意|通过|ok|yes|allow|y)$/i.test(custom.text)
          ? 'allow'
          : /^(?:拒绝|不同意|取消|no|deny|n)$/i.test(custom.text)
            ? 'deny'
            : 'answer'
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

  // 2. Otherwise dispatch as a new demand to target Room session
  const route = parseDemandRouting(text, h.target);
  if (!route.target) {
    await sendBotText(run, h.ownerOpenId, '尚未配置默认接单会话，请先运行 room lark hub on --to <会话>，或用「#会话别名 需求内容」指定目标。').catch(() => {});
    return { handled: 'no-target' };
  }

  const note = formatDemandNote(route.body, event, larkProfile(env));
  const code = await deps.deliver(route.target, note);
  if (code === 0 || code === 2) {
    const suffix = code === 2 ? '（已存入收件箱，待目标会话读取）' : '（已通知目标会话）';
    await sendBotText(run, h.ownerOpenId, `已派发给 ${singleLine(route.target)}${suffix}`).catch(() => {});
    log(`hub: dispatched demand ${event.message_id} -> ${route.target} (exit ${code})`);
    return { handled: 'demand', target: route.target, code };
  }
  await sendBotText(run, h.ownerOpenId, `派发给 ${singleLine(route.target)} 失败（退出码 ${String(code)}），请检查 room who。`).catch(() => {});
  log(`hub: failed demand ${event.message_id} -> ${route.target} (exit ${String(code)})`);
  return { handled: 'demand-failed', target: route.target, code };
}

export function startHubController(deps) {
  const { bin, env, run, deliver, log = () => {} } = deps;
  const profile = larkProfile(env);
  const childEnv = larkChildEnv(bin, env);
  let stopped = false;
  const children = new Set();
  const retryTimers = new Set();

  // Serialize card & event mutations so patch/send never race
  let queue = Promise.resolve();
  const enqueue = (fn) => {
    queue = queue.then(fn, fn).catch((error) => log('hub error: ' + String(error?.message || error)));
    return queue;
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

    child.on('close', (code, signal) => {
      children.delete(child);
      rlOut.close();
      rlErr.close();
      if (stopped) return;
      const delayMs = Math.min(30_000, 2000 * Math.pow(2, Math.min(currentAttempt, 4)));
      log(`hub: ${eventKey} exited (code=${String(code)}, signal=${String(signal)}), reconnecting in ${delayMs}ms`);
      const timer = setTimeout(() => {
        retryTimers.delete(timer);
        spawnConsumer(eventKey, onEvent, currentAttempt + 1);
      }, delayMs);
      retryTimers.add(timer);
    });

    child.on('error', (error) => {
      log(`hub: ${eventKey} spawn error: ${String(error?.message || error)}`);
    });
  }

  const handlerDeps = { env, run, deliver, log };
  spawnConsumer('im.message.receive_v1', (ev) => handleBotMessage(ev, handlerDeps));
  spawnConsumer('card.action.trigger', (ev) => handleCardAction(ev, handlerDeps));

  // Initial sync + periodic check for new room_interventions
  enqueue(() => syncApprovalCard(handlerDeps));
  const syncTimer = setInterval(() => {
    if (!stopped) enqueue(() => syncApprovalCard(handlerDeps));
  }, SYNC_INTERVAL_MS);

  return {
    stop() {
      stopped = true;
      clearInterval(syncTimer);
      for (const t of retryTimers) clearTimeout(t);
      retryTimers.clear();
      for (const child of children) {
        try {
          child.stdin?.end();
          child.kill('SIGTERM');
        } catch {}
      }
      children.clear();
    }
  };
}
