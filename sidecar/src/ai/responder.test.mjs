// node --test src/ai/responder.test.mjs — casamento de mencao/reply/anti-loop por @lid.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createResponder } from './responder.mjs';

const db = new DatabaseSync(':memory:');
db.exec('CREATE TABLE accounts (id INTEGER PRIMARY KEY, jid TEXT)');
db.exec("INSERT INTO accounts VALUES (1, '5511999990001@s.whatsapp.net'), (2, '5511999990002@s.whatsapp.net')");
const lids = { 1: '111111111111111@lid', 2: '222222222222222@lid' };
const wa = { getAccountState: (id) => ({ me: { jid: null, lid: lids[id] } }) };
const { mentionsUs, isOwnAccount } = createResponder(db, wa)._internals;

const msg = (ctx) => ({ account_id: 1, raw: { message: { extendedTextMessage: { contextInfo: ctx } } } });

test('mencao por @lid do chip que recebeu', () => {
  assert.equal(mentionsUs(msg({ mentionedJid: ['111111111111111@lid'] })), true);
});
test('mencao por telefone continua valendo', () => {
  assert.equal(mentionsUs(msg({ mentionedJid: ['5511999990001@s.whatsapp.net'] })), true);
});
test('mencao a outra pessoa nao dispara', () => {
  assert.equal(mentionsUs(msg({ mentionedJid: ['999@lid'] })), false);
});
test('reply a mensagem de qualquer chip nosso (por @lid)', () => {
  assert.equal(mentionsUs(msg({ participant: '222222222222222@lid' })), true);
});
test('anti-loop reconhece remetente @lid com sufixo de dispositivo', () => {
  assert.equal(isOwnAccount('222222222222222:3@lid'), true);
  assert.equal(isOwnAccount('333@lid'), false);
});
