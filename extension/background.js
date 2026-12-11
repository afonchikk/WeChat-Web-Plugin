/*
 * background.js — хранит сообщения без повторов и отправляет их локальному
 * приёмнику на этом компьютере (http://127.0.0.1:8765), который пишет файлы.
 * В WeChat ничего не отправляет и запросов к wx.qq.com не делает.
 */
'use strict';

const RECEIVER = 'http://127.0.0.1:8765';
const STORE_KEY = 'wxStore';
const MAX_MESSAGES = 20000;

let queue = Promise.resolve();

function emptyStore() {
  return {
    version: 1,
    account: '',
    messages: {},      // key -> message
    order: [],         // keys in first-seen order
    chatSeq: {},       // chat -> last seq
    chatList: [],
    chatListUpdatedAt: null,
    openChat: null,
    lastCaptureAt: null,
    dirty: false,
    delivery: { lastOkAt: null, lastError: null, lastAttemptAt: null }
  };
}

async function loadStore() {
  const r = await chrome.storage.local.get(STORE_KEY);
  return Object.assign(emptyStore(), r[STORE_KEY] || {});
}

async function saveStore(store) {
  await chrome.storage.local.set({ [STORE_KEY]: store });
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
      // Обновляем текст, если он изменился (например, сообщение отозвали)
      if (existing.text !== m.text || existing.type !== m.type) {
        existing.text = m.text;
        existing.type = m.type;
        existing.updatedAt = now;
        store.dirty = true;
      }
      if (!existing.timeLabel && m.timeLabel) existing.timeLabel = m.timeLabel;
      existing.lastSeenAt = now;
      return;
    }
    store.messages[key] = Object.assign({}, m, { key, firstSeenAt: now, lastSeenAt: now });
    // Ставим новое сообщение рядом с уже известными соседями из этого же снимка,
    // чтобы подгруженная сверху история не оказывалась в конце.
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

function exportPayload(store) {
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
    chats: byChat
  };
}

async function deliver(store, force) {
  if (!store.dirty && !force) return { skipped: true };
  store.delivery.lastAttemptAt = new Date().toISOString();
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 5000);
    const res = await fetch(RECEIVER + '/save', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(exportPayload(store)),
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
  const d = await deliver(store, false);
  await saveStore(store);
  return { ok: true, added, total: store.order.length, delivery: d };
}

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (!msg || !msg.type) return;
  // Принимаем данные только со страниц wx.qq.com или из окна расширения
  if (sender.tab && sender.url && !sender.url.startsWith('https://wx.qq.com/')) return;

  if (msg.type === 'wx-snapshot') {
    enqueue(() => handleSnapshot(msg.snapshot)).then(reply, (e) => reply({ ok: false, error: String(e) }));
    return true;
  }
  if (msg.type === 'wx-get-export') {
    enqueue(async () => {
      const store = await loadStore();
      return { ok: true, payload: exportPayload(store), delivery: store.delivery, dirty: store.dirty };
    }).then(reply, (e) => reply({ ok: false, error: String(e) }));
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
      await saveStore(emptyStore());
      return { ok: true };
    }).then(reply, (e) => reply({ ok: false, error: String(e) }));
    return true;
  }
});

// Повторная доставка, если локальный приёмник был выключен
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
