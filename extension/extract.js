/*
 * extract.js — чтение DOM веб-версии WeChat (wx.qq.com).
 * Скрипт ничего не нажимает и не читает cookies, localStorage, sessionStorage,
 * токены или ключи. Переключение чатов и отправка автоответа живут в content.js.
 *
 * Селекторы собраны в SELECTORS. Если живая вёрстка отличается от публичных
 * шаблонов wx.qq.com, правьте списки здесь: берётся первый подходящий селектор.
 * Для сообщений используется первый селектор, который что-то нашёл, чтобы не
 * посчитать один и тот же пузырь дважды.
 */
(function (root) {
  'use strict';

  const SELECTORS = {
    selfName: [
      '.panel .header .display_name',
      '.header .nickname .display_name',
      '#profile .nickname .display_name',
      '.panel .header .nickname',
      '.header .info .nickname'
    ],
    chatArea: ['#chatArea', '.chat_area', '.box.chat'],
    chatTitle: ['.title_name', '.box_hd .title_name', '.title_wrap .title'],
    chatBody: ['#chatArea .chat_bd', '.box_bd.chat_bd', '.chat_bd', '#chatArea .box_bd'],
    // Первый непустой вариант. Не расширяйте через querySelectorAll всех сразу.
    messageNodes: ['.message, p.message_system', '.msg-item, p.message_system'],
    messageText: ['pre.js_message_plain', '.js_message_plain', '.plain pre', '.plain'],
    chatListScroll: ['#J_NavChatScrollBody', '.chat_list.scrollbar-dynamic', '.chat_list'],
    chatItem: ['.chat_item'],
    chatItemName: ['.nickname_text', '.info .nickname', '.nickname'],
    editArea: ['#editArea', 'pre.edit_area', '.box_ft pre[contenteditable="true"]'],
    sendButton: ['#chatArea a.btn_send', 'a.btn.btn_send', '.btn_send']
  };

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

  function queryFirst(root, list) {
    const r = root || (typeof document !== 'undefined' ? document : null);
    if (!r || !list) return null;
    for (const sel of list) {
      try {
        const el = r.querySelector(sel);
        if (el) return el;
      } catch (e) { /* селектор может не подойти конкретной странице */ }
    }
    return null;
  }

  function queryAllFirst(root, list) {
    const r = root || document;
    for (const sel of list) {
      try {
        const nodes = r.querySelectorAll(sel);
        if (nodes && nodes.length) return nodes;
      } catch (e) { /* следующий вариант */ }
    }
    return [];
  }

  function firstText(root, selectors) {
    for (const sel of selectors) {
      let el = null;
      try { el = root.querySelector(sel); } catch (e) { el = null; }
      const t = txt(el);
      if (t) return t;
    }
    return '';
  }

  function cleanUsername(u) {
    u = String(u || '').trim();
    if (!u || u.indexOf('{{') !== -1 || u.indexOf('}}') !== -1) return '';
    return u;
  }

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

  function finishText(raw) {
    const M = root.WeChatMentions;
    if (!M) return { text: raw, bot: false };
    return { text: M.stripBot(raw), bot: M.isBotText(raw) };
  }

  function getSelfName(doc) {
    return firstText(doc || document, SELECTORS.selfName);
  }

  function getOpenChat(doc) {
    doc = doc || document;
    const area = queryFirst(doc, SELECTORS.chatArea);
    if (!area) return { name: '', username: '', isGroup: false, open: false };
    const titleEl = queryFirst(area, SELECTORS.chatTitle);
    const name = txt(titleEl);
    const username = cleanUsername(titleEl && titleEl.getAttribute('data-username'));
    const isGroup = area.classList.contains('chatRoom') || area.classList.contains('chatroom');
    const noChoose = area.classList.contains('no-choose');
    return { name, username, isGroup, open: !!name && !noChoose };
  }

  function sameChat(a, b) {
    if (!a || !b) return false;
    if (a.username && b.username) return a.username === b.username;
    const an = String(a.name || '').trim();
    const bn = String(b.name || '').trim();
    return !!an && an === bn;
  }

  function isVisible(el) {
    const pre = el.closest && el.closest('#prerender');
    return !pre;
  }

  function extractMessages(doc) {
    doc = doc || document;
    const chat = getOpenChat(doc);
    const selfName = getSelfName(doc);
    const area = queryFirst(doc, SELECTORS.chatBody) || queryFirst(doc, SELECTORS.chatArea) || doc;
    const result = [];
    if (!chat.open) return { chat, selfName, messages: result };

    let lastTime = '';
    const nodes = queryAllFirst(area, SELECTORS.messageNodes);
    nodes.forEach((node) => {
      if (!isVisible(node)) return;

      if (node.tagName && node.tagName.toLowerCase() === 'p' && node.classList.contains('message_system')) {
        const t = txt(node.querySelector('.content')) || txt(node);
        if (!t) return;
        const fin = finishText(t);
        result.push({
          chat: chat.name, chatUsername: chat.username, isGroup: chat.isGroup,
          msgId: null, direction: 'system', sender: '', timeLabel: lastTime,
          type: 'system', text: fin.text, bot: fin.bot
        });
        return;
      }

      const timeEl = node.querySelector(':scope > .message_system .content:not(.unread-content)') ||
        node.querySelector('.message_system > .content:not(.unread-content)');
      const tl = txt(timeEl);
      if (tl) lastTime = tl;

      const outgoing = node.classList.contains('me');
      const bubble = node.querySelector('.js_message_bubble, .emoticon[data-cm], .bubble[data-cm]');
      const cm = parseCm(bubble);
      const type = detectType(node, cm);
      const fin = finishText(messageText(node, type));

      let sender = '';
      if (outgoing) {
        sender = selfName;
      } else if (chat.isGroup) {
        sender = txt(node.querySelector('.content .nickname')) ||
          txt(node.querySelector('h4.nickname')) ||
          (node.querySelector('img.avatar') || {}).title || '';
      } else {
        sender = chat.name;
      }

      result.push({
        chat: chat.name,
        chatUsername: chat.username,
        isGroup: chat.isGroup,
        msgId: cm && cm.msgId ? String(cm.msgId) : null,
        direction: outgoing ? 'outgoing' : 'incoming',
        sender: sender,
        timeLabel: lastTime,
        type: type,
        text: fin.text,
        bot: fin.bot
      });
    });
    return { chat, selfName, messages: result };
  }

  function readChatItem(el) {
    const name = firstText(el, SELECTORS.chatItemName);
    const cm = parseCm(el);
    const username = cleanUsername(el.getAttribute('data-username')) ||
      cleanUsername(cm && cm.username);
    return {
      el,
      name,
      username,
      key: username ? ('u:' + username) : ('name:' + name)
    };
  }

  function listChatItems(doc) {
    doc = doc || document;
    const root = queryFirst(doc, SELECTORS.chatListScroll) || doc;
    const sel = SELECTORS.chatItem[0];
    const nodes = root.querySelectorAll(sel);
    const list = [];
    nodes.forEach((el) => {
      const item = readChatItem(el);
      if (item.name) list.push(item);
    });
    return list;
  }

  function extractChatList(doc) {
    doc = doc || document;
    return listChatItems(doc).map((it) => {
      const el = it.el;
      const unreadEl = el.querySelector('.web_wechat_reddot_middle, .web_wechat_reddot_bbig');
      return {
        name: it.name,
        username: it.username,
        time: txt(el.querySelector('.ext .attr')),
        preview: txt(el.querySelector('p.msg')),
        unread: unreadEl ? txt(unreadEl) || '•' : (el.querySelector('.web_wechat_reddot') ? '•' : ''),
        active: el.classList.contains('active'),
        pinned: el.classList.contains('top'),
        muted: !!el.querySelector('.web_wechat_no-remind')
      };
    });
  }

  function isLoggedIn(doc) {
    doc = doc || document;
    return !!queryFirst(doc, SELECTORS.chatArea) || !!queryFirst(doc, SELECTORS.chatListScroll);
  }

  const api = {
    SELECTORS, extractMessages, extractChatList, listChatItems, getOpenChat, getSelfName,
    isLoggedIn, richText, txt, queryFirst, sameChat, cleanUsername
  };
  root.WeChatExtract = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
