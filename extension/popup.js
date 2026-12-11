'use strict';

const $ = (id) => document.getElementById(id);

function fmtTime(iso) {
  if (!iso) return '';
  try { return new Date(iso).toLocaleString('ru-RU', { timeZone: 'Asia/Shanghai' }) + ' (UTC+8)'; } catch (e) { return iso; }
}

async function activeTab() {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  return tabs[0];
}

function renderExport(payload, delivery) {
  $('count').textContent = 'Сохранено сообщений: ' + (payload.messageCount || 0) +
    ', чатов в списке: ' + ((payload.chatList || []).length);
  if (delivery) {
    if (delivery.lastError) {
      $('delivery').innerHTML = '<span class="err"></span>';
      $('delivery').firstChild.textContent = delivery.lastError + '. Запустите local_receiver.py или скачайте JSON.';
    } else if (delivery.lastOkAt) {
      $('delivery').innerHTML = '<span class="ok"></span>';
      $('delivery').firstChild.textContent = 'Файл на компьютере обновлён: ' + fmtTime(delivery.lastOkAt);
    } else {
      $('delivery').textContent = 'Файл на компьютере ещё не записан.';
    }
  }
  const lines = [];
  const chats = payload.chats || {};
  const names = payload.openChat && chats[payload.openChat] ? [payload.openChat] : Object.keys(chats);
  for (const c of names) {
    lines.push('— ' + c + ' —');
    for (const m of chats[c]) {
      const who = m.direction === 'outgoing' ? 'я' : (m.direction === 'system' ? 'система' : m.sender);
      lines.push('[' + (m.timeLabel || '?') + '] ' + who + ': ' + m.text);
    }
  }
  $('preview').textContent = lines.join('\n');
}

async function refresh() {
  const tab = await activeTab();
  if (tab && tab.url && tab.url.startsWith('https://wx.qq.com/')) {
    try {
      const st = await chrome.tabs.sendMessage(tab.id, { type: 'wx-status' });
      $('page').textContent = st && st.loggedIn
        ? 'Страница: wx.qq.com, вход выполнен' + (st.selfName ? ' (' + st.selfName + ')' : '')
        : 'Страница: wx.qq.com, вход не выполнен';
      $('chat').textContent = st && st.chat && st.chat.open ? 'Открытый чат: ' + st.chat.name : 'Открытый чат: не выбран';
    } catch (e) {
      $('page').textContent = 'Страница: wx.qq.com, скрипт ещё не загружен (обновите вкладку)';
    }
  } else {
    $('page').textContent = 'Откройте вкладку https://wx.qq.com/';
  }
  const r = await chrome.runtime.sendMessage({ type: 'wx-get-export' });
  if (r && r.ok) renderExport(r.payload, r.delivery);
}

$('scan').addEventListener('click', async () => {
  const tab = await activeTab();
  if (tab && tab.url && tab.url.startsWith('https://wx.qq.com/')) {
    try { await chrome.tabs.sendMessage(tab.id, { type: 'wx-scan-now' }); } catch (e) {}
  }
  setTimeout(refresh, 600);
});

$('save').addEventListener('click', async () => {
  const tab = await activeTab();
  if (tab && tab.url && tab.url.startsWith('https://wx.qq.com/')) {
    try { await chrome.tabs.sendMessage(tab.id, { type: 'wx-scan-now' }); } catch (e) {}
  }
  await new Promise((r) => setTimeout(r, 600));
  await chrome.runtime.sendMessage({ type: 'wx-deliver-now' });
  refresh();
});

$('download').addEventListener('click', async () => {
  const r = await chrome.runtime.sendMessage({ type: 'wx-get-export' });
  if (!r || !r.ok) return;
  const blob = new Blob([JSON.stringify(r.payload, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  a.download = 'wechat-messages-' + d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '-' + pad(d.getHours()) + pad(d.getMinutes()) + '.json';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
});

refresh();
