import { test } from 'node:test';
import assert from 'node:assert/strict';
import { maskLog } from './diagnostics.mjs';

test('URL fica so com o host (sem caminho, query nem usuario:senha)', () => {
  assert.equal(maskLog('falha em https://hook.make.com/abc123?k=SEGREDO: 500'), 'falha em https://hook.make.com/…: 500');
  assert.equal(maskLog('proxy socks5://user:senha@1.2.3.4:1080'), 'proxy socks5://1.2.3.4/…');
  assert.equal(maskLog('convite https://chat.whatsapp.com/G7rvhgeEx8336'), 'convite https://chat.whatsapp.com/…');
});

test('telefone, @lid e jid de grupo mantem so os 4 ultimos digitos', () => {
  assert.equal(maskLog('jid=5521997700023@s.whatsapp.net'), 'jid=…0023@s.whatsapp.net');
  assert.equal(maskLog('lid=123456789012345@lid'), 'lid=…2345@lid');
  assert.equal(maskLog('120363012345678901@g.us'), '…8901@g.us');
});

test('data, codigo de queda e versao passam intactos', () => {
  const s = '2026-12-10T21:10:18.819Z [wa:1] conexao fechada: code=440 v0.7.8 [2,3000,1056491763]';
  assert.equal(maskLog(s), s.replace('1056491763', '…1763'));
});
