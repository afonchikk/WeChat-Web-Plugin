/*
 * extract.js — чтение DOM веб-версии WeChat (wx.qq.com).
 * Только чтение: скрипт ничего не нажимает, не вводит текст и не читает
 * cookies, localStorage, sessionStorage, токены или ключи.
 * Селекторы взяты из публичных шаблонов страницы wx.qq.com
 * (ng-template message.html, navChat.html, contentChat.html).
 */
(function (root) {
  'use strict';

  // Коды типов сообщений WeChat (confFactory на wx.qq.com)
  const MSG_TYPE = {
    1: 'text', 3: 'image', 34: 'voice', 42: 'card', 43: 'video', 47: 'sticker',
    48: 'location', 49: 'app', 62: 'video', 37: 'friend_request',
    10000: 'system', 10002: 'recalled'
  };
  const APP_SUBTYPE = {
    2: 'image', 3: 'audio', 4: 'video', 5: 'link', 6: 'file', 8: 'sticker',
    17: 'location', 2000: 'transfer', 2001: 'red_packet'
  };

  const PLACEHOLDER = {
    image: '[图片]', voice: '[语音]', video: '[视频]', sticker: '[表情]',
    location: '[位置]', card: '[名片]', file: '[文件]', link: '[链接]',
    red_packet: '[红包]', transfer: '[转账]', friend_request: '[朋友验证]',
    app: '[应用消息]', unknown: '[未知类型]'
  };

  function txt(el) {
    if (!el) return '';
    return (el.textContent || '').replace(/\u00a0/g, ' ').trim();
  }

  // Текст из <pre class="js_message_plain">: эмодзи — это <img text="[Smile]">,
  // <br> — перевод строки.
  function richText(el) {
    if (!el) return '';
    let out = '';
    const walk = (node) => {
      node.childNodes.forEach((ch) => {
        if (ch.nodeType === 3) {
          out += ch.nodeValue;
        } else if (ch.nodeType === 1) {
          const tag = ch.tagName.toLowerCase();
          if (tag === 'br') {
            out += '\n';
          } else if (tag === 'img') {
            out += ch.getAttribute('text') || ch.getAttribute('alt') || ch.getAttribute('title') || '';
          } else {
            const block = tag === 'div' || tag === 'p';
            if (block && out && !out.endsWith('\n')) out += '\n';
            walk(ch);
          }
        }
      });
    };
    walk(el);
    return out.replace(/\u00a0/g, ' ').replace(/[ \t]+\n/g, '\n').trim();
  }

  function parseCm(el) {
    if (!el) return null;
    const raw = el.getAttribute('data-cm');
    if (!raw) return null;
    try {
      return JSON.parse(raw);
    } catch (e) {
      // data-cm бывает с переносами строк внутри
      try {
        return JSON.parse(raw.replace(/\s+/g, ' '));
      } catch (e2) {
        return null;
      }
    }
  }

  function detectType(msgEl, cm) {
    if (cm && cm.msgType !== undefined && cm.msgType !== '') {
      const mt = Number(cm.msgType);
      const st = Number(cm.subType || 0);
      if (mt === 49) return APP_SUBTYPE[st] || (st === 1 ? 'text' : 'app');
      if (mt === 1 && st === 48) return 'location';
      if (MSG_TYPE[mt]) return MSG_TYPE[mt];
    }
    if (msgEl.querySelector('.emoticon, img.custom_emoji')) return 'sticker';
    if (msgEl.querySelector('.plain')) return 'text';
    if (msgEl.querySelector('.picture')) return 'image';
    if (msgEl.querySelector('.voice')) return 'voice';
    if (msgEl.querySelector('.video, .microvideo')) return 'video';
    if (msgEl.querySelector('.location')) return 'location';
    if (msgEl.querySelector('.card')) return 'card';
    if (msgEl.querySelector('.attach')) return 'file';
    if (msgEl.querySelector('.app')) return 'link';
    if (msgEl.querySelector('.luckmoney')) return 'red_packet';
    return 'unknown';
  }

  function messageText(msgEl, type) {
    if (type === 'text') {
      const pre = msgEl.querySelector('pre.js_message_plain') || msgEl.querySelector('.plain');
      if (pre) return richText(pre);
    }
    if (type === 'file') {
      const t = txt(msgEl.querySelector('.attach .title'));
      return t ? '[文件] ' + t : PLACEHOLDER.file;
    }
    if (type === 'link') {
      const t = txt(msgEl.querySelector('.app .title'));
      return t ? '[链接] ' + t : PLACEHOLDER.link;
    }
    if (type === 'location') {
      const t = txt(msgEl.querySelector('.location .desc'));
      return t ? '[位置] ' + t : PLACEHOLDER.location;
    }
    if (type === 'card' || type === 'friend_request') {
      const t = txt(msgEl.querySelector('.card .display_name'));
      return (PLACEHOLDER[type] || PLACEHOLDER.card) + (t ? ' ' + t : '');
    }
    if (type === 'voice') {
      const d = txt(msgEl.querySelector('.voice .duration'));
      return PLACEHOLDER.voice + (d ? ' ' + d : '');
    }
    if (PLACEHOLDER[type]) return PLACEHOLDER[type];
    const bubble = msgEl.querySelector('.bubble_cont');
    const t = txt(bubble);
    return t || PLACEHOLDER.unknown;
  }

  function getSelfName(doc) {
    return txt(doc.querySelector('.panel .header .display_name')) ||
      txt(doc.querySelector('.header .nickname .display_name')) || '';
  }

  function getOpenChat(doc) {
    const area = doc.querySelector('#chatArea');
    if (!area) return { name: '', isGroup: false, open: false };
    const name = txt(area.querySelector('.title_name'));
    const isGroup = area.classList.contains('chatRoom');
    const noChoose = area.classList.contains('no-choose');
    return { name, isGroup, open: !!name && !noChoose };
  }

  function isVisible(el) {
    // Элементы виртуального списка, спрятанные для расчёта высоты, пропускаем
    const pre = el.closest && el.closest('#prerender');
    return !pre;
  }

  function extractMessages(doc) {
    doc = doc || document;
    const chat = getOpenChat(doc);
    const selfName = getSelfName(doc);
    const area = doc.querySelector('#chatArea .chat_bd') || doc.querySelector('#chatArea') || doc;
    const result = [];
    if (!chat.open) return { chat, selfName, messages: result };

    let lastTime = '';
    const nodes = area.querySelectorAll('.message, p.message_system');
    nodes.forEach((node) => {
      if (!isVisible(node)) return;

      if (node.tagName.toLowerCase() === 'p' && node.classList.contains('message_system')) {
        // Системное сообщение (отозванное сообщение, вход в группу и т.п.)
        const t = txt(node.querySelector('.content')) || txt(node);
        if (!t) return;
        result.push({
          chat: chat.name, isGroup: chat.isGroup, msgId: null, direction: 'system',
          sender: '', timeLabel: lastTime, type: 'system', text: t
        });
        return;
      }

      // Разделитель времени внутри блока сообщения
      const timeEl = node.querySelector(':scope > .message_system .content:not(.unread-content)') ||
        node.querySelector('.message_system > .content:not(.unread-content)');
      const tl = txt(timeEl);
      if (tl) lastTime = tl;

      const outgoing = node.classList.contains('me');
      // В data-cm аватара тоже встречается слово message ({{message.MMActualSender}}),
      // поэтому берём только сам пузырь сообщения.
      const bubble = node.querySelector('.js_message_bubble, .emoticon[data-cm], .bubble[data-cm]');
      const cm = parseCm(bubble);
      const type = detectType(node, cm);

      let sender = '';
      if (outgoing) {
        sender = selfName;
      } else if (chat.isGroup) {
        sender = txt(node.querySelector('.content .nickname')) ||
          (node.querySelector('img.avatar') || {}).title || '';
      } else {
        sender = chat.name;
      }

      result.push({
        chat: chat.name,
        isGroup: chat.isGroup,
        msgId: cm && cm.msgId ? String(cm.msgId) : null,
        direction: outgoing ? 'outgoing' : 'incoming',
        sender: sender,
        timeLabel: lastTime,
        type: type,
        text: messageText(node, type)
      });
    });
    return { chat, selfName, messages: result };
  }

  function extractChatList(doc) {
    doc = doc || document;
    const items = doc.querySelectorAll('#J_NavChatScrollBody .chat_item, .chat_list .chat_item');
    const list = [];
    items.forEach((it) => {
      const name = txt(it.querySelector('.nickname_text')) || txt(it.querySelector('.nickname'));
      if (!name) return;
      const unreadEl = it.querySelector('.web_wechat_reddot_middle, .web_wechat_reddot_bbig');
      list.push({
        name,
        time: txt(it.querySelector('.ext .attr')),
        preview: txt(it.querySelector('p.msg')),
        unread: unreadEl ? txt(unreadEl) || '•' : (it.querySelector('.web_wechat_reddot') ? '•' : ''),
        active: it.classList.contains('active'),
        pinned: it.classList.contains('top'),
        muted: !!it.querySelector('.web_wechat_no-remind')
      });
    });
    return list;
  }

  function isLoggedIn(doc) {
    doc = doc || document;
    return !!doc.querySelector('#chatArea') || !!doc.querySelector('#J_NavChatScrollBody');
  }

  const api = { extractMessages, extractChatList, getOpenChat, getSelfName, isLoggedIn, richText };
  root.WeChatExtract = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
