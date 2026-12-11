// Полная цепочка на тестовой странице: content.js -> background.js -> local_receiver.py -> файлы.
// Страница — фикстура по публичным шаблонам wx.qq.com, живой браузер не используется.
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');
const fake = require('./fake_chrome');

const ext = path.join(__dirname, '../extension');
const fixture = fs.readFileSync(path.join(__dirname, 'fixtures/chat_sergei.html'), 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const dom = new JSDOM(fixture, { url: 'https://wx.qq.com/', runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window;
  w.__WX_TEST_CONFIG = { autoSweep: false, resweepMs: 0 };
  w.chrome = fake.makeChrome('content', 'https://wx.qq.com/');
  global.chrome = fake.makeChrome('background', 'https://wx.qq.com/');
  global.fetch = fetch;

  // Следим, что скрипты ничего не нажимают и не трогают поле ввода
  let clicks = 0;
  w.document.addEventListener('click', () => clicks++, true);
  const editBefore = w.document.getElementById('editArea').innerHTML;

  w.eval(fs.readFileSync(path.join(ext, 'mentions.js'), 'utf8'));
  w.eval(fs.readFileSync(path.join(ext, 'extract.js'), 'utf8'));
  w.eval(fs.readFileSync(path.join(ext, 'content.js'), 'utf8'));
  require(path.join(ext, 'background.js'));

  await sleep(1500);

  // Новое сообщение появляется на странице -> MutationObserver
  const bd = w.document.querySelector('#chatArea .chat_bd > div');
  const sample = bd.querySelector('.clearfix').cloneNode(true);
  sample.querySelector('.message').className = 'message you';
  sample.querySelector('pre.js_message_plain').textContent = 'новое сообщение';
  sample.querySelector('.js_message_bubble').setAttribute('data-cm', '{"type":"message","msgType":"1","subType":0,"msgId":"900006"}');
  bd.appendChild(sample);
  await sleep(1500);

  // Повторная отправка того же снимка не должна создавать дубликаты
  await w.chrome.tabs.sendMessage(1, { type: 'wx-scan-now' });
  await sleep(800);
  await w.chrome.tabs.sendMessage(1, { type: 'wx-scan-now' });
  await sleep(800);

  const exp = await new Promise((r) => global.chrome.runtime.sendMessage({ type: 'wx-get-export' }, r));
  console.log(JSON.stringify(exp.payload, null, 1));
  console.log('delivery:', JSON.stringify(exp.delivery), 'dirty:', exp.dirty);
  console.log('clicks observed:', clicks, '| edit area unchanged:', w.document.getElementById('editArea').innerHTML === editBefore);

  const msgs = exp.payload.chats['Sergei 西戈'] || [];
  const ids = msgs.map((m) => m.msgId + '|' + m.text);
  const dup = ids.length !== new Set(ids).size;
  console.log('messages:', msgs.length, 'duplicates:', dup);
  process.exit(dup || msgs.length !== 7 ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
