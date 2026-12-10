// Ciclo de vida da conexao (whatsapp.mjs) contra um Baileys falso.
// Rodar: node --test --experimental-test-module-mocks src/connection.test.mjs
import { test, mock, after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const sockets = [];
let saveCredsImpl = async () => {};
const DisconnectReason = { loggedOut: 401, badSession: 500, connectionReplaced: 440 };
const fakeBaileys = {
  makeWASocket: () => {
    const s = { ev: new EventEmitter(), authState: { creds: {} }, user: null, end() {}, logout: async () => {} };
    sockets.push(s);
    return s;
  },
  useMultiFileAuthState: async () => ({ state: { creds: {}, keys: {} }, saveCreds: () => saveCredsImpl() }),
  DisconnectReason,
  fetchLatestBaileysVersion: async () => ({ isLatest: true, version: [2, 3000, 1] }),
  jidNormalizedUser: (j) => j,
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
