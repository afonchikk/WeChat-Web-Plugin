/*
 * background.js — хранит сообщения без повторов, журнал прочитанных чатов
 * и уже обработанные упоминания. Отправляет данные локальному приёмнику
 * (http://127.0.0.1:8765): /save пишет файлы, /reply возвращает текст автоответа.
 * В wx.qq.com этот скрипт запросов не делает и ключи не хранит.
 */
'use strict';

(function loadShared() {
  if (globalThis.WeChatMentions) return;
  if (typeof importScripts === 'function') {
    importScripts('mentions.js');
    return;
  }
  if (typeof require === 'function') require('./mentions.js');
})();

const RECEIVER = 'http://127.0.0.1:8765';
const STORE_KEY = 'wxStore';
const SETTINGS_KEY = 'wxSettings';
const HANDLED_KEY = 'wxHandled';
const MAX_MESSAGES = 20000;
const MAX_READS = 500;
const MAX_HANDLED = 8000;

let queue = Promise.resolve();

function emptyStore() {
  return {
    version: 2,
    account: '',
    messages: {},
    order: [],
    chatSeq: {},
    chatList: [],
    chatListUpdatedAt: null,
    openChat: null,
    lastCaptureAt: null,
    dirty: false,
    chatReads: [],
    lastSweep: null,
    delivery: { lastOkAt: null, lastError: null, lastAttemptAt: null }
  };
}

function defaultSettings() {
  return {
    autoReply: true,
    replyToAtAll: false,
    extraNames: [],
    replyCooldownMs: 10000,
    maxRepliesPerMinute: 6
  };
}

function emptyBag() {
  return {
    handled: {},
    recent: [],
    botTexts: [],
    seededChats: [],
    retryAfter: {},
    lastSentAtByChat: {},
    recentSendTimes: []
  };
}

async function loadStore() {
  const r = await chrome.storage.local.get(STORE_KEY);
  const store = Object.assign(emptyStore(), r[STORE_KEY] || {});
  store.chatReads = store.chatReads || [];
  store.messages = store.messages || {};
  store.order = store.order || [];
  store.delivery = Object.assign(emptyStore().delivery, store.delivery || {});
  return store;
}

async function saveStore(store) {
  await chrome.storage.local.set({ [STORE_KEY]: store });
}

async function loadSettings() {
  const r = await chrome.storage.local.get(SETTINGS_KEY);
  const s = Object.assign(defaultSettings(), r[SETTINGS_KEY] || {});
  s.extraNames = (s.extraNames || []).map((n) => String(n || '').trim()).filter(Boolean).slice(0, 20);
  s.autoReply = s.autoReply !== false;
  s.replyToAtAll = s.replyToAtAll === true;
  return s;
}

async function saveSettings(patch) {
  const next = Object.assign(await loadSettings(), patch || {});
  next.extraNames = (next.extraNames || []).map((n) => String(n || '').trim()).filter(Boolean).slice(0, 20);
  await chrome.storage.local.set({ [SETTINGS_KEY]: next });
  return next;
}

async function loadBag() {
  const r = await chrome.storage.local.get(HANDLED_KEY);
  const b = Object.assign(emptyBag(), r[HANDLED_KEY] || {});
  b.handled = b.handled || {};
  b.recent = b.recent || [];
  b.botTexts = b.botTexts || [];
  b.seededChats = b.seededChats || [];
  b.retryAfter = b.retryAfter || {};
  b.lastSentAtByChat = b.lastSentAtByChat || {};
  b.recentSendTimes = b.recentSendTimes || [];
  return b;
}

async function saveBag(bag) {
  const ids = Object.keys(bag.handled);
  if (ids.length > MAX_HANDLED) {
    ids.sort((a, b) => String((bag.handled[a] || {}).at || '').localeCompare(String((bag.handled[b] || {}).at || '')));
    ids.slice(0, ids.length - MAX_HANDLED).forEach((id) => { delete bag.handled[id]; });
  }
  bag.recent = (bag.recent || []).slice(0, 30);
  bag.botTexts = (bag.botTexts || []).slice(-100);
  const now = Date.now();
  bag.recentSendTimes = (bag.recentSendTimes || []).filter((t) => t > now - 60000);
  await chrome.storage.local.set({ [HANDLED_KEY]: bag });
}

function hash(str) {
  let h1 = 0x811c9dc5, h2 = 0x01000193;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    h1 ^= c; h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ c, 0x5bd1e995) >>> 0;
  }
  return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
}

function fallbackKey(m, occ) {
  return 'h:' + hash([m.chat, m.direction, m.sender, m.timeLabel, m.type, m.text, occ].join('\u0001'));
}

function mergeSnapshot(store, snap) {
  const now = snap.capturedAt || new Date().toISOString();
  let added = 0;
  if (snap.selfName) store.account = snap.selfName;
  store.lastCaptureAt = now;

  if (Array.isArray(snap.chatList) && snap.chatList.length) {
    store.chatList = snap.chatList;
    store.chatListUpdatedAt = now;
    store.dirty = true;
  }
  if (snap.chat) store.openChat = snap.chat.name || null;

  const msgs = snap.messages || [];
  const occCount = {};
  const keys = msgs.map((m) => {
    if (m.msgId) return 'id:' + m.msgId;
    const base = [m.chat, m.direction, m.sender, m.timeLabel, m.type, m.text].join('\u0001');
    const occ = occCount[base] || 0;
    occCount[base] = occ + 1;
    return fallbackKey(m, occ);
  });

  msgs.forEach((m, i) => {
    const key = keys[i];
    const existing = store.messages[key];
    if (existing) {
      if (existing.text !== m.text || existing.type !== m.type) {
        existing.text = m.text;
        existing.type = m.type;
        existing.updatedAt = now;
        store.dirty = true;
      }
      if (!existing.timeLabel && m.timeLabel) existing.timeLabel = m.timeLabel;
      if (m.bot) existing.bot = true;
      existing.lastSeenAt = now;
      return;
    }
    store.messages[key] = Object.assign({}, m, { key, firstSeenAt: now, lastSeenAt: now });
    let pos = -1;
    for (let j = i + 1; j < keys.length && pos < 0; j++) {
      const idx = store.order.indexOf(keys[j]);
      if (idx >= 0 && store.messages[keys[j]].chat === m.chat) pos = idx;
    }
    if (pos < 0) {
      for (let j = i - 1; j >= 0 && pos < 0; j--) {
        const idx = store.order.indexOf(keys[j]);
        if (idx >= 0 && store.messages[keys[j]].chat === m.chat) pos = idx + 1;
      }
    }
    if (pos < 0) store.order.push(key); else store.order.splice(pos, 0, key);
    added += 1;
    store.dirty = true;
  });

  while (store.order.length > MAX_MESSAGES) {
    const k = store.order.shift();
    delete store.messages[k];
  }
  renumber(store);
  return added;
}

function renumber(store) {
  const seq = {};
  for (const k of store.order) {
    const m = store.messages[k];
    if (!m) continue;
    seq[m.chat] = (seq[m.chat] || 0) + 1;
    m.seq = seq[m.chat];
  }
  store.chatSeq = seq;
}

function recentContext(store, chat, limit) {
  const rows = [];
  for (const k of store.order) {
    const m = store.messages[k];
    if (!m || m.chat !== chat) continue;
    rows.push({
      sender: m.sender || '',
      direction: m.direction,
      text: String(m.text || '').slice(0, 300),
      timeLabel: m.timeLabel || '',
      type: m.type || ''
    });
  }
  return rows.slice(-limit);
}

async function requestReply(body) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 18000);
  try {
    const res = await fetch(RECEIVER + '/reply', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: ctrl.signal
    });
    if (!res.ok) return null;
    const data = await res.json();
    const text = data && String(data.text || '').trim();
    if (!text) return null;
    return { text: text.slice(0, 500), source: data.source || '' };
  } catch (e) {
    return null;
  } finally {
    clearTimeout(t);
  }
}

async function planReplies(store, snap) {
  const M = globalThis.WeChatMentions;
  const chatName = snap.chat && snap.chat.name;
  if (!M || !chatName) return [];
  const settings = await loadSettings();
  const bag = await loadBag();
  const selfName = snap.selfName || store.account || '';
  const botTexts = bag.botTexts.filter((b) => b.chat === chatName).map((b) => b.text);
  const seedOpts = { selfName, extraNames: settings.extraNames, botTexts };
  const seen = M.mentionCandidatesForSeed(snap.messages || [], seedOpts);
  const nowIso = new Date().toISOString();
  if (bag.seededChats.indexOf(chatName) === -1) {
    if (snap.chatReady === false) return [];
    seen.forEach((c) => {
      if (!bag.handled[c.id]) {
        bag.handled[c.id] = {
          status: 'seeded', at: nowIso, chat: c.chat, sender: c.sender || '',
          mentionText: c.text || '', ok: false
        };
      }
    });
    bag.seededChats.push(chatName);
    await saveBag(bag);
    return [];
  }
  if (!settings.autoReply) return [];
  const actionable = M.mentionCandidates(snap.messages || [], {
    selfName, extraNames: settings.extraNames, replyToAtAll: settings.replyToAtAll, botTexts
  }).filter((c) => {
    if (bag.handled[c.id]) return false;
    if ((bag.retryAfter[c.id] || 0) > Date.now()) return false;
    return true;
  }).slice(0, 3);

  const replies = [];
  const nowMs = Date.now();
  for (const c of actionable) {
    if (!M.allowSend(nowMs, bag.lastSentAtByChat[c.chat], bag.recentSendTimes, settings.replyCooldownMs, settings.maxRepliesPerMinute)) {
      bag.retryAfter[c.id] = nowMs + (settings.replyCooldownMs || 10000);
      continue;
    }
    const got = await requestReply({
      selfName,
      chat: c.chat,
      isGroup: !!c.isGroup,
      sender: c.sender || '',
      text: c.text || '',
      context: recentContext(store, c.chat, 12)
    });
    if (!got) {
      bag.retryAfter[c.id] = Date.now() + 20000;
      continue;
    }
    bag.handled[c.id] = {
      status: 'sending', at: nowIso, chat: c.chat, sender: c.sender || '',
      mentionText: c.text || '', replyText: got.text, source: got.source || '', ok: false
    };
    bag.lastSentAtByChat[c.chat] = Date.now();
    bag.recentSendTimes = (bag.recentSendTimes || []).filter((t) => t > Date.now() - 60000).concat([Date.now()]);
    replies.push({
      id: c.id,
      chat: c.chat,
      username: (snap.chat && snap.chat.name === c.chat) ? (snap.chat.username || '') : (c.chatUsername || ''),
      text: got.text,
      sender: c.sender || '',
      mentionText: c.text || '',
      isGroup: !!c.isGroup,
      source: got.source || ''
    });
  }
  await saveBag(bag);
  return replies;
}

function exportPayload(store, bag) {
  const byChat = {};
  for (const k of store.order) {
    const m = store.messages[k];
    if (!m) continue;
    (byChat[m.chat] = byChat[m.chat] || []).push({
      seq: m.seq,
      msgId: m.msgId,
      direction: m.direction,
      sender: m.sender,
      timeLabel: m.timeLabel,
      type: m.type,
      text: m.text,
      isGroup: m.isGroup,
      firstSeenAt: m.firstSeenAt,
      updatedAt: m.updatedAt || null
    });
  }
  for (const c of Object.keys(byChat)) byChat[c].sort((a, b) => a.seq - b.seq);
  return {
    source: 'wx.qq.com',
    exportedAt: new Date().toISOString(),
    account: store.account,
    openChat: store.openChat,
    lastCaptureAt: store.lastCaptureAt,
    chatListUpdatedAt: store.chatListUpdatedAt,
    chatList: store.chatList,
    messageCount: store.order.length,
    chats: byChat,
    chatReads: store.chatReads || [],
    lastSweep: store.lastSweep || null,
    autoReplies: (bag && bag.recent) || []
  };
}

async function deliver(store, force) {
  if (!store.dirty && !force) return { skipped: true };
  store.delivery.lastAttemptAt = new Date().toISOString();
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 5000);
    const bag = await loadBag();
    const res = await fetch(RECEIVER + '/save', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(exportPayload(store, bag)),
      signal: ctrl.signal
    });
    clearTimeout(t);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    store.dirty = false;
    store.delivery.lastOkAt = new Date().toISOString();
    store.delivery.lastError = null;
    return { ok: true };
  } catch (e) {
    store.delivery.lastError = 'Локальный приёмник недоступен: ' + String(e && e.message || e);
    return { ok: false, error: store.delivery.lastError };
  }
}

function enqueue(fn) {
  const p = queue.then(fn, fn);
  queue = p.catch(() => {});
  return p;
}

async function handleSnapshot(snap) {
  const store = await loadStore();
  const added = mergeSnapshot(store, snap);
  let replies = [];
  try { replies = await planReplies(store, snap); }
  catch (e) { replies = []; }
  const d = await deliver(store, false);
  await saveStore(store);
  return { ok: true, added, total: store.order.length, delivery: d, replies };
}

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (!msg || !msg.type) return;
  if (sender.tab && sender.url && !sender.url.startsWith('https://wx.qq.com/')) return;

  if (msg.type === 'wx-snapshot') {
    enqueue(() => handleSnapshot(msg.snapshot)).then(reply, (e) => reply({ ok: false, error: String(e), replies: [] }));
    return true;
  }
  if (msg.type === 'wx-chat-read') {
    enqueue(async () => {
      const store = await loadStore();
      store.chatReads = store.chatReads || [];
      store.chatReads.push(msg.entry || {});
      if (store.chatReads.length > MAX_READS) store.chatReads = store.chatReads.slice(-MAX_READS);
      store.dirty = true;
      await deliver(store, false);
      await saveStore(store);
      return { ok: true };
    }).then(reply, (e) => reply({ ok: false, error: String(e) }));
    return true;
  }
  if (msg.type === 'wx-sweep-done') {
    enqueue(async () => {
      const store = await loadStore();
      store.lastSweep = msg.sweep || null;
      store.dirty = true;
      await deliver(store, false);
      await saveStore(store);
      return { ok: true };
    }).then(reply, (e) => reply({ ok: false, error: String(e) }));
    return true;
  }
  if (msg.type === 'wx-reply-result') {
    enqueue(async () => {
      const bag = await loadBag();
      const id = msg.mentionId;
      if (!id) return { ok: false };
      if (msg.retry) {
        delete bag.handled[id];
        bag.retryAfter[id] = Date.now() + 5000;
        await saveBag(bag);
        return { ok: true, retry: true };
      }
      const prev = bag.handled[id] || {};
      const rec = {
        id,
        status: msg.ok ? 'sent' : 'failed',
        at: new Date().toISOString(),
        chat: msg.chat || prev.chat || '',
        sender: msg.sender || prev.sender || '',
        mentionText: msg.mentionText || prev.mentionText || '',
        replyText: msg.replyText || prev.replyText || '',
        source: prev.source || '',
        ok: !!msg.ok,
        error: msg.error || null
      };
      bag.handled[id] = rec;
      bag.recent = [rec].concat((bag.recent || []).filter((r) => r.id !== id)).slice(0, 30);
      if (msg.ok && rec.replyText) {
        bag.botTexts.push({ chat: rec.chat, text: rec.replyText });
      }
      await saveBag(bag);
      const store = await loadStore();
      store.dirty = true;
      await deliver(store, false);
      await saveStore(store);
      return { ok: true };
    }).then(reply, (e) => reply({ ok: false, error: String(e) }));
    return true;
  }
  if (msg.type === 'wx-get-export') {
    enqueue(async () => {
      const store = await loadStore();
      const bag = await loadBag();
      const settings = await loadSettings();
      return { ok: true, payload: exportPayload(store, bag), delivery: store.delivery, dirty: store.dirty, settings };
    }).then(reply, (e) => reply({ ok: false, error: String(e) }));
    return true;
  }
  if (msg.type === 'wx-get-settings') {
    enqueue(async () => ({ ok: true, settings: await loadSettings() })).then(reply, (e) => reply({ ok: false, error: String(e) }));
    return true;
  }
  if (msg.type === 'wx-set-settings') {
    enqueue(async () => ({ ok: true, settings: await saveSettings(msg.settings || {}) })).then(reply, (e) => reply({ ok: false, error: String(e) }));
    return true;
  }
  if (msg.type === 'wx-deliver-now') {
    enqueue(async () => {
      const store = await loadStore();
      const d = await deliver(store, true);
      await saveStore(store);
      return { ok: d.ok !== false, delivery: store.delivery, total: store.order.length };
    }).then(reply, (e) => reply({ ok: false, error: String(e) }));
    return true;
  }
  if (msg.type === 'wx-clear') {
    enqueue(async () => {
      const prev = await loadStore();
      const fresh = emptyStore();
      fresh.account = prev.account;
      await saveStore(fresh);
      return { ok: true };
    }).then(reply, (e) => reply({ ok: false, error: String(e) }));
    return true;
  }
});

chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create('wx-retry', { periodInMinutes: 1 });
});
chrome.runtime.onStartup.addListener(() => {
  chrome.alarms.create('wx-retry', { periodInMinutes: 1 });
});
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name !== 'wx-retry') return;
  enqueue(async () => {
    const store = await loadStore();
    if (store.dirty) {
      await deliver(store, false);
      await saveStore(store);
    }
  });
});
