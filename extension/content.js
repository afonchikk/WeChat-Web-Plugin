/*
 * content.js — читает wx.qq.com, по очереди открывает чаты из списка и,
 * если включён автоответ, отправляет текст ответа в поле ввода того же чата.
 *
 * Кроме автоответа на упоминание ничего не отправляется. Переключение чатов
 * нужно, чтобы прочитать переписку; после прохода открывается тот чат,
 * который был открыт до него. Cookies, localStorage и ключи не читаются.
 *
 * Скорость переключения: switchDelayMs (по умолчанию 1,8 с) перед каждым
 * кликом по чужому чату. Первый полный проход — через несколько секунд после
 * загрузки, дальше раз в несколько минут и точечно, если в списке чатов
 * изменилось превью или счётчик непрочитанных.
 */
(function () {
  'use strict';
  if (location.hostname !== 'wx.qq.com') return;

  const X = globalThis.WeChatExtract;
  const M = globalThis.WeChatMentions || {
    BOT_MARK: '\u200b\u2060\u200b',
    isBotText: function () { return false; },
    stripBot: function (s) { return s; }
  };
  const cfg = Object.assign({
    debounceMs: 800,
    switchDelayMs: 1800,
    settleMs: 700,
    waitForChatMs: 4000,
    pollMs: 40,
    scrollStepMs: 280,
    initialSweepDelayMs: 2500,
    resweepMs: 4 * 60 * 1000,
    incrementalDelayMs: 8000,
    autoSweep: true
  }, globalThis.__WX_TEST_CONFIG || {});

  let timer = null;
  let incrTimer = null;
  let lastSent = '';
  let sweeping = false;
  let sweepPromise = null;
  let userAbort = false;
  let ourClick = false;
  let lock = Promise.resolve();
  let lastListSig = '';
  const state = {
    lastScanAt: null, lastSentAt: null, lastError: null, scans: 0,
    sweeping: false, lastSweep: null
  };

  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  function waitFor(fn, ms) {
    const start = Date.now();
    return new Promise((resolve) => {
      const tick = () => {
        let ok = false;
        try { ok = !!fn(); } catch (e) { ok = false; }
        if (ok) return resolve(true);
        if (Date.now() - start >= ms) return resolve(false);
        setTimeout(tick, cfg.pollMs);
      };
      tick();
    });
  }

  function locked(fn) {
    const run = lock.then(() => fn());
    lock = run.catch(() => {});
    return run;
  }

  function chatReady() {
    const area = X.queryFirst(document, X.SELECTORS.chatBody) || X.queryFirst(document, X.SELECTORS.chatArea);
    if (!area) return false;
    const nodes = area.querySelectorAll('.message, p.message_system, .message_empty');
    for (const n of nodes) {
      if (n.closest && n.closest('#prerender')) continue;
      return true;
    }
    return false;
  }

  function scan(reason) {
    state.scans += 1;
    state.lastScanAt = new Date().toISOString();
    if (!X.isLoggedIn(document)) return { loggedIn: false, reason };
    const m = X.extractMessages(document);
    const chatList = X.extractChatList(document);
    return {
      loggedIn: true,
      reason,
      capturedAt: state.lastScanAt,
      pageUrl: location.origin + location.pathname,
      selfName: m.selfName,
      chat: m.chat,
      messages: m.messages,
      chatList,
      // false — переписка ещё не дорисовалась: такой снимок нельзя считать
      // «первым просмотром», иначе старые упоминания получат ответ.
      chatReady: chatReady()
    };
  }

  function snapshotKey(snapshot) {
    return JSON.stringify([snapshot.chat, snapshot.messages, snapshot.chatList]);
  }

  function postSnapshot(snapshot, opts) {
    opts = opts || {};
    if (!opts.force) {
      const key = snapshotKey(snapshot);
      if (key === lastSent) return Promise.resolve({ ok: true, deduped: true, replies: [] });
      lastSent = key;
    } else {
      lastSent = snapshotKey(snapshot);
    }
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage({ type: 'wx-snapshot', snapshot }, (resp) => {
          const err = chrome.runtime.lastError;
          if (err) {
            state.lastError = err.message;
            lastSent = '';
            resolve({ ok: false, error: err.message, replies: [] });
            return;
          }
          state.lastSentAt = new Date().toISOString();
          if (resp && resp.ok === false) state.lastError = resp.error || 'unknown';
          resolve(resp || { ok: false, replies: [] });
        });
      } catch (e) {
        state.lastError = String(e && e.message || e);
        lastSent = '';
        resolve({ ok: false, error: state.lastError, replies: [] });
      }
    });
  }

  function reportRead(entry) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage({ type: 'wx-chat-read', entry }, () => {
          void chrome.runtime.lastError;
          resolve();
        });
      } catch (e) { resolve(); }
    });
  }

  function reportReply(r, ok, error, retry) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage({
          type: 'wx-reply-result',
          mentionId: r.id,
          chat: r.chat,
          sender: r.sender,
          mentionText: r.mentionText,
          replyText: r.text,
          ok: !!ok,
          error: error || null,
          retry: !!retry
        }, () => {
          void chrome.runtime.lastError;
          resolve();
        });
      } catch (e) { resolve(); }
    });
  }

  function composerOccupied(edit) {
    const t = (edit.textContent || '').replace(/[\u200b\u2060]/g, '').trim();
    return t.length > 0;
  }

  // Живой wx.qq.com отправляет текст из модели Angular, а не из DOM.
  // Если angular на странице есть, вызываем тот же sendTextMessage, что и кнопка.
  // Иначе вставляем текст в contenteditable и нажимаем «发送».
  function tryAngularSend(edit, text) {
    const ang = window.angular;
    if (!ang || typeof ang.element !== 'function') return false;
    let scope;
    try { scope = ang.element(edit).scope(); } catch (e) { return false; }
    if (!scope || typeof scope.$apply !== 'function' || typeof scope.sendTextMessage !== 'function') return false;
    try {
      scope.$apply(() => {
        scope.editAreaCtn = text;
        scope.sendTextMessage();
      });
      return true;
    } catch (e) {
      return false;
    }
  }

  async function typeAndSend(text) {
    const edit = X.queryFirst(document, X.SELECTORS.editArea);
    const btn = X.queryFirst(document, X.SELECTORS.sendButton);
    if (!edit || !btn) return { ok: false, error: 'no-composer' };
    if (composerOccupied(edit)) return { ok: false, error: 'composer-busy', retry: true };
    const payload = text + M.BOT_MARK;
    if (tryAngularSend(edit, payload)) {
      await sleep(30);
      return { ok: true };
    }
    try { edit.focus(); } catch (e) { /* jsdom может не уметь focus */ }
    let inserted = false;
    try {
      const sel = window.getSelection && window.getSelection();
      if (sel && document.createRange) {
        const range = document.createRange();
        range.selectNodeContents(edit);
        sel.removeAllRanges();
        sel.addRange(range);
      }
      if (document.execCommand) inserted = document.execCommand('insertText', false, payload);
    } catch (e) { inserted = false; }
    const probe = text.slice(0, Math.min(12, text.length));
    if (!inserted || (edit.textContent || '').indexOf(probe) === -1) {
      edit.textContent = payload;
      try {
        edit.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: payload }));
      } catch (e) {
        edit.dispatchEvent(new Event('input', { bubbles: true }));
      }
      edit.dispatchEvent(new KeyboardEvent('keyup', { key: 'Unidentified', bubbles: true }));
    }
    ourClick = true;
    try { btn.click(); } finally { ourClick = false; }
    await sleep(40);
    if ((edit.textContent || '').indexOf(probe) !== -1) {
      edit.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true
      }));
      await sleep(30);
    }
    if ((edit.textContent || '').indexOf(probe) !== -1) {
      return { ok: false, error: 'send-not-accepted' };
    }
    return { ok: true };
  }

  async function sendReplies(replies) {
    if (!replies || !replies.length) return;
    const home = X.getOpenChat(document);
    let moved = false;
    for (const r of replies) {
      if (userAbort) {
        await reportReply(r, false, 'aborted', true);
        continue;
      }
      const target = { name: r.chat, username: r.username || '' };
      if (!X.sameChat(X.getOpenChat(document), target)) {
        const opened = await openChat(target);
        if (!opened.ok) {
          await reportReply(r, false, opened.error || 'not-opened', opened.error === 'composer-busy' || opened.error === 'aborted');
          continue;
        }
        moved = true;
      }
      const sent = await typeAndSend(r.text);
      await reportReply(r, sent.ok, sent.error, !!sent.retry);
      if (sent.ok) {
        // Забрать только что отправленное сообщение в хранилище, пока чат открыт.
        const snap = scan('reply');
        if (snap.loggedIn) await postSnapshot(snap, { force: true });
      }
    }
    if (moved && !sweeping && !userAbort && home.open) {
      await openChat({ name: home.name, username: home.username || '' });
    }
  }

  async function findChatItem(target) {
    const hit = () => X.listChatItems(document).find((it) => X.sameChat(it, target));
    let found = hit();
    if (found) return found;
    const scroller = X.queryFirst(document, X.SELECTORS.chatListScroll);
    if (!scroller) return null;
    const height = scroller.scrollHeight || 0;
    const view = scroller.clientHeight || 0;
    if (height <= view + 4) return null;
    const start = scroller.scrollTop || 0;
    try { scroller.scrollTop = 0; } catch (e) { return null; }
    let last = -1;
    for (let i = 0; i < 30; i++) {
      await sleep(cfg.scrollStepMs);
      found = hit();
      if (found) return found;
      const top = scroller.scrollTop || 0;
      const max = (scroller.scrollHeight || 0) - (scroller.clientHeight || 0);
      if (top >= max - 2 || top === last) break;
      last = top;
      try { scroller.scrollTop = top + Math.max(160, (view || 200) * 0.75); } catch (e) { break; }
    }
    try { scroller.scrollTop = start; } catch (e) { /* оставить как есть */ }
    return hit();
  }

  async function openChat(target) {
    const cur = X.getOpenChat(document);
    if (X.sameChat(cur, target)) return { ok: true, already: true };
    await sleep(cfg.switchDelayMs);
    if (userAbort) return { ok: false, error: 'aborted' };
    const item = await findChatItem(target);
    if (!item) return { ok: false, error: 'not-found' };
    if (item.el.scrollIntoView) {
      try { item.el.scrollIntoView({ block: 'nearest' }); } catch (e) { /* jsdom */ }
    }
    ourClick = true;
    try { item.el.click(); } finally { ourClick = false; }
    const ok = await waitFor(() => userAbort || X.sameChat(X.getOpenChat(document), target), cfg.waitForChatMs);
    if (userAbort) return { ok: false, error: 'aborted' };
    if (!ok) return { ok: false, error: 'timeout' };
    await sleep(cfg.settleMs);
    return { ok: true };
  }

  async function collectTargets() {
    const map = new Map();
    const take = () => {
      X.listChatItems(document).forEach((it) => {
        if (!map.has(it.key)) map.set(it.key, { name: it.name, username: it.username || '' });
      });
    };
    const scroller = X.queryFirst(document, X.SELECTORS.chatListScroll);
    take();
    if (!scroller) return [...map.values()];
    const height = scroller.scrollHeight || 0;
    const view = scroller.clientHeight || 0;
    if (height <= view + 4) return [...map.values()];
    const start = scroller.scrollTop || 0;
    try { scroller.scrollTop = 0; } catch (e) { return [...map.values()]; }
    let last = -1;
    for (let i = 0; i < 30; i++) {
      take();
      const top = scroller.scrollTop || 0;
      const max = (scroller.scrollHeight || 0) - (scroller.clientHeight || 0);
      if (top >= max - 2 || top === last) break;
      last = top;
      try { scroller.scrollTop = top + Math.max(160, (view || 200) * 0.75); }
      catch (e) { break; }
      await sleep(cfg.scrollStepMs);
    }
    take();
    try { scroller.scrollTop = start; } catch (e) { /* ignore */ }
    return [...map.values()];
  }

  function listSignature(list) {
    return (list || []).map((c) => [c.name, c.preview, c.unread, c.time].join('\u0001')).join('\n');
  }

  function changedChats(list) {
    const sig = listSignature(list);
    if (!lastListSig) {
      lastListSig = sig;
      return [];
    }
    if (sig === lastListSig) return [];
    const prev = new Map();
    lastListSig.split('\n').filter(Boolean).forEach((line) => {
      const parts = line.split('\u0001');
      prev.set(parts[0], { preview: parts[1], unread: parts[2], time: parts[3] });
    });
    lastListSig = sig;
    const changed = [];
    (list || []).forEach((c) => {
      const p = prev.get(c.name);
      if (!c.active && (!p || p.preview !== c.preview || p.unread !== c.unread || p.time !== c.time)) {
        changed.push({ name: c.name, username: c.username || '' });
      }
    });
    return changed;
  }

  function scheduleIncremental(chats) {
    if (!cfg.autoSweep || !chats || !chats.length) return;
    clearTimeout(incrTimer);
    incrTimer = setTimeout(() => { sweep('incremental', chats); }, cfg.incrementalDelayMs);
  }

  async function readOne(target, sweepId, reason) {
    const opened = await openChat(target);
    const readAt = new Date().toISOString();
    if (!opened.ok) {
      const entry = {
        sweepId, reason, name: target.name, username: target.username || '',
        readAt, messageCount: 0, newMessages: 0, status: opened.error || 'error'
      };
      await reportRead(entry);
      return entry;
    }
    if (!chatReady()) await waitFor(() => chatReady(), 1200);
    const snap = scan('sweep');
    if (!snap.loggedIn || !X.sameChat(snap.chat, target)) {
      const entry = {
        sweepId, reason, name: target.name, username: target.username || '',
        readAt, messageCount: 0, newMessages: 0, status: 'mismatch'
      };
      await reportRead(entry);
      return entry;
    }
    const resp = await postSnapshot(snap, { force: true });
    if (resp && resp.replies && resp.replies.length) await sendReplies(resp.replies);
    const entry = {
      sweepId, reason, name: target.name, username: target.username || '',
      readAt, messageCount: (snap.messages || []).length,
      newMessages: resp && resp.added || 0,
      status: snap.chatReady === false ? 'not-ready' : 'ok'
    };
    await reportRead(entry);
    return entry;
  }

  async function runSweep(reason, only) {
    if (!X.isLoggedIn(document)) return { ok: false, error: 'logged-out' };
    sweeping = true;
    state.sweeping = true;
    userAbort = false;
    const sweepId = 's' + Date.now();
    const startedAt = new Date().toISOString();
    const home = X.getOpenChat(document);
    const entries = [];
    try {
      let targets;
      if (only && only.length) {
        targets = only.map((t) => ({ name: t.name, username: t.username || '' })).filter((t) => t.name);
      } else {
        const all = await collectTargets();
        const seen = new Set();
        targets = [];
        const add = (t) => {
          if (!t || !t.name) return;
          const key = (t.username ? 'u:' + t.username : 'name:' + t.name);
          if (seen.has(key)) return;
          seen.add(key);
          targets.push({ name: t.name, username: t.username || '' });
        };
        if (home.open) add(home);
        all.forEach(add);
      }
      for (const target of targets) {
        if (userAbort) {
          const entry = {
            sweepId, reason, name: target.name, username: target.username || '',
            readAt: new Date().toISOString(), messageCount: 0, newMessages: 0, status: 'skipped'
          };
          entries.push(entry);
          await reportRead(entry);
          continue;
        }
        entries.push(await readOne(target, sweepId, reason));
      }
      let restored = null;
      if (!userAbort && home.open && !X.sameChat(X.getOpenChat(document), home)) {
        const back = await openChat({ name: home.name, username: home.username || '' });
        restored = back.ok ? 'restored' : (back.error || 'restore-failed');
        const entry = {
          sweepId, reason, name: home.name, username: home.username || '',
          readAt: new Date().toISOString(), messageCount: 0, newMessages: 0, status: restored
        };
        entries.push(entry);
        await reportRead(entry);
        if (back.ok) {
          const snap = scan('sweep-restore');
          if (snap.loggedIn) await postSnapshot(snap, { force: true });
        }
      }
      const finishedAt = new Date().toISOString();
      const summary = {
        id: sweepId, reason, startedAt, finishedAt,
        restoredChat: home.name || null,
        aborted: userAbort,
        status: userAbort ? 'aborted' : 'done',
        chats: entries
      };
      state.lastSweep = summary;
      try {
        chrome.runtime.sendMessage({ type: 'wx-sweep-done', sweep: summary }, () => { void chrome.runtime.lastError; });
      } catch (e) { /* отчёт по каждому чату уже ушёл в wx-chat-read */ }
      const list = X.extractChatList(document);
      lastListSig = listSignature(list);
      return summary;
    } catch (e) {
      state.lastError = String(e && e.message || e);
      return { ok: false, error: state.lastError, chats: entries };
    } finally {
      sweeping = false;
      state.sweeping = false;
    }
  }

  function sweep(reason, only) {
    if (sweepPromise) return sweepPromise;
    sweepPromise = locked(() => runSweep(reason, only)).finally(() => { sweepPromise = null; });
    return sweepPromise;
  }

  async function runScan(reason) {
    if (sweeping) return;
    try {
      const s = scan(reason);
      if (!s.loggedIn) return;
      const changed = changedChats(s.chatList);
      const resp = await postSnapshot(s, { force: reason === 'manual' });
      if (resp && resp.replies && resp.replies.length && !sweeping) {
        await locked(() => sendReplies(resp.replies));
      }
      if (changed.length) scheduleIncremental(changed);
    } catch (e) {
      state.lastError = String(e && e.message || e);
    }
  }

  function schedule(reason) {
    clearTimeout(timer);
    timer = setTimeout(() => { runScan(reason); }, cfg.debounceMs);
  }

  const observer = new MutationObserver((mutations) => {
    if (sweeping) return;
    for (const mu of mutations) {
      const t = mu.target.nodeType === 1 ? mu.target : mu.target.parentElement;
      if (!t) continue;
      if (t.closest && (t.closest('#chatArea') || t.closest('#J_NavChatScrollBody') ||
          t.closest('.chat_list') || (t.querySelector && (t.querySelector('#chatArea') || t.querySelector('.chat_list'))))) {
        schedule('mutation');
        return;
      }
    }
  });

  document.addEventListener('click', (e) => {
    if (ourClick || !sweeping) return;
    const el = e.target && e.target.closest && e.target.closest(X.SELECTORS.chatItem[0]);
    if (el) userAbort = true;
  }, true);

  function start() {
    observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
    schedule('load');
    setInterval(() => schedule('interval'), 30000);
    if (cfg.autoSweep) {
      setTimeout(() => { sweep('auto'); }, cfg.initialSweepDelayMs);
      if (cfg.resweepMs > 0) setInterval(() => { sweep('interval'); }, cfg.resweepMs);
    }
  }

  chrome.runtime.onMessage.addListener((msg, sender, reply) => {
    if (!msg || !msg.type) return;
    if (msg.type === 'wx-scan-now') {
      runScan('manual').then(() => {
        reply({ ok: true, snapshot: scan('manual-status'), state });
      }, (e) => reply({ ok: false, error: String(e) }));
      return true;
    }
    if (msg.type === 'wx-sweep-now') {
      sweep('manual').then((report) => reply({ ok: true, report, state }), (e) => reply({ ok: false, error: String(e) }));
      return true;
    }
    if (msg.type === 'wx-status') {
      const chat = X.getOpenChat(document);
      reply({
        ok: true,
        loggedIn: X.isLoggedIn(document),
        chat,
        selfName: X.getSelfName(document),
        state
      });
      return true;
    }
  });

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start);
  } else {
    start();
  }
})();
