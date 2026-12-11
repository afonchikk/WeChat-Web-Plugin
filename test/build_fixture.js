// Собирает тестовую страницу по публичным шаблонам wx.qq.com (сохранены в fixtures/wx_public_index.html):
// подставляет значения вместо Angular-выражений и убирает ветки ng-if, которые не выполняются.
const fs = require('fs');
const { JSDOM } = require('jsdom');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, 'fixtures/wx_public_index.html'), 'utf8');
const pub = new JSDOM(src).window.document;
const tpl = (id) => pub.getElementById(id).innerHTML;

function msg({ me, time, type, sub = 0, id, text, nick, emoji }) {
  const d = new JSDOM('<div class="clearfix">' + tpl('message.html') + '</div>').window.document;
  const root = d.body.firstChild;
  const sw = root.querySelector('[ng-switch]');
  if (type === 'system') {
    sw.querySelector('[ng-switch-default]').remove();
    const sys = sw.querySelector('[ng-switch-when="10000"]');
    sys.querySelector('.unread-content') && sys.querySelector('.unread-content').parentElement.remove();
    sys.querySelector('span.content').textContent = text;
    return root.outerHTML;
  }
  sw.querySelector('[ng-switch-when="10000"]').remove();
  const m = sw.querySelector('[ng-switch-default]');
  m.className = 'message ' + (me ? 'me' : 'you');
  const sysDiv = m.querySelector(':scope > .message_system');
  if (time) {
    sysDiv.querySelector('.unread-content').remove();
    sysDiv.querySelector('.content').textContent = time;
  } else {
    sysDiv.remove();
  }
  const h4 = m.querySelector('h4.nickname');
  if (nick) h4.textContent = nick; else h4.remove();
  const bubble = m.querySelector('.bubble.js_message_bubble');
  if (type === 'sticker') {
    bubble.remove();
    m.querySelector('.emoticon').setAttribute('data-cm', JSON.stringify({ type: 'message', msgType: '47', subType: 0, msgId: id }));
    return root.outerHTML;
  }
  m.querySelector('.emoticon') && m.querySelector('.emoticon').remove();
  bubble.setAttribute('data-cm', `{"type":"message","actualSender":"@x",\n                 "msgType":"${type === 'image' ? 3 : type === 'file' ? 49 : 1}","subType":${type === 'file' ? 6 : sub},"msgId":"${id}"}`);
  const keep = { text: '.plain', image: '.picture', file: '.attach' }[type];
  bubble.querySelectorAll(':scope > .bubble_cont').forEach((bc) => {
    if (!bc.querySelector(keep)) bc.remove();
  });
  if (type === 'text') {
    const pre = bubble.querySelector('pre.js_message_plain');
    pre.innerHTML = '';
    pre.appendChild(d.createTextNode(text));
    if (emoji) {
      const img = d.createElement('img');
      img.className = 'emoji emoji1f604';
      img.setAttribute('text', emoji);
      pre.appendChild(img);
    }
    bubble.querySelectorAll('.plain img.ico_loading, .plain i.ico_fail').forEach((e) => e.remove());
  }
  if (type === 'file') bubble.querySelector('.attach .title').textContent = text;
  return root.outerHTML;
}

function chatItem({ name, time, preview, active, top, unread }) {
  const d = new JSDOM(tpl('navChat.html')).window.document;
  const it = d.querySelector('.chat_item');
  it.className = 'chat_item slide-left' + (active ? ' active' : '') + (top ? ' top' : '');
  it.querySelector('.ext .attr').textContent = time || '';
  it.querySelectorAll('.ext p.attr')[1] && it.querySelectorAll('.ext p.attr')[1].remove();
  it.querySelector('.nickname_text').textContent = name;
  it.querySelector('p.msg').innerHTML = '';
  it.querySelector('p.msg').textContent = preview || '';
  it.querySelectorAll('.avatar i.icon').forEach((e) => e.remove());
  if (unread) {
    const i = d.createElement('i');
    i.className = 'icon web_wechat_reddot_middle';
    i.textContent = String(unread);
    it.querySelector('.avatar').appendChild(i);
  }
  return it.outerHTML;
}

const list = [
  { name: 'Pinned A', top: true },
  { name: 'Sergei 西戈', time: '17:59', preview: 'привет 666', active: true },
  { name: 'Group X', time: '16:10', preview: 'ok', unread: 2 }
].map(chatItem).join('\n');

const messages = [
  msg({ me: false, time: '17:40', type: 'text', id: '900001', text: 'Привет!' }),
  msg({ me: true, time: '17:55', type: 'text', id: '900002', text: 'Test 23' }),
  msg({ me: true, time: '17:59', type: 'text', id: '900003', text: 'привет 666', emoji: '[Smile]' }),
  msg({ me: false, type: 'image', id: '900004' }),
  msg({ me: false, type: 'system', text: 'You recalled a message.' }),
  msg({ me: true, type: 'file', id: '900005', text: 'price.xlsx' })
].join('\n');

const html = `<!doctype html><html><head><meta charset="utf-8"><title>fixture</title></head><body>
<div class="panel"><div class="header"><div class="avatar"><img class="img"></div>
<div class="info"><h3 class="nickname"><span class="display_name">Sergey</span></h3></div></div></div>
<div class="nav_view"><div class="chat_list scrollbar-dynamic" id="J_NavChatScrollBody">${list}</div></div>
<div id="chatArea" class="box chat">
  <div class="box_hd"><div class="title_wrap"><div class="title poi"><a class="title_name">Sergei 西戈</a></div></div></div>
  <div class="box_bd chat_bd scrollbar-dynamic"><div>${messages}</div>
    <div id="prerender" style="visibility:hidden"></div>
  </div>
  <div class="box_ft"><pre id="editArea" class="flex edit_area" contenteditable="true"></pre>
    <a class="btn btn_send" href="javascript:;">发送</a></div>
</div>
</body></html>`;
fs.writeFileSync(path.join(__dirname, 'fixtures/chat_sergei.html'), html);
console.log('fixture written');
