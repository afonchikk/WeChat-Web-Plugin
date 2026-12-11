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

function clip(s, n) {
  s = String(s || '').replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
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
  const sweep = payload.lastSweep;
  if (sweep && sweep.finishedAt) {
    const chats = sweep.chats || [];
    const ok = chats.filter((c) => c.status === 'ok').length;
    const bad = chats.filter((c) => c.status && c.status !== 'ok' && c.status !== 'restored').length;
    $('sweep').textContent = 'Последний проход: ' + fmtTime(sweep.finishedAt) +
      ', прочитано: ' + ok + (bad ? ', с ошибкой: ' + bad : '') +
      (sweep.restoredChat ? ', возвращён чат «' + sweep.restoredChat + '»' : '');
  } else {
    $('sweep').textContent = 'Полный проход по чатам ещё не завершался.';
  }
  const replies = payload.autoReplies || [];
  if (!replies.length) {
    $('replies').textContent = 'Пока нет.';
  } else {
    $('replies').textContent = replies.slice(0, 8).map((r) => {
      const mark = r.ok ? 'отправлен' : (r.status || 'не отправлен');
      return fmtTime(r.at) + ' [' + mark + '] ' + (r.chat || '') + '\n  ' +
        clip(r.sender, 40) + ': ' + clip(r.mentionText, 80) + '\n  → ' + clip(r.replyText, 120) +
        (r.error ? '\n  ошибка: ' + r.error : '');
    }).join('\n');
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

function applySettings(settings) {
  settings = settings || {};
  $('autoReply').checked = settings.autoReply !== false;
  $('replyToAtAll').checked = settings.replyToAtAll === true;
  $('extraNames').value = (settings.extraNames || []).join(', ');
  $('replyHint').textContent = $('autoReply').checked
    ? 'Автоответ включён. Текст готовит локальный приёмник.'
    : 'Автоответ выключен. Сообщения по-прежнему читаются.';
}

async function saveSettings() {
  const extra = $('extraNames').value.split(/[,;\n]/).map((s) => s.trim()).filter(Boolean);
  const r = await chrome.runtime.sendMessage({
    type: 'wx-set-settings',
    settings: {
      autoReply: $('autoReply').checked,
      replyToAtAll: $('replyToAtAll').checked,
      extraNames: extra
    }
  });
  if (r && r.settings) applySettings(r.settings);
}

async function refresh() {
  const tab = await activeTab();
  if (tab && tab.url && tab.url.startsWith('https://wx.qq.com/')) {
    try {
      const st = await chrome.tabs.sendMessage(tab.id, { type: 'wx-status' });
      $('page').textContent = st && st.loggedIn
        ? 'Страница: wx.qq.com, вход выполнен' + (st.selfName ? ' (' + st.selfName + ')' : '')
        : 'Страница: wx.qq.com, вход не выполнен';
      const chatName = st && st.chat && st.chat.open ? st.chat.name : '';
      $('chat').textContent = chatName ? 'Открытый чат: ' + chatName : 'Открытый чат: не выбран';
      if (st && st.state && st.state.sweeping) $('sweep').textContent = 'Сейчас идёт проход по списку чатов…';
    } catch (e) {
      $('page').textContent = 'Страница: wx.qq.com, скрипт ещё не загружен (обновите вкладку)';
    }
  } else {
    $('page').textContent = 'Откройте вкладку https://wx.qq.com/';
  }
  const r = await chrome.runtime.sendMessage({ type: 'wx-get-export' });
  if (r && r.ok) {
    renderExport(r.payload, r.delivery);
    applySettings(r.settings);
  }
}

$('autoReply').addEventListener('change', saveSettings);
$('replyToAtAll').addEventListener('change', saveSettings);
$('extraNames').addEventListener('change', saveSettings);

$('scan').addEventListener('click', async () => {
  const tab = await activeTab();
  if (tab && tab.url && tab.url.startsWith('https://wx.qq.com/')) {
    try { await chrome.tabs.sendMessage(tab.id, { type: 'wx-scan-now' }); } catch (e) {}
  }
  setTimeout(refresh, 600);
});

$('sweepAll').addEventListener('click', async () => {
  $('sweep').textContent = 'Запускаю проход по всем чатам…';
  const tab = await activeTab();
  if (tab && tab.url && tab.url.startsWith('https://wx.qq.com/')) {
    try { await chrome.tabs.sendMessage(tab.id, { type: 'wx-sweep-now' }); } catch (e) {}
  }
  refresh();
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
