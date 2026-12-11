/*
 * mentions.js — чистые правила упоминаний и защита от повторных ответов.
 * Не читает DOM, cookies, localStorage и ключи.
 *
 * Упоминание — это @имя в тексте (как в веб-версии WeChat: сразу после имени
 * часто стоит пробел U+2005). Имя сравнивается с отображаемым именем аккаунта
 * и с дополнительными именами из настроек, без учёта регистра.
 *
 * @all / @everyone / @所有人 сюда попадают отдельным видом mentionKind "all".
 * Отвечать на них или нет решает настройка (по умолчанию нет): это обращение
 * ко всей группе, а не личное.
 *
 * Свои исходящие, сообщения с меткой автоответа и текст, совпадающий с уже
 * отправленным автоответом, кандидатами не являются — иначе бот отвечает сам себе.
 */
(function (root) {
  'use strict';

  // Невидимая метка в конце автоответа. Если WeChat её сохранит, сообщение
  // узнаётся даже без класса "me". Точное совпадение текста — запасной путь,
  // если страница метку вырежет.
  const BOT_MARK = '\u200b\u2060\u200b';

  function isBotText(s) {
    const t = String(s || '');
    return t.indexOf('\u2060') !== -1 && t.indexOf('\u200b') !== -1;
  }

  function stripBot(s) {
    const t = String(s || '');
    if (!isBotText(t)) return t;
    return t.replace(/[\u200b\u2060]/g, '');
  }

  function normName(s) {
    return String(s || '').replace(/[\u2005\u00a0\s]+/g, '').toLowerCase();
  }

  function normText(s) {
    return stripBot(s).replace(/\s+/g, ' ').trim();
  }

  function hash(str) {
    let h1 = 0x811c9dc5, h2 = 0x01000193;
    const s = String(str || '');
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      h1 ^= c; h1 = Math.imul(h1, 0x01000193) >>> 0;
      h2 = Math.imul(h2 ^ c, 0x5bd1e995) >>> 0;
    }
    return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
  }

  function mentionId(m) {
    if (m && m.msgId) return 'id:' + m.msgId;
    return 'h:' + hash([m.chat, m.sender, m.timeLabel, normText(m.text)].join('\u0001'));
  }

  function escapeReg(s) {
    return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  // Граница перед @: начало строки, пробел (включая U+2005) или открывающая скобка.
  const BEFORE = '(^|[\\s\\u2005\\u00a0([{\\u300c\\u300e"\'])';
  const AFTER = '(?=$|[\\s\\u2005\\u00a0.,!?;:，。！？、)\\]}\\u300d\\u300f])';

  function detectHits(text, names) {
    const hit = { personal: false, atAll: false, matchedName: '' };
    const src = String(text || '');
    for (const name of names) {
      if (!name) continue;
      const re = new RegExp(BEFORE + '@' + escapeReg(name) + AFTER, 'iu');
      if (re.test(src)) {
        hit.personal = true;
        hit.matchedName = name;
        break;
      }
    }
    if (new RegExp(BEFORE + '@(all|everyone|所有人)' + AFTER, 'iu').test(src)) {
      hit.atAll = true;
    }
    return hit;
  }

  function uniqueNames(selfName, extraNames) {
    const names = [];
    const push = (n) => {
      const t = String(n || '').trim();
      if (!t) return;
      if (names.some((x) => normName(x) === normName(t))) return;
      names.push(t);
    };
    push(selfName);
    (extraNames || []).forEach(push);
    return names;
  }

  /**
   * Сообщения, на которые в принципе можно ответить.
   * opts.replyToAtAll — включать ли чистые @all (без личного @имени).
   * opts.botTexts — тексты уже отправленных автоответов в этом чате.
   * Возвращает копии сообщений с полями id, mentionKind ("name"|"all"), matchedName.
   */
  function mentionCandidates(messages, opts) {
    opts = opts || {};
    const names = uniqueNames(opts.selfName, opts.extraNames);
    const botNorms = new Set((opts.botTexts || []).map(normText).filter(Boolean));
    const self = normName(opts.selfName);
    const out = [];
    (messages || []).forEach((m) => {
      if (!m) return;
      if (m.direction === 'outgoing' || m.direction === 'system') return;
      if (m.bot || isBotText(m.text)) return;
      if (self && normName(m.sender) === self) return;
      if (botNorms.has(normText(m.text))) return;
      const hit = detectHits(m.text, names);
      let kind = '';
      if (hit.personal) kind = 'name';
      else if (hit.atAll && opts.replyToAtAll) kind = 'all';
      else return;
      out.push(Object.assign({}, m, {
        mentionKind: kind,
        matchedName: hit.matchedName || '',
        id: mentionId(m)
      }));
    });
    return out;
  }

  // Все упоминания, включая @all, даже если на @all отвечать не будем.
  // Нужно, чтобы первый просмотр чата запомнил старые @all и не ответил на них позже.
  function mentionCandidatesForSeed(messages, opts) {
    return mentionCandidates(messages, Object.assign({}, opts, { replyToAtAll: true }));
  }

  function allowSend(now, lastAt, recentTimes, cooldownMs, maxPerMinute) {
    const nowMs = now || Date.now();
    const cool = cooldownMs == null ? 10000 : cooldownMs;
    if (cool > 0 && lastAt && nowMs - lastAt < cool) return false;
    const cap = maxPerMinute == null ? 6 : maxPerMinute;
    if (!cap) return true;
    const n = (recentTimes || []).filter((t) => t > nowMs - 60000).length;
    return n < cap;
  }

  const api = {
    BOT_MARK, isBotText, stripBot, normName, normText, hash, mentionId,
    detectHits, mentionCandidates, mentionCandidatesForSeed, allowSend
  };
  root.WeChatMentions = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
