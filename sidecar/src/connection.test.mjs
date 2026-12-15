// Ciclo de vida da conexao (whatsapp.mjs) contra um Baileys falso.
// Rodar: node --test --experimental-test-module-mocks src/connection.test.mjs
import { test, mock, after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const sockets = [];
const configs = [];
let saveCredsImpl = async () => {};
const DisconnectReason = { loggedOut: 401, badSession: 500, connectionReplaced: 440 };
const fakeBaileys = {
  makeWASocket: (config) => {
    configs.push(config);
    const s = {
      ev: new EventEmitter(), authState: { creds: {} }, user: { id: '5521900000000@s.whatsapp.net' }, end() {}, logout: async () => {},
      sendMessage: async (jid, content) => ({ key: { id: 'MSG' + sockets.length, remoteJid: jid, fromMe: true }, message: { conversation: content.text } }),
    };
    sockets.push(s);
    return s;
  },
  useMultiFileAuthState: async () => ({ state: { creds: {}, keys: {} }, saveCreds: () => saveCredsImpl() }),
  DisconnectReason,
  fetchLatestBaileysVersion: async () => ({ isLatest: true, version: [2, 3000, 1] }),
  jidNormalizedUser: (j) => j,
  // proto real nao cabe no mock; JSON basta para provar o caminho grava->le
  proto: { Message: { encode: (m) => ({ finish: () => Buffer.from(JSON.stringify(m)) }), decode: (b) => JSON.parse(Buffer.from(b).toString()) } },
};
mock.module('@whiskeysockets/baileys', { namedExports: fakeBaileys, defaultExport: fakeBaileys.makeWASocket });

const { openDatabase } = await import('./db.mjs');
const { createWhatsApp } = await import('./whatsapp.mjs');

const dir = mkdtempSync(join(tmpdir(), 'isi-conn-'));
const db = openDatabase(join(dir, 'test.db'));
const root = join(dir, 'wa-session');
const wa = createWhatsApp(db, root);
const credsFile = join(root, '1', 'creds.json');
const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));
const close = (code) => sockets.at(-1).ev.emit('connection.update', {
  connection: 'close', lastDisconnect: { error: { message: 'x', output: { statusCode: code } } },
});
after(async () => { await wa.logoutAccount(1); db.close(); rmSync(dir, { recursive: true, force: true }); });

test('Conectar com socket ja vivo nao cria um 2o socket (evita 440)', async () => {
  await wa.startAccount(1);
  await wa.startAccount(1);
  assert.equal(sockets.length, 1);
});

test('500 isolado nao apaga as credenciais e segue reconectando', async () => {
  mkdirSync(join(root, '1'), { recursive: true });
  writeFileSync(credsFile, '{}');
  close(500);
  await tick();
  assert.ok(existsSync(credsFile));
  assert.equal(wa.getAccountState(1).status, 'connecting');
});

test('500 repetido 3x sem abrir apaga as credenciais', async () => {
  await wa.startAccount(1); close(500); await tick(); // 2o
  assert.ok(existsSync(credsFile));
  await wa.startAccount(1); close(500); await tick(); // 3o
  assert.ok(!existsSync(credsFile));
  assert.equal(wa.getAccountState(1).status, 'disconnected');
});

test('falha ao gravar creds nao vira rejeicao sem tratamento', async () => {
  let unhandled = null;
  const onUnhandled = (r) => { unhandled = r; };
  process.on('unhandledRejection', onUnhandled);
  saveCredsImpl = async () => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }); };
  await wa.startAccount(1);
  sockets.at(-1).ev.emit('creds.update', {});
  await tick();
  process.off('unhandledRejection', onUnhandled);
  saveCredsImpl = async () => {};
  assert.equal(unhandled, null);
});

test('mensagem enviada e achada pelo getMessage (pedido de reenvio), mesmo apos reiniciar', async () => {
  await wa.startAccount(1);
  sockets.at(-1).ev.emit('connection.update', { connection: 'open' });
  await tick();
  const sent = await wa.sendDirect('5521911112222@s.whatsapp.net', 'oi lead');
  // recibo de reenvio chega com o jid @lid do lead: a busca e pelo id
  assert.deepEqual(await configs.at(-1).getMessage({ remoteJid: '999@lid', id: sent.key.id }), { conversation: 'oi lead' });
  const wa2 = createWhatsApp(db, root); // "reiniciou o app": cache em memoria do Baileys se perdeu
  await wa2.startAccount(1);
  assert.deepEqual(await configs.at(-1).getMessage({ id: sent.key.id }), { conversation: 'oi lead' });
  assert.equal(await configs.at(-1).getMessage({ id: 'NAO-EXISTE' }), undefined);
  await wa2.logoutAccount(1);
  // outro chip nao reenvia mensagem do chip 1
  const id2 = wa2.addAccount('Chip 2');
  await wa2.startAccount(id2);
  assert.equal(await configs.at(-1).getMessage({ id: sent.key.id }), undefined);
  await wa2.logoutAccount(id2);
});
