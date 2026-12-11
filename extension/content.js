/*
 * content.js — следит за изменениями страницы wx.qq.com и передаёт прочитанное
 * в фоновый скрипт расширения. Ничего не нажимает, не открывает чаты сам,
 * не вводит и не отправляет сообщения.
 */
(function () {
  'use strict';
  if (location.hostname !== 'wx.qq.com') return;

  const X = globalThis.WeChatExtract;
  const DEBOUNCE_MS = 800;
  let timer = null;
  let lastSent = '';
  const state = { lastScanAt: null, lastSentAt: null, lastError: null, scans: 0 };

  function scan(reason) {
    state.scans += 1;
    state.lastScanAt = new Date().toISOString();
    if (!X.isLoggedIn(document)) {
      return { loggedIn: false, reason };
    }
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
      chatList
    };
  }

  function send(snapshot) {
    const key = JSON.stringify([snapshot.chat, snapshot.messages, snapshot.chatList]);
    if (key === lastSent) return;
    lastSent = key;
    try {
      chrome.runtime.sendMessage({ type: 'wx-snapshot', snapshot }, (resp) => {
        const err = chrome.runtime.lastError;
        if (err) {
          state.lastError = err.message;
          lastSent = '';
          return;
        }
        state.lastSentAt = new Date().toISOString();
        if (resp && resp.ok === false) state.lastError = resp.error || 'unknown';
      });
    } catch (e) {
      state.lastError = String(e && e.message || e);
      lastSent = '';
    }
  }

  function schedule(reason) {
    clearTimeout(timer);
    timer = setTimeout(() => {
      try {
        const s = scan(reason);
        if (s.loggedIn) send(s);
      } catch (e) {
        state.lastError = String(e && e.message || e);
      }
    }, DEBOUNCE_MS);
  }

  const observer = new MutationObserver((mutations) => {
    // Реагируем только на изменения в списке чатов или в области переписки
    for (const mu of mutations) {
      const t = mu.target.nodeType === 1 ? mu.target : mu.target.parentElement;
      if (!t) continue;
      if (t.closest && (t.closest('#chatArea') || t.closest('#J_NavChatScrollBody') ||
          t.closest('.chat_list') || t.querySelector && (t.querySelector('#chatArea') || t.querySelector('.chat_list')))) {
        schedule('mutation');
        return;
      }
    }
  });

  function start() {
    observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
    schedule('load');
    // Редкая подстраховка на случай, если изменение не попало в наблюдатель
    setInterval(() => schedule('interval'), 30000);
  }

  chrome.runtime.onMessage.addListener((msg, sender, reply) => {
    if (!msg || !msg.type) return;
    if (msg.type === 'wx-scan-now') {
      const s = scan('manual');
      if (s.loggedIn) { lastSent = ''; send(s); }
      reply({ ok: true, snapshot: s, state });
      return true;
    }
    if (msg.type === 'wx-status') {
      const chat = X.getOpenChat(document);
      reply({ ok: true, loggedIn: X.isLoggedIn(document), chat, selfName: X.getSelfName(document), state });
      return true;
    }
  });

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start);
  } else {
    start();
  }
})();
