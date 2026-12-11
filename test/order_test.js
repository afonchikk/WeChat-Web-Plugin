// Проверка: сообщение, подгруженное сверху (более старое), встаёт в начало, дубликатов нет.
const fs = require('fs'); const path = require('path');
const { JSDOM } = require('jsdom');
const fake = require('./fake_chrome');
const ext = path.join(__dirname, '../extension');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  const dom = new JSDOM(fs.readFileSync(path.join(__dirname, 'fixtures/chat_sergei.html'), 'utf8'), { url: 'https://wx.qq.com/', runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window;
  w.__WX_TEST_CONFIG = { autoSweep: false, resweepMs: 0 };
  w.chrome = fake.makeChrome('content', 'https://wx.qq.com/');
  global.chrome = fake.makeChrome('background', 'https://wx.qq.com/');
  w.eval(fs.readFileSync(path.join(ext, 'mentions.js'), 'utf8'));
  w.eval(fs.readFileSync(path.join(ext, 'extract.js'), 'utf8'));
  w.eval(fs.readFileSync(path.join(ext, 'content.js'), 'utf8'));
  require(path.join(ext, 'background.js'));
  await sleep(1500);
  const bd = w.document.querySelector('#chatArea .chat_bd > div');
  const older = bd.querySelector('.clearfix').cloneNode(true);
  older.querySelector('pre.js_message_plain').textContent = 'старое сообщение';
  older.querySelector('.message_system .content').textContent = 'вчера 23:10';
  older.querySelector('.js_message_bubble').setAttribute('data-cm', '{"type":"message","msgType":"1","subType":0,"msgId":"900000"}');
  bd.insertBefore(older, bd.firstChild);
  await sleep(1500);
  // Виртуальный список убрал первое сообщение из DOM — оно должно остаться в хранилище
  bd.removeChild(bd.firstChild);
  await sleep(1500);
  const exp = await new Promise((r) => global.chrome.runtime.sendMessage({ type: 'wx-get-export' }, r));
  const ms = exp.payload.chats['Sergei 西戈'];
  ms.forEach((m) => console.log(m.seq, m.msgId, m.timeLabel, m.direction, JSON.stringify(m.text)));
  const ok = ms[0].msgId === '900000' && ms.length === 7;
  console.log(ok ? 'ORDER OK' : 'ORDER FAIL');
  process.exit(ok ? 0 : 1);
})();
