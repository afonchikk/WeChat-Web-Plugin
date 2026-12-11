// Правила упоминаний: кого звать, кого не звать, и что не отвечает само себе.
const assert = require('assert');
const M = require('../extension/mentions.js');

function msg(over) {
  return Object.assign({
    chat: 'Group X', direction: 'incoming', sender: 'Alice',
    timeLabel: '18:01', type: 'text', text: '', msgId: '1', bot: false, isGroup: true
  }, over);
}

const base = { selfName: 'Sergey', extraNames: [], replyToAtAll: false, botTexts: [] };

function ids(list) { return list.map((m) => m.id + ':' + m.mentionKind); }

// Личное @имя, в том числе с разделителем WeChat U+2005 и со строчной буквы.
assert.deepStrictEqual(ids(M.mentionCandidates([msg({ text: '@Sergey привет', msgId: 'a' })], base)), ['id:a:name']);
assert.deepStrictEqual(ids(M.mentionCandidates([msg({ text: '@Sergey\u2005как дела', msgId: 'b' })], base)), ['id:b:name']);
assert.deepStrictEqual(ids(M.mentionCandidates([msg({ text: '@sergey, ты тут?', msgId: 'c' })], base)), ['id:c:name']);
assert.strictEqual(M.mentionCandidates([msg({ text: '(@Sergey) глянь', msgId: 'd' })], base).length, 1);

// Похожее имя, почта и чужой @ — не владельца.
assert.strictEqual(M.mentionCandidates([msg({ text: '@Sergei привет', msgId: 'e' })], base).length, 0);
assert.strictEqual(M.mentionCandidates([msg({ text: 'пиши на foo@Sergey.com', msgId: 'f' })], base).length, 0);
assert.strictEqual(M.mentionCandidates([msg({ text: '@Alice привет', msgId: 'g' })], base).length, 0);

// @all само по себе не личное. С флагом — отдельный вид. Вместе с именем — личное.
assert.strictEqual(M.mentionCandidates([msg({ text: '@所有人 собрание', msgId: 'h' })], base).length, 0);
assert.strictEqual(M.mentionCandidates([msg({ text: '@all hello', msgId: 'i' })], base).length, 0);
const atAll = M.mentionCandidates([msg({ text: '@所有人 собрание', msgId: 'j' })], Object.assign({}, base, { replyToAtAll: true }));
assert.strictEqual(atAll.length, 1);
assert.strictEqual(atAll[0].mentionKind, 'all');
const both = M.mentionCandidates([msg({ text: '@Sergey @所有人 гляньте', msgId: 'k' })], base);
assert.strictEqual(both.length, 1);
assert.strictEqual(both[0].mentionKind, 'name');

// Дополнительное прозвище из настроек.
const alias = M.mentionCandidates([msg({ text: '@Серёжа привет', msgId: 'l' })], Object.assign({}, base, { extraNames: ['Серёжа'] }));
assert.strictEqual(alias.length, 1);
assert.strictEqual(alias[0].matchedName, 'Серёжа');

// Свои сообщения, системные, метка автоответа и точный текст уже отправленного ответа.
assert.strictEqual(M.mentionCandidates([msg({ direction: 'outgoing', sender: 'Sergey', text: '@Sergey hello', msgId: 'm' })], base).length, 0);
assert.strictEqual(M.mentionCandidates([msg({ direction: 'incoming', sender: 'Sergey', text: '@Sergey hello', msgId: 'n' })], base).length, 0);
assert.strictEqual(M.mentionCandidates([msg({ direction: 'system', text: '@Sergey', msgId: 'o' })], base).length, 0);
assert.strictEqual(M.mentionCandidates([msg({ text: '@Sergey ещё' + M.BOT_MARK, msgId: 'p' })], base).length, 0);
assert.strictEqual(M.mentionCandidates([msg({ bot: true, text: '@Sergey ещё', msgId: 'q' })], base).length, 0);
assert.strictEqual(M.mentionCandidates(
  [msg({ text: '@Sergey Привет! Увидел.', msgId: 'r' })],
  Object.assign({}, base, { botTexts: ['@Sergey Привет! Увидел.'] })
).length, 0);
assert.strictEqual(M.mentionCandidates([msg({ text: '@Sergey Привет! Увидел.', msgId: 's' })], base).length, 1);

// Один и тот же msgId — один и тот же идентификатор, повторно не «новый».
const again = M.mentionCandidates([msg({ text: '@Sergey привет', msgId: 'a' })], base);
assert.strictEqual(again[0].id, 'id:a');

// Пауза между ответами и потолок в минуту.
const now = 1_000_000;
assert.strictEqual(M.allowSend(now, now - 1000, [], 10000, 6), false);
assert.strictEqual(M.allowSend(now, now - 1000, [], 0, 6), true);
assert.strictEqual(M.allowSend(now, 0, [now - 1000, now - 2000, now - 3000], 0, 3), false);
assert.strictEqual(M.allowSend(now, 0, [now - 1000], 0, 3), true);

console.log('mention_test ok');
