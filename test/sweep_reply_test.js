// Несколько чатов на фикстуре: порядок, журнал прочтения, один автоответ,
// без ответа на старые упоминания, на @всех, на свои сообщения и на ответ бота.
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { JSDOM } = require('jsdom');
const fake = require('./fake_chrome');

const ext = path.join(__dirname, '../extension');
const html = fs.readFileSync(path.join(__dirname, 'fixtures/multi_chat.html'), 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const REPLY = 'Привет! Увидел.';

function bubble({ me, id, text, nick, time }) {
  const who = me ? 'me' : 'you';
  const nickHtml = !me && nick ? `<h4 class="nickname">${nick}</h4>` : '';
  const timeHtml = time ? `<div class="message_system"><div class="content">${time}</div></div>` : '';
  return `<div class="clearfix"><div class="message ${who}">${timeHtml}` +
    `<img class="avatar" title="${nick || ''}"><div class="content">${nickHtml}` +
    `<div class="bubble js_message_bubble" data-cm='{"type":"message","msgType":"1","subType":0,"msgId":"${id}"}'>` +
    `<div class="bubble_cont"><div class="plain"><pre class="js_message_plain">${text}</pre></div></div>` +
    `</div></div></div></div>`;
}

(async () => {
  const dom = new JSDOM(html, { url: 'https://wx.qq.com/', runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window;
  const doc = w.document;
  w.__WX_TEST_CONFIG = {
    autoSweep: false,
    resweepMs: 0,
    debounceMs: 250,
    switchDelayMs: 45,
    settleMs: 10,
    waitForChatMs: 90,
    pollMs: 10,
    scrollStepMs: 5,
    incrementalDelayMs: 60000
  };

  const buckets = {};
  doc.querySelectorAll('template[data-chat]').forEach((t) => {
    buckets[t.getAttribute('data-chat')] = t.innerHTML;
  });
  let current = 'sergei-user';
  const sends = [];
  const chatClicks = [];
  const replyCalls = [];

  function render(id) {
    const title = doc.querySelector('.title_name');
    const item = doc.querySelector('.chat_item[data-username="' + id + '"]');
    title.textContent = item ? item.querySelector('.nickname_text').textContent : title.textContent;
    title.setAttribute('data-username', id);
    const area = doc.getElementById('chatArea');
    area.classList.toggle('chatRoom', id === 'group-x');
    doc.querySelectorAll('.chat_item').forEach((el) => {
      el.classList.toggle('active', el.getAttribute('data-username') === id);
    });
    doc.querySelector('#chatArea .msgs').innerHTML = buckets[id] || '';
    current = id;
  }

  doc.addEventListener('click', (e) => {
    const item = e.target.closest && e.target.closest('.chat_item');
    if (item) {
      const id = item.getAttribute('data-username');
      chatClicks.push({ at: Date.now(), id, name: item.querySelector('.nickname_text').textContent });
      if (!buckets[id]) return;
      render(id);
      return;
    }
    const btn = e.target.closest && e.target.closest('.btn_send');
    if (!btn) return;
    const edit = doc.getElementById('editArea');
    const text = edit.textContent || '';
    const title = doc.querySelector('.title_name');
    sends.push({ chat: title.textContent, username: title.getAttribute('data-username'), text });
    edit.textContent = '';
    if (!text.trim()) return;
    buckets[current] += bubble({ me: true, id: 'sent-' + sends.length, text, nick: 'Sergey' });
    render(current);
  }, true);

  render('sergei-user');
  w.chrome = fake.makeChrome('content', 'https://wx.qq.com/');
  global.chrome = fake.makeChrome('background', 'https://wx.qq.com/');
  global.fetch = async (url, opts) => {
    const u = String(url);
    const body = opts && opts.body ? JSON.parse(opts.body) : {};
    if (u.endsWith('/reply')) {
      replyCalls.push(body);
      return { ok: true, json: async () => ({ ok: true, text: REPLY, source: 'test' }) };
    }
    if (u.endsWith('/save')) return { ok: true, json: async () => ({ ok: true }) };
    return { ok: false, status: 404, json: async () => ({}) };
  };

  w.eval(fs.readFileSync(path.join(ext, 'mentions.js'), 'utf8'));
  w.eval(fs.readFileSync(path.join(ext, 'extract.js'), 'utf8'));
  w.eval(fs.readFileSync(path.join(ext, 'content.js'), 'utf8'));
  require(path.join(ext, 'background.js'));

  const bg = (msg) => new Promise((r) => global.chrome.runtime.sendMessage(msg, r));
  const page = (msg) => w.chrome.tabs.sendMessage(1, msg);

  await bg({
    type: 'wx-set-settings',
    settings: { autoReply: true, replyToAtAll: false, extraNames: [], replyCooldownMs: 0, maxRepliesPerMinute: 6 }
  });
  await sleep(500);

  const mark = chatClicks.length;
  const first = await page({ type: 'wx-sweep-now' });
  const firstClicks = chatClicks.slice(mark);
  assert.ok(first && first.ok, 'sweep failed');
  const statuses = (first.report.chats || []).map((c) => c.name + ':' + c.status);
  ['Sergei 西戈:ok', 'Pinned A:ok', 'Group X:ok', 'Ghost:timeout', 'Sergei 西戈:restored'].forEach((s) => {
    assert.ok(statuses.indexOf(s) !== -1, 'missing ' + s + ' in ' + statuses.join(', '));
  });
  (first.report.chats || []).forEach((c) => assert.ok(c.readAt, 'no readAt for ' + c.name));
  assert.strictEqual(replyCalls.length, 0, 'historical mentions must not be answered');
  assert.strictEqual(sends.length, 0);
  for (let i = 1; i < firstClicks.length; i++) {
    const gap = firstClicks[i].at - firstClicks[i - 1].at;
    assert.ok(gap >= 40, 'chat switch gap ' + gap + 'ms is too small');
  }
  assert.ok(firstClicks.length >= 3, 'expected several paced switches, got ' + firstClicks.length);
  assert.strictEqual(doc.querySelector('.title_name').textContent, 'Sergei 西戈');

  buckets['group-x'] += bubble({
    me: false, id: '910010', nick: 'Alice', time: '18:20', text: '@Sergey ты тут?'
  });
  await page({ type: 'wx-sweep-now' });
  assert.strictEqual(replyCalls.length, 1, 'one new mention, one reply request');
  assert.ok(replyCalls[0].text.indexOf('ты тут') !== -1);
  assert.ok(replyCalls[0].text.indexOf('старый вопрос') === -1);
  assert.strictEqual(replyCalls[0].sender, 'Alice');
  assert.ok((replyCalls[0].context || []).length >= 1, 'reply should see recent context');
  assert.strictEqual(sends.length, 1);
  assert.strictEqual(sends[0].username, 'group-x');
  assert.ok(sends[0].text.indexOf(REPLY) !== -1);
  assert.ok(sends[0].text.indexOf('\u2060') !== -1, 'bot mark should be typed into the composer');
  assert.strictEqual(doc.querySelector('.title_name').getAttribute('data-username'), 'sergei-user');

  const bag = fake.store.wxHandled;
  assert.ok(bag.handled['id:910010'] && bag.handled['id:910010'].ok, 'mention id must be stored as handled');
  assert.strictEqual(bag.handled['id:910001'].status, 'seeded');

  await page({ type: 'wx-sweep-now' });
  assert.strictEqual(replyCalls.length, 1, 'the same mention must not be answered twice');
  assert.strictEqual(sends.length, 1);

  buckets['group-x'] += bubble({
    me: false, id: '910012', nick: 'Alice', time: '18:21',
    text: '@Sergey снова' + '\u200b\u2060\u200b'
  });
  await page({ type: 'wx-sweep-now' });
  assert.strictEqual(replyCalls.length, 1, 'a message carrying the bot mark must not be answered');

  buckets['group-x'] += bubble({
    me: false, id: '910013', nick: 'Alice', time: '18:22', text: REPLY
  });
  await page({ type: 'wx-sweep-now' });
  assert.strictEqual(replyCalls.length, 1, 'an echo of our own reply text must not be answered');

  await bg({
    type: 'wx-set-settings',
    settings: { autoReply: false, replyToAtAll: false, extraNames: [], replyCooldownMs: 0 }
  });
  buckets['group-x'] += bubble({
    me: false, id: '910011', nick: 'Alice', time: '18:23', text: '@Sergey ещё одно'
  });
  await page({ type: 'wx-sweep-now' });
  assert.strictEqual(replyCalls.length, 1, 'auto-reply off must not send');

  await bg({
    type: 'wx-set-settings',
    settings: { autoReply: true, replyToAtAll: false, extraNames: [], replyCooldownMs: 0 }
  });
  await page({ type: 'wx-sweep-now' });
  assert.strictEqual(replyCalls.length, 2, 'turning auto-reply back on answers the mention seen while it was off');
  assert.strictEqual(sends.length, 2);
  assert.strictEqual(sends[1].username, 'group-x');

  await page({ type: 'wx-sweep-now' });
  assert.strictEqual(replyCalls.length, 2, 'still no duplicate after the second reply');

  const exp = await bg({ type: 'wx-get-export' });
  assert.ok(exp.ok);
  const payload = exp.payload;
  assert.strictEqual(payload.account, 'Sergey');
  assert.strictEqual(payload.openChat, 'Sergei 西戈');
  assert.ok(payload.messageCount > 0);
  assert.ok(Array.isArray(payload.chatList) && payload.chatList.length === 4);
  assert.ok(!payload.chats.Ghost, 'a chat that did not open must not receive another chat\'s messages');

  const sergei = payload.chats['Sergei 西戈'];
  assert.deepStrictEqual(sergei.map((m) => m.msgId), ['930001', '930002']);
  assert.deepStrictEqual(sergei.map((m) => m.text), ['Привет', 'Пока']);
  assert.ok(sergei.every((m, i) => m.seq === i + 1));

  const pinned = payload.chats['Pinned A'];
  assert.deepStrictEqual(pinned.map((m) => m.text), ['первое', 'второе']);
  assert.ok(pinned.every((m, i) => m.seq === i + 1));

  const group = payload.chats['Group X'];
  const gids = group.map((m) => m.msgId);
  assert.strictEqual(new Set(gids).size, gids.length, 'duplicate message ids in Group X');
  assert.ok(gids.indexOf('910001') < gids.indexOf('910005'));
  assert.ok(gids.indexOf('910005') < gids.indexOf('910010'));
  assert.ok(group.some((m) => m.text.indexOf('старый вопрос') !== -1));
  assert.ok(group.some((m) => m.text.indexOf('собрание') !== -1));
  assert.ok(group.some((m) => m.direction === 'outgoing' && m.text.indexOf('@Alice') !== -1));
  const replies = group.filter((m) => m.direction === 'outgoing' && m.text.indexOf(REPLY) !== -1);
  assert.strictEqual(replies.length, 2);
  assert.ok(replies.every((m) => m.text.indexOf('\u2060') === -1), 'saved transcript should not keep the bot mark');
  assert.ok(payload.chatReads.some((r) => r.name === 'Ghost' && r.status === 'timeout' && r.readAt));
  assert.ok(payload.autoReplies.length >= 2);
  assert.ok(payload.autoReplies.every((r) => r.ok && r.chat === 'Group X'));

  console.log('sweep_reply_test ok', {
    messages: payload.messageCount,
    reads: payload.chatReads.length,
    replies: replyCalls.length,
    switches: firstClicks.length
  });
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
