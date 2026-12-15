// Conexao WhatsApp via Baileys.
//
// Milestone 2 (multi-chip): este modulo agora e um POOL de sessoes. Cada conta
// (chip) tem seu proprio `sock`, estado, dir de auth (`wa-session/<accountId>/`)
// e ciclo de vida isolado. As funcoes "single-chip" (start/getState/sendContent…)
// continuam funcionando: operam na CONTA PRIMARIA (menor accountId), entao com
// 1 chip o comportamento e identico ao anterior.

import * as baileys from '@whiskeysockets/baileys';
import QRCode from 'qrcode';
import {
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  readdirSync,
  statSync,
  renameSync,
} from 'node:fs';
import { rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import https from 'node:https';
import { createRequire } from 'node:module';

// require em ESM — para libs opcionais de proxy (carregadas sob demanda na Fase B).
const require = createRequire(import.meta.url);

// Baileys publica como ESM/CJS; resolvemos os simbolos de forma robusta.
const makeWASocket = baileys.default ?? baileys.makeWASocket;
const {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  jidNormalizedUser,
  proto,
} = baileys;

// Logger silencioso compativel com a interface pino que a Baileys espera.
const silentLogger = {
  level: 'silent',
  trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {},
  child() { return silentLogger; },
};

const MAX_BACKOFF_MS = 30_000;
// Quedas seguidas antes de PARAR de reconectar e expor o motivo na UI, em vez de
// ficar "Estabelecendo conexao" para sempre (tipico de rede/firewall/AV bloqueando
// os servidores do WhatsApp). O usuario ve o erro e pode tentar de novo.
const MAX_RECONNECT_ATTEMPTS = 5;

// Depois das tentativas rapidas (que somam ~60s), a sessao NAO desiste de vez:
// passa a tentar de minuto em minuto, para sempre. Quedas transitorias —
// hibernacao, suspensao, trocar de Wi-Fi, internet do predio caindo — levam
// mais de 60s para se resolver, e desistir nelas deixava o chip morto ate
// alguem clicar em Conectar (sem chip, nao ha evento, logo nao ha webhook).
// Logout e badSession continuam parando de vez: esses exigem QR novo.
const SLOW_RETRY_MS = 60_000;
// 500 (badSession) seguidos, sem conexao aberta no meio, para tratar a sessao
// como corrompida e apagar as creds. Um 500 isolado e transitorio (ver close).
const BAD_SESSION_STREAK = 3;
// Quanto tempo uma mensagem enviada fica disponivel para reenvio (getMessage).
// shortcut: lead offline por mais que isso nao recebe o reenvio; subir se aparecer "Aguardando mensagem" antigo.
const SENT_KEEP_MS = 14 * 24 * 60 * 60 * 1000;
// Teto para a busca da versao do WhatsApp Web. Ver fetchWaVersion abaixo.
const VERSION_FETCH_TIMEOUT_MS = 5_000;
// Versao conhecida-boa do WhatsApp Web, capturada em 2026-08-17. FALLBACK quando
// nao da para buscar a mais recente (rede que bloqueia o GitHub). NAO usar a versao
// EMBUTIDA do Baileys 7.0.0-rc13 ([2,3000,1035194821]) como fallback: ela ja e
// REJEITADA pelo WhatsApp (code 405 Connection Failure) — era isso que deixava o
// chip sem QR em redes que bloqueiam o raw.githubusercontent.com. E `version:
// undefined` faz o makeWASocket quebrar (lê `.join` de undefined). Rebumpar esta
// constante quando o WhatsApp parar de aceita-la.
export const FALLBACK_WA_VERSION = [2, 3000, 1056491763];
const WA_VERSION_CACHE_FILE = 'wa-web-version.json';

function isValidWaVersion(v) {
  return Array.isArray(v) && v.length === 3 && v.every((n) => Number.isInteger(n));
}

function readCachedWaVersion(cachePath) {
  if (!cachePath || !existsSync(cachePath)) return null;
  try {
    const v = JSON.parse(readFileSync(cachePath, 'utf8'));
    return isValidWaVersion(v) ? v : null;
  } catch {
    return null;
  }
}

/// Resolve a versao do WhatsApp Web a passar ao makeWASocket. SEMPRE retorna uma
/// versao valida [x,y,z] — nunca undefined (que quebra o makeWASocket).
///   1. Tenta a mais recente via fetchLatestBaileysVersion, com TIMEOUT CURTO (ela
///      bate em raw.githubusercontent.com SEM timeout proprio; em redes que bloqueiam
///      o GitHub isso penduraria o start() ANTES de criar o socket). Deu certo =>
///      usa e guarda como "ultima versao boa" (cache) p/ aberturas offline futuras.
///   2. Falhou/timeout => usa a ultima versao boa cacheada, se houver.
///   3. Sem cache => usa a FALLBACK_WA_VERSION embutida no app (conhecida-boa).
export async function fetchWaVersion(cacheDir) {
  const cachePath = cacheDir ? join(cacheDir, WA_VERSION_CACHE_FILE) : null;
  let timer;
  try {
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('timeout')), VERSION_FETCH_TIMEOUT_MS);
    });
    const res = await Promise.race([fetchLatestBaileysVersion(), timeout]);
    // ATENCAO: fetchLatestBaileysVersion ENGOLE os proprios erros de rede e devolve
    // a versao EMBUTIDA (stale, rejeitada com 405) marcada com `isLatest:false` —
    // nao lanca. Por isso so confiamos no resultado quando `isLatest === true` (fetch
    // real bem-sucedido); caso contrario ignoramos e usamos nosso cache/fallback.
    if (res?.isLatest && isValidWaVersion(res.version)) {
      if (cachePath) {
        try { writeFileSync(cachePath, JSON.stringify(res.version)); } catch { /* cache best-effort */ }
      }
      return res.version;
    }
  } catch {
    /* timeout — cai para cache/fallback abaixo */
  } finally {
    clearTimeout(timer);
  }
  const cached = readCachedWaVersion(cachePath);
  const chosen = cached ?? FALLBACK_WA_VERSION;
  console.error(`[wa] versao WhatsApp Web offline — usando ${cached ? 'cache' : 'fallback'} ${JSON.stringify(chosen)}`);
  return chosen;
}

// ===========================================================================
//  LIMPEZA DE ALVOS — grupos que perderam o chip de origem
// ===========================================================================

// Remove linhas de `targets` por id, junto com o que as referencia.
// `schedule_targets.target_id -> targets.id` e FK: as entradas de agendamento
// que apontam para o grupo removido saem ANTES (senao o DELETE viola a FK) —
// mesmo tratamento que `removeAccount` ja da ao excluir um chip inteiro.
export function deleteTargetsByIds(db, ids) {
  if (!ids.length) return 0;
  let removed = 0;
  for (let i = 0; i < ids.length; i += 200) {
    const chunk = ids.slice(i, i + 200);
    const ph = chunk.map(() => '?').join(',');
    db.prepare(`DELETE FROM schedule_targets WHERE target_id IN (${ph})`).run(...chunk);
    removed += db.prepare(`DELETE FROM targets WHERE id IN (${ph})`).run(...chunk).changes;
  }
  return removed;
}

// Grupos cujo chip de origem nao existe mais (conta apagada, ou account_id nulo
// de bases antigas). `listTargets` ate os esconde da lista, mas /coverage,
// exportacao, planos e os agentes leem `targets` cru e os ressuscitariam —
// entao a remocao e definitiva, no banco.
export function pruneOrphanTargets(db) {
  const ids = db
    .prepare(
      'SELECT id FROM targets WHERE account_id IS NULL OR account_id NOT IN (SELECT id FROM accounts)'
    )
    .all()
    .map((r) => r.id);
  if (!ids.length) return 0;
  db.exec('BEGIN;');
  try {
    const n = deleteTargetsByIds(db, ids);
    db.exec('COMMIT;');
    console.error(`[wa] ${n} grupo(s) sem chip de origem removido(s).`);
    return n;
  } catch (e) {
    db.exec('ROLLBACK;');
    console.error(`[wa] falha ao remover grupos sem chip de origem: ${e?.message}`);
    return 0;
  }
}

// ===========================================================================
//  POOL — gerencia N sessoes (chips). API single-chip delega para a primaria.
// ===========================================================================

export function createWhatsApp(db, sessionRootDir) {
  const sessions = new Map(); // accountId -> sessao
  const handlers = { message: null, membership: null }; // compartilhados entre sessoes
  const getHandlers = () => handlers;

  mkdirSync(sessionRootDir, { recursive: true });
  migrateLegacySession(sessionRootDir);
  ensurePrimaryAccount(db);
  pruneOrphanTargets(db);

  const sessionDirFor = (accountId) => join(sessionRootDir, String(accountId));

  function getSession(accountId) {
    let s = sessions.get(accountId);
    if (!s) {
      s = createSession({ db, accountId, sessionDir: sessionDirFor(accountId), getHandlers });
      sessions.set(accountId, s);
    }
    return s;
  }

  // Conta primaria = menor id existente (a "conta principal" do fluxo 1-chip).
  function primaryId() {
    const row = db.prepare('SELECT id FROM accounts ORDER BY id LIMIT 1').get();
    return row?.id ?? 1;
  }
  const primary = () => getSession(primaryId());

  // Sincroniza TODOS os chips conectados (botao "Sincronizar agora" da UI —
  // a lista de alvos mistura os chips, entao a sync tambem precisa abranger todos).
  // Com 1 chip o comportamento e identico ao legado.
  async function syncAllTargets() {
    const ids = [...sessions.entries()]
      .filter(([, s]) => s.isConnected())
      .map(([id]) => id);
    if (ids.length === 0) throw new Error('WhatsApp nao conectado');
    const total = { synced: 0, admin: 0, communities: 0, pruned: 0, accounts: [] };
    for (const id of ids) {
      try {
        const r = await getSession(id).syncTargets();
        total.synced += r.synced;
        total.admin += r.admin;
        total.communities += r.communities;
        total.pruned += r.pruned ?? 0;
        total.accounts.push({ account_id: id, ...r });
      } catch (e) {
        console.error(`[wa] sync da conta ${id} falhou: ${e?.message}`);
        total.accounts.push({ account_id: id, error: e?.message ?? 'erro' });
      }
    }
    // Sobras de chips que nao existem mais no app (conta removida): somem aqui.
    total.pruned += pruneOrphanTargets(db);
    return total;
  }

  // Reconecta no arranque todas as contas com credenciais salvas.
  function bootReconnect() {
    const accts = db.prepare('SELECT id FROM accounts ORDER BY id').all();
    for (const a of accts) {
      if (existsSync(join(sessionDirFor(a.id), 'creds.json'))) {
        console.error(`[wa] conta ${a.id}: sessao salva — reconectando`);
        getSession(a.id).start();
      }
    }
  }

  // --- Gestao de contas (Fase B usa; util ja aqui) ---

  function listAccounts() {
    return db
      .prepare('SELECT id, label, jid, status, proxy_url, proxy_enabled FROM accounts ORDER BY id')
      .all()
      .map((a) => {
        const st = sessions.get(a.id)?.getState() ?? null;
        const admin = db
          .prepare("SELECT COUNT(*) AS n FROM targets WHERE account_id = ? AND is_admin = 1")
          .get(a.id).n;
        const groups = db
          .prepare('SELECT COUNT(*) AS n FROM targets WHERE account_id = ?')
          .get(a.id).n;
        return {
          id: a.id,
          label: a.label,
          jid: a.jid,
          proxy_url: a.proxy_url ?? null,
          proxy_enabled: !!a.proxy_enabled,
          status: st?.status ?? a.status ?? 'disconnected',
          qr: st?.qr ?? null,
          me: st?.me ?? null,
          last_error: st?.last_error ?? null,
          retrying: !!st?.retrying,
          groups,
          admin_groups: admin,
        };
      });
  }

  function addAccount(label) {
    const now = new Date().toISOString();
    const r = db
      .prepare("INSERT INTO accounts (label, status, created_at) VALUES (?, 'disconnected', ?)")
      .run(String(label || 'Novo chip').slice(0, 60), now);
    return r.lastInsertRowid;
  }

  async function removeAccount(accountId) {
    const s = sessions.get(accountId);
    if (s) await s.logout().catch(() => {});
    sessions.delete(accountId);
    await rm(sessionDirFor(accountId), { recursive: true, force: true }).catch(() => {});
    db.exec('BEGIN;');
    try {
      // Entradas de agendamento que apontam para GRUPOS deste chip
      // (FK schedule_targets.target_id -> targets.id): removidas ANTES dos
      // targets, senao o DELETE dos targets viola essa FK.
      db.prepare(
        'DELETE FROM schedule_targets WHERE target_id IN (SELECT id FROM targets WHERE account_id = ?)'
      ).run(accountId);
      // Demais referencias por account_id (FK -> accounts) sao DESVINCULADAS
      // (viram NULL): preserva agendamentos/regras/logs e satisfaz a FK para o
      // DELETE da conta nao falhar (NULL = conta primaria/desconhecida).
      for (const t of ['schedule_targets', 'schedules', 'automation_rules', 'automation_logs']) {
        db.prepare(`UPDATE ${t} SET account_id = NULL WHERE account_id = ?`).run(accountId);
      }
      // Grupos sincronizados deste chip.
      db.prepare('DELETE FROM targets WHERE account_id = ?').run(accountId);
      db.prepare('DELETE FROM accounts WHERE id = ?').run(accountId);
      db.exec('COMMIT;');
    } catch (e) {
      db.exec('ROLLBACK;');
      throw e;
    }
    // O pool nunca fica sem conta: o fluxo 1-chip depende de uma primária existir.
    ensurePrimaryAccount(db);
  }

  function setAccountProxy(accountId, proxyUrl, enabled) {
    db.prepare('UPDATE accounts SET proxy_url = ?, proxy_enabled = ? WHERE id = ?')
      .run(proxyUrl || null, enabled ? 1 : 0, accountId);
  }

  // Lista de alvos para a UI: só de chips CONECTADOS. Um chip desconectado não
  // mostra seus grupos em lugar nenhum do app (evita poluir com dados velhos de
  // sessões que saíram) — reaparecem sozinhos ao reconectar.
  function listTargets() {
    const connected = new Set(
      [...sessions.entries()].filter(([, s]) => s.isConnected()).map(([id]) => id)
    );
    return db
      .prepare(
        `SELECT t.id, t.account_id, t.jid, t.name, t.type, t.is_admin, t.last_synced_at, i.category, i.week
           FROM targets t LEFT JOIN group_info i ON i.jid = t.jid
          ORDER BY t.is_admin DESC, t.name COLLATE NOCASE`
      )
      .all()
      .filter((r) => r.account_id != null && connected.has(r.account_id));
  }

  return {
    // --- Pool / multi-chip ---
    listAccounts,
    addAccount,
    removeAccount,
    setAccountProxy,
    testProxy,
    bootReconnect,
    startAccount: (id) => getSession(id).start(),
    logoutAccount: (id) => getSession(id).logout(),
    getAccountState: (id) => getSession(id).getState(),
    syncTargetsForAccount: async (id) => {
      const r = await getSession(id).syncTargets();
      // Mesma varredura do botao global: grupos de chips que nao existem mais.
      return { ...r, pruned: (r.pruned ?? 0) + pruneOrphanTargets(db) };
    },
    syncAllTargets,
    isAccountConnected: (id) => getSession(id).isConnected(),
    accountSend: (id, jid, content) => getSession(id).sendContent(jid, content),
    accountReplyText: (id, jid, text, q) => getSession(id).replyText(jid, text, q),
    accountSendDirect: (id, to, text) => getSession(id).sendDirect(to, text),
    accountRemoveParticipant: (id, jid, p) => getSession(id).removeParticipant(jid, p),
    accountIsParticipantAdmin: (id, jid, p) => getSession(id).isParticipantAdmin(jid, p),
    accountDeleteMessage: (id, jid, key) => getSession(id).deleteMessage(jid, key),
    // --- Acoes em massa (bulk) por conta ---
    accountCreateGroup: (id, subject, ps) => getSession(id).createGroup(subject, ps),
    accountAddParticipants: (id, jid, ps) => getSession(id).addParticipants(jid, ps),
    accountPromoteParticipants: (id, jid, ps) => getSession(id).promoteParticipants(jid, ps),
    accountDemoteParticipants: (id, jid, ps) => getSession(id).demoteParticipants(jid, ps),
    accountGroupParticipants: (id, jid) => getSession(id).groupParticipants(jid),
    accountGroupMetadata: (id, jid) => getSession(id).groupMetadata(jid),
    accountGroupInviteCode: (id, jid) => getSession(id).groupInviteCode(jid),
    accountResolveGroupMembers: (id, jid, phones) => getSession(id).resolveGroupMembers(jid, phones),
    accountSetSubject: (id, jid, s) => getSession(id).setSubject(jid, s),
    accountSetDescription: (id, jid, d) => getSession(id).setDescription(jid, d),
    accountSetGroupPicture: (id, jid, buf) => getSession(id).setGroupPicture(jid, buf),
    accountGroupPicture: (id, jid) => getSession(id).groupPicture(jid),
    accountSetGroupSetting: (id, jid, setting) => getSession(id).setGroupSetting(jid, setting),
    accountSetMemberAddMode: (id, jid, mode) => getSession(id).setMemberAddMode(jid, mode),
    accountSetJoinApproval: (id, jid, mode) => getSession(id).setJoinApproval(jid, mode),
    accountOnWhatsApp: (id, phones) => getSession(id).onWhatsApp(phones),
    // Menor chip CONECTADO que e admin do grupo (executa as acoes em massa).
    adminAccountForGroup: (jid) => {
      const rows = db
        .prepare('SELECT account_id FROM targets WHERE jid = ? AND is_admin = 1 ORDER BY account_id')
        .all(jid);
      for (const r of rows) {
        if (r.account_id && getSession(r.account_id).isConnected()) return r.account_id;
      }
      return null;
    },
    // Menor chip CONECTADO membro do grupo (le metadata; nao precisa ser admin).
    memberAccountForGroup: (jid) => {
      const rows = db.prepare('SELECT DISTINCT account_id FROM targets WHERE jid = ? ORDER BY account_id').all(jid);
      for (const r of rows) {
        if (r.account_id && getSession(r.account_id).isConnected()) return r.account_id;
      }
      return null;
    },
    connectedAccountIds: () =>
      [...sessions.entries()].filter(([, s]) => s.isConnected()).map(([id]) => id),

    // --- Handlers compartilhados (todas as sessoes chamam) ---
    setMessageHandler: (fn) => { handlers.message = fn; },
    setMembershipHandler: (fn) => { handlers.membership = fn; },

    // --- Compat single-chip (operam na conta primaria) ---
    start: () => primary().start(),
    logout: () => primary().logout(),
    getState: () => primary().getState(),
    syncTargets: () => primary().syncTargets(),
    listTargets,
    sendContent: (jid, content) => primary().sendContent(jid, content),
    isConnected: () => primary().isConnected(),
    replyText: (jid, text, q) => primary().replyText(jid, text, q),
    sendDirect: (to, text) => primary().sendDirect(to, text),
    removeParticipant: (jid, p) => primary().removeParticipant(jid, p),
    isParticipantAdmin: (jid, p) => primary().isParticipantAdmin(jid, p),
    deleteMessage: (jid, key) => primary().deleteMessage(jid, key),
  };
}

// ===========================================================================
//  SESSAO — uma conexao Baileys isolada (um chip).
// ===========================================================================

function createSession({ db, accountId, sessionDir, getHandlers }) {
  let sock = null;
  let starting = false;
  let reconnectAttempts = 0;
  let reconnectTimer = null;
  let badSessionStreak = 0; // 500 seguidos sem 'open' no meio
  let lastSentPrune = 0;

  // Todo envio passa por aqui: guarda o proto enviado para o getMessage do
  // Baileys responder aos pedidos de reenvio ("Aguardando mensagem" no lead).
  async function send(jid, content, opts) {
    const sent = await sock.sendMessage(jid, content, opts);
    try {
      if (sent?.key?.id && sent.message) {
        const now = Date.now();
        db.prepare(
          'INSERT OR REPLACE INTO sent_messages (msg_id, account_id, remote_jid, message, created_at) VALUES (?, ?, ?, ?, ?)'
        ).run(sent.key.id, accountId, sent.key.remoteJid ?? jid, proto.Message.encode(sent.message).finish(), now);
        if (now - lastSentPrune > 6 * 60 * 60 * 1000) {
          lastSentPrune = now;
          db.prepare('DELETE FROM sent_messages WHERE created_at < ?').run(now - SENT_KEEP_MS);
        }
      }
    } catch (e) {
      console.error(`[wa:${accountId}] nao guardou a mensagem enviada p/ reenvio: ${e?.message}`);
    }
    return sent;
  }

  // Busca por id + chip. Nao confere o destinatario: o recibo de reenvio pode vir
  // com o jid @lid, diferente do @s.whatsapp.net do envio; o id e aleatorio e so
  // quem recebeu a mensagem o conhece (o cache interno do Baileys tambem nao checa).
  async function getMessage(key) {
    try {
      const row = key?.id && db
        .prepare('SELECT message FROM sent_messages WHERE msg_id = ? AND account_id = ?')
        .get(key.id, accountId);
      if (row) return proto.Message.decode(row.message);
      console.error(`[wa:${accountId}] pedido de reenvio da msg ${key?.id} sem registro (enviada fora do app ou expirada)`);
    } catch (e) {
      console.error(`[wa:${accountId}] getMessage falhou: ${e?.message}`);
    }
    return undefined;
  }

  // Caches para enriquecer os webhooks: nome (pushName/contatos) e telefone por id.
  const nameById = new Map();
  const phoneById = new Map();
  // Nomes de grupo vindos do chat list (history sync / chats.upsert / groups.update).
  // Fallback do sync: alguns grupos vem com subject vazio na metadata query
  // (quirk pos-migracao @lid), mas o chat list traz o nome que o usuario ve no app.
  const groupNameById = new Map();

  const state = {
    status: 'disconnected', // disconnected | connecting | qr | connected
    qr: null,
    me: null,
    last_error: null,
    retrying: false, // true = desconectado mas ainda tentando sozinho
  };

  function getState() {
    return { account_id: accountId, status: state.status, qr: state.qr, me: state.me, last_error: state.last_error, retrying: state.retrying };
  }

  async function start() {
    // `sock` vivo (connecting/qr/connected) = ja ha conexao: um 2o socket com as
    // MESMAS creds faz o servidor derrubar um deles com 440 (connectionReplaced),
    // que nao reconecta. Acontecia com "Conectar" clicado na janela entre o timer
    // de reconexao disparar e o polling da UI (1,5s) refletir "connecting".
    if (starting || sock) return;
    // Mata uma re-tentativa lenta pendente: vamos conectar agora de qualquer
    // forma, e um timer orfao dispararia no meio da conexao manual.
    clearTimeout(reconnectTimer);
    starting = true;
    state.retrying = false;
    state.status = 'connecting';
    state.qr = null;
    state.last_error = null;

    try {
      mkdirSync(sessionDir, { recursive: true });
      const { state: authState, saveCreds } = await useMultiFileAuthState(sessionDir);
      // Nunca pendura e nunca retorna versao invalida: timeout curto + cache +
      // fallback conhecido-bom (ver fetchWaVersion). Cache fica na raiz do wa-session.
      const version = await fetchWaVersion(dirname(sessionDir));

      sock = makeWASocket({
        version,
        auth: authState,
        logger: silentLogger,
        browser: ['isigroup', 'Chrome', '1.0'],
        markOnlineOnConnect: false,
        getMessage,
        ...proxyAgentFor(db, accountId), // { agent, fetchAgent } quando ha proxy
      });

      // saveCreds rejeita se o writeFile falhar (antivirus/EBUSY no Windows) e o
      // ev do Baileys e um EventEmitter comum: sem catch, derrubava o processo.
      // Re-tenta 1x; o proximo creds.update regrava o objeto inteiro de qualquer forma.
      sock.ev.on('creds.update', () => saveCreds().catch((e) => {
        console.error(`[wa:${accountId}] falha ao gravar creds (${e?.code ?? e?.message}); re-tentando em 2s`);
        setTimeout(() => saveCreds().catch((e2) =>
          console.error(`[wa:${accountId}] creds nao gravadas: ${e2?.code ?? e2?.message}`)
        ), 2000);
      }));
      sock.ev.on('connection.update', (u) => onConnectionUpdate(u).catch((e) =>
        console.error(`[wa:${accountId}] erro no connection.update:`, e?.message)
      ));

      // Mensagens recebidas (gatilho 'message'). So grupos, ignora as proprias.
      sock.ev.on('messages.upsert', ({ messages, type }) => {
        const messageHandler = getHandlers().message;
        if (type !== 'notify' || !messageHandler) return;
        for (const m of messages) {
          if (m.key?.fromMe) continue;
          const j = m.key?.remoteJid;
          if (!j || !j.endsWith('@g.us')) continue;
          const sender = m.key.participant ?? null;
          if (sender && m.pushName) nameById.set(sender, m.pushName);
          const info = {
            account_id: accountId,
            msg_id: m.key?.id ?? null,
            jid: j,
            sender,
            phone: (sender && phoneById.get(sender)) || null,
            name: m.pushName || (sender && nameById.get(sender)) || null,
            text: extractText(m),
            raw: m,
          };
          if (info.text) {
            Promise.resolve(messageHandler(info)).catch((e) =>
              console.error(`[wa:${accountId}] erro no handler de mensagem:`, e?.message)
            );
          }
        }
      });

      // Atualizacoes de contatos -> cacheia nomes (para join/leave).
      const cacheContacts = (contacts) => {
        for (const c of contacts ?? []) {
          const nm = c.name || c.notify || c.verifiedName;
          if (c.id && nm) nameById.set(c.id, nm);
        }
      };
      sock.ev.on('contacts.upsert', cacheContacts);
      sock.ev.on('contacts.update', cacheContacts);

      // Nomes de grupo do chat list — fallback para subject vazio na metadata.
      const cacheGroupChats = (chats) => {
        for (const c of chats ?? []) {
          const nm = (c.name ?? '').trim();
          if (c.id?.endsWith('@g.us') && nm) groupNameById.set(c.id, nm);
        }
      };
      const cacheGroupMeta = (groups) => {
        for (const g of groups ?? []) {
          const nm = (g.subject ?? '').trim();
          if (g.id?.endsWith('@g.us') && nm) groupNameById.set(g.id, nm);
        }
      };
      sock.ev.on('chats.upsert', cacheGroupChats);
      sock.ev.on('chats.update', cacheGroupChats);
      sock.ev.on('groups.upsert', cacheGroupMeta);
      sock.ev.on('groups.update', cacheGroupMeta);
      sock.ev.on('messaging-history.set', (h) => {
        cacheContacts(h?.contacts);
        cacheGroupChats(h?.chats);
      });

      // Entrada/saida de membros (gatilhos 'join'/'leave').
      sock.ev.on('group-participants.update', (ev) => {
        const membershipHandler = getHandlers().membership;
        if (!membershipHandler) return;
        const jid = ev?.id;
        const action = ev?.action; // add | remove | promote | demote
        const eventType = action === 'add' ? 'join' : action === 'remove' ? 'leave' : null;
        if (!jid || !eventType) return;
        for (const participant of ev.participants ?? []) {
          const id = typeof participant === 'object' ? participant.id : participant;
          const phone =
            digitsOnly(typeof participant === 'object' ? participant.phoneNumber : null) ||
            phoneById.get(id) ||
            (typeof id === 'string' && id.includes('@s.whatsapp.net') ? digitsOnly(id) : null);
          if (id && phone) phoneById.set(id, phone);
          const info = { account_id: accountId, jid, sender: id, phone, name: (id && nameById.get(id)) || null };
          Promise.resolve(membershipHandler(eventType, info)).catch((e) =>
            console.error(`[wa:${accountId}] erro no handler de membership:`, e?.message)
          );
        }
      });
    } catch (err) {
      // Socket criado pela metade nao pode ficar vivo nem travar o guard do start().
      try { sock?.end?.(undefined); } catch { /* ja morto */ }
      sock = null;
      state.status = 'disconnected';
      state.last_error = err?.message ?? String(err);
      console.error(`[wa:${accountId}] falha ao iniciar:`, state.last_error);
    } finally {
      starting = false;
    }
  }

  async function onConnectionUpdate(u) {
    const { connection, lastDisconnect, qr } = u;

    if (qr) {
      state.status = 'qr';
      state.qr = await QRCode.toDataURL(qr);
      db.prepare("UPDATE accounts SET status = 'qr_pending' WHERE id = ?").run(accountId);
    }

    if (connection === 'open') {
      reconnectAttempts = 0;
      badSessionStreak = 0;
      state.retrying = false;
      clearTimeout(reconnectTimer);
      state.status = 'connected';
      state.qr = null;
      state.last_error = null;
      const credsMe = sock.authState?.creds?.me ?? {};
      const rawLid = sock.user?.lid ?? credsMe.lid ?? null;
      state.me = {
        jid: jidNormalizedUser(sock.user?.id ?? credsMe.id ?? ''),
        lid: rawLid ? jidNormalizedUser(rawLid) : null,
        name: sock.user?.name ?? credsMe.name ?? null,
      };
      updateAccountOnConnect(state.me);
      console.error(`[wa:${accountId}] conectado: jid=${state.me.jid} lid=${state.me.lid ?? '—'}`);
    }

    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode;
      const loggedOut = code === DisconnectReason.loggedOut;
      // 500 e o codigo PADRAO do Baileys para qualquer stream:error sem codigo
      // conhecido e para <failure> sem motivo — nao prova sessao corrompida.
      // Apagar as creds no 1o 500 desvinculava chips saudaveis (pedia QR de novo).
      // So apaga se o 500 se repetir sem nenhuma conexao aberta entre eles.
      badSessionStreak = code === DisconnectReason.badSession ? badSessionStreak + 1 : 0;
      const badSession = badSessionStreak >= BAD_SESSION_STREAK;
      console.error(`[wa:${accountId}] conexao fechada: code=${code ?? '?'} motivo="${lastDisconnect?.error?.message ?? '?'}"`);
      state.me = null;
      sock = null;

      if (loggedOut || badSession) {
        // Credenciais inutilizaveis — aparelho desvinculado (logout) OU sessao
        // corrompida (badSession). Apaga o wa-session para o proximo "Conectar"
        // gerar um QR NOVO, em vez de reusar creds mortas que o servidor rejeita
        // sem emitir QR (ficaria "connecting" eterno). badSession antes so caia no
        // else e reconectava recarregando as MESMAS creds ruins — loop sem QR.
        state.status = 'disconnected';
        state.qr = null;
        state.retrying = false;
        reconnectAttempts = 0;
        clearTimeout(reconnectTimer); // nao re-tentar: precisa de QR novo
        db.prepare("UPDATE accounts SET status = 'disconnected' WHERE id = ?").run(accountId);
        rm(sessionDir, { recursive: true, force: true }).catch(() => {});
        const motivo = loggedOut ? 'logout' : 'sessao corrompida (badSession)';
        console.error(`[wa:${accountId}] ${motivo} — credenciais limpas p/ novo QR.`);
      } else if (code === DisconnectReason.connectionReplaced) {
        // 440: as MESMAS credenciais conectaram em outro processo (app aberto 2x,
        // outro PC com a pasta copiada). Reconectar aqui derruba o outro, que
        // reconecta e derruba este — ping-pong eterno. Para e deixa o outro ficar.
        state.status = 'disconnected';
        state.qr = null;
        state.retrying = false;
        reconnectAttempts = 0;
        clearTimeout(reconnectTimer);
        state.last_error =
          'Esta sessão foi aberta em outro lugar (code 440). Feche outras janelas do isigroup ' +
          '(veja no Gerenciador de Tarefas) e clique em Conectar.';
        db.prepare("UPDATE accounts SET status = 'disconnected' WHERE id = ?").run(accountId);
        console.error(`[wa:${accountId}] sessao substituida por outra conexao (440) — sem auto-reconexao.`);
      } else if (reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
        // Esgotou as tentativas rapidas. NAO desiste: desacelera para 1/min e
        // segue tentando, para se curar sozinho quando a rede voltar. O erro
        // continua visivel na UI para o problema nao passar despercebido.
        state.status = 'disconnected';
        state.qr = null;
        state.retrying = true;
        state.last_error =
          `Sem conexão (code ${code ?? '?'}). Tentando reconectar a cada minuto — ` +
          `se persistir, verifique internet, firewall ou antivírus.`;
        db.prepare("UPDATE accounts SET status = 'disconnected' WHERE id = ?").run(accountId);
        console.error(`[wa:${accountId}] tentativas rapidas esgotadas (code ${code}); re-tentando a cada ${SLOW_RETRY_MS / 1000}s.`);
        clearTimeout(reconnectTimer);
        reconnectTimer = setTimeout(() => start(), SLOW_RETRY_MS);
      } else {
        state.status = 'connecting';
        reconnectAttempts += 1;
        const delay = Math.min(MAX_BACKOFF_MS, 1000 * 2 ** reconnectAttempts);
        console.error(`[wa:${accountId}] queda (code ${code}); reconectando em ${delay}ms (tentativa ${reconnectAttempts}/${MAX_RECONNECT_ATTEMPTS})`);
        clearTimeout(reconnectTimer);
        reconnectTimer = setTimeout(() => start(), delay);
      }
    }
  }

  async function logout() {
    clearTimeout(reconnectTimer);
    try {
      if (sock) await sock.logout();
    } catch {
      /* ignora — vamos limpar a sessao de qualquer forma */
    }
    sock = null;
    state.status = 'disconnected';
    state.qr = null;
    state.me = null;
    state.retrying = false;
    reconnectAttempts = 0;
    await rm(sessionDir, { recursive: true, force: true }).catch(() => {});
    db.prepare("UPDATE accounts SET status = 'disconnected' WHERE id = ?").run(accountId);
  }

  function updateAccountOnConnect(me) {
    // Numero DIFERENTE no mesmo slot de chip (perdeu o chip e leu o QR com
    // outro): os grupos gravados eram do numero anterior e ficaram sem dono.
    // Apaga ja na conexao — nao precisa esperar a proxima sync para sumir.
    const prev = db.prepare('SELECT jid FROM accounts WHERE id = ?').get(accountId);
    // Normaliza os dois lados: a coluna ja e gravada normalizada, mas um jid
    // legado com sufixo de dispositivo (`:12@...`) nao pode passar por "mudou".
    const prevJid = prev?.jid ? jidNormalizedUser(prev.jid) : null;
    if (prevJid && me.jid && prevJid !== me.jid) {
      const ids = db
        .prepare('SELECT id FROM targets WHERE account_id = ?')
        .all(accountId)
        .map((t) => t.id);
      if (ids.length) {
        db.exec('BEGIN;');
        try {
          deleteTargetsByIds(db, ids);
          db.exec('COMMIT;');
          console.error(
            `[wa:${accountId}] numero mudou (${maskId(prevJid)} -> ${maskId(me.jid)}): ` +
              `${ids.length} grupo(s) do numero anterior removido(s).`
          );
        } catch (e) {
          db.exec('ROLLBACK;');
          console.error(`[wa:${accountId}] falha ao limpar grupos do numero anterior: ${e?.message}`);
        }
      }
    }

    const r = db
      .prepare("UPDATE accounts SET jid = ?, label = COALESCE(label, ?), session_path = ?, status = 'connected' WHERE id = ?")
      .run(me.jid, me.name ?? 'Conta principal', sessionDir, accountId);
    // Salvaguarda: se a linha sumiu (ex.: banco recriado), recria.
    if (r.changes === 0) {
      db.prepare("INSERT INTO accounts (id, label, jid, session_path, status, created_at) VALUES (?,?,?,?, 'connected', ?)")
        .run(accountId, me.name ?? 'Conta principal', me.jid, sessionDir, new Date().toISOString());
    }
  }

  // --- Sincronizacao de alvos (desta conta) ---

  async function syncTargets() {
    if (state.status !== 'connected' || !sock) {
      throw new Error('WhatsApp nao conectado');
    }
    const myIds = new Set([state.me.jid, state.me.lid].filter(Boolean));
    const isMe = (id) => !!id && myIds.has(jidNormalizedUser(id));
    const meta = await sock.groupFetchAllParticipating();
    const now = new Date().toISOString();

    // Nomes ja conhecidos (qualquer chip): se o WhatsApp nao devolver o subject
    // nesta sync (metadata parcial / rate limit), preservamos o nome anterior
    // em vez de rebaixar para "(sem nome)". Prefere o nome do proprio chip.
    const knownNames = new Map();
    for (const r of db
      .prepare("SELECT account_id, jid, name FROM targets WHERE name <> '' AND name <> '(sem nome)'")
      .all()) {
      if (!knownNames.has(r.jid) || r.account_id === accountId) knownNames.set(r.jid, r.name);
    }

    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    const debug = [];
    const rows = [];
    for (const g of Object.values(meta)) {
      const participants = g.participants ?? [];
      const mine = participants.find((p) => isMe(p.id) || isMe(p.jid) || isMe(p.lid));
      const isAdmin = mine && (mine.admin === 'admin' || mine.admin === 'superadmin') ? 1 : 0;

      let name = (g.subject ?? '').trim();
      let nameSource = 'batch';
      if (!name && (g.notify ?? '').trim()) {
        // `notify` = nome de exibicao do chat — presente em grupos sem subject definido.
        name = g.notify.trim();
        nameSource = 'notify';
      }
      if (!name && groupNameById.has(g.id)) {
        // Nome visto no chat list (history sync / chats.upsert) — o que o usuario ve no app.
        name = groupNameById.get(g.id);
        nameSource = 'chat-cache';
      }
      if (!name) {
        // groupMetadata individual falha com rate-overlimit em rajada; retry com pausa.
        for (let attempt = 1; attempt <= 3; attempt++) {
          try {
            const full = await sock.groupMetadata(g.id);
            name = (full?.subject ?? '').trim();
            if (name) nameSource = 'metadata';
            break; // chamada ok: retry so ajuda em erro (rate limit)
          } catch (e) {
            console.error(
              `[wa:${accountId}] groupMetadata falhou para ${g.id} (tentativa ${attempt}): ${e?.message}`
            );
            if (attempt < 3) await sleep(600 * attempt);
          }
        }
      }
      if (!name && knownNames.has(g.id)) {
        name = knownNames.get(g.id);
        nameSource = 'previous';
      }
      if (!name) {
        name = '(sem nome)';
        nameSource = 'fallback';
      }

      debug.push({
        jid: g.id,
        name,
        name_source: nameSource,
        type: classifyTarget(g),
        self_found: !!mine,
        self_admin: mine?.admin ?? null,
        self_raw: mine ? maskId(mine.id ?? mine.jid ?? mine.lid) : null,
        domains: [...new Set(participants.map((p) => domainOf(p.id ?? p.jid ?? p.lid)))],
        ...pickCommunityFlags(g),
        // Sem nome em nenhuma fonte: despeja os campos crus para diagnostico.
        ...(nameSource === 'fallback'
          ? {
              raw: {
                subject: g.subject ?? null,
                notify: g.notify ?? null,
                desc: g.desc ?? null,
                subjectOwner: g.subjectOwner ?? null,
                subjectTime: g.subjectTime ?? null,
                creation: g.creation ?? null,
                size: g.size ?? null,
                keys: Object.keys(g),
              },
            }
          : {}),
      });

      rows.push({
        account_id: accountId,
        jid: g.id,
        name,
        type: classifyTarget(g),
        is_admin: isAdmin,
        // Grupo "so admins enviam": membro comum nao consegue postar.
        announce: g.announce ? 1 : 0,
        last_synced_at: now,
        member_count: participants.length || (Number.isInteger(g.size) ? g.size : null),
      });
    }

    const comm = rows.filter((r) => r.type !== 'group');
    console.error(
      `[wa:${accountId}] sync: ${rows.length} grupos (${rows.filter((r) => r.is_admin).length} admin, ${comm.length} de comunidade).`
    );

    try {
      const debugPath = join(dirname(sessionDir), `last-sync-debug-${accountId}.json`);
      writeFileSync(
        debugPath,
        JSON.stringify({ me: { jid: state.me.jid, lid: state.me.lid }, groups: debug }, null, 2)
      );
    } catch (e) {
      console.error(`[wa:${accountId}] falha ao gravar debug:`, e?.message);
    }

    const upsert = db.prepare(`
      INSERT INTO targets (account_id, jid, name, type, is_admin, announce, last_synced_at)
      VALUES (@account_id, @jid, @name, @type, @is_admin, @announce, @last_synced_at)
      ON CONFLICT(account_id, jid) DO UPDATE SET
        name = excluded.name,
        type = excluded.type,
        is_admin = excluded.is_admin,
        announce = excluded.announce,
        last_synced_at = excluded.last_synced_at
    `);

    // O que este chip tinha no banco e NAO veio nesta sync: ele saiu do grupo,
    // o grupo acabou, ou os registros eram de um numero anterior neste mesmo
    // slot de chip. Em qualquer caso o grupo perdeu o chip de origem e some —
    // `groupFetchAllParticipating` e a lista completa do chip, nao um delta.
    const seen = new Set(rows.map((r) => r.jid));
    const staleIds = db
      .prepare('SELECT id, jid FROM targets WHERE account_id = ?')
      .all(accountId)
      .filter((r) => !seen.has(r.jid))
      .map((r) => r.id);

    // Guarda: 0 grupos vindos do WhatsApp com alvos no banco e quase sempre
    // sync parcial / rate limit, nao "o chip saiu de tudo" — nao poda nesse
    // caso (apagar 400 grupos por um fetch vazio seria irreversivel).
    const suspectEmpty = rows.length === 0 && staleIds.length > 0;
    if (suspectEmpty) {
      console.error(
        `[wa:${accountId}] sync devolveu 0 grupos com ${staleIds.length} no banco — ` +
          'poda adiada (provavel sync parcial).'
      );
    }

    db.exec('BEGIN;');
    try {
      for (const r of rows) {
        upsert.run({
          account_id: r.account_id,
          jid: r.jid,
          name: r.name,
          type: r.type,
          is_admin: r.is_admin,
          announce: r.announce,
          last_synced_at: r.last_synced_at,
        });
      }
      if (!suspectEmpty) deleteTargetsByIds(db, staleIds);
      // Tamanho do grupo (redirecionamento isiLink). A lista completa de
      // participantes ja veio no fetch — de graca.
      for (const r of rows) if (r.member_count != null) saveMemberCount(db, r.jid, r.member_count, now);
      db.exec('COMMIT;');
    } catch (e) {
      db.exec('ROLLBACK;');
      throw e;
    }

    const pruned = suspectEmpty ? 0 : staleIds.length;
    if (pruned) {
      console.error(`[wa:${accountId}] ${pruned} grupo(s) obsoleto(s) removido(s) desta conta.`);
    }

    return {
      synced: rows.length,
      admin: rows.filter((r) => r.is_admin).length,
      communities: comm.length,
      pruned,
    };
  }

  // Envio generico (texto/midia/enquete). Suporta @all (mencao oculta) e preview de link.
  async function sendContent(jid, content) {
    if (state.status !== 'connected' || !sock) {
      throw new Error('WhatsApp nao conectado');
    }

    let payload = content;
    const mentionText = typeof content.text === 'string' ? content.text : content.caption;

    if (jid.endsWith('@g.us') && typeof mentionText === 'string' && hasAllMention(mentionText)) {
      try {
        const md = await sock.groupMetadata(jid);
        const mentions = (md.participants ?? []).map((p) => p.id).filter(Boolean);
        payload = { ...payload, mentions };
        console.error(`[wa:${accountId}] @all em ${jid}: ${mentions.length} mencao(es) oculta(s)`);
      } catch (e) {
        console.error(`[wa:${accountId}] @all: falha ao buscar participantes de ${jid}: ${e?.message}`);
      }
    }

    if (typeof payload.text === 'string' && hasUrl(payload.text)) {
      payload = { ...payload, generateHighQualityLinkPreview: true };
    }

    return send(jid, payload);
  }

  function isConnected() {
    return state.status === 'connected' && !!sock;
  }

  async function replyText(jid, text, quotedKeyOrMsg) {
    if (!isConnected()) throw new Error('WhatsApp nao conectado');
    const opts = quotedKeyOrMsg ? { quoted: quotedKeyOrMsg } : {};
    return send(jid, { text }, opts);
  }

  async function sendDirect(toJid, text) {
    if (!isConnected()) throw new Error('WhatsApp nao conectado');
    return send(toJid, { text });
  }

  async function removeParticipant(jid, participant) {
    if (!isConnected()) throw new Error('WhatsApp nao conectado');
    return sock.groupParticipantsUpdate(jid, [participant], 'remove');
  }

  // Apaga (revoga) uma mensagem no grupo. Apagar mensagem de outro membro exige
  // que este chip seja admin (regra do WhatsApp). `key` = m.key do evento recebido.
  async function deleteMessage(jid, key) {
    if (!isConnected()) throw new Error('WhatsApp nao conectado');
    return send(jid, { delete: key });
  }

  async function isParticipantAdmin(jid, participant) {
    if (!isConnected()) return false;
    const md = await sock.groupMetadata(jid);
    const p = (md.participants ?? []).find(
      (x) => x.id === participant || x.jid === participant || x.lid === participant
    );
    return !!p && (p.admin === 'admin' || p.admin === 'superadmin');
  }

  // --- Acoes em massa (bulk): operacoes de grupo/participantes ---
  // Requerem admin (regra do WhatsApp). Retornam o resultado cru da Baileys.

  // Cria um grupo com os participantes iniciais (jids <telefone>@s.whatsapp.net).
  // Retorna a metadata do grupo criado (inclui id e a lista de quem de fato
  // entrou — contatos com privacidade restrita podem ficar de fora).
  async function createGroup(subject, participants) {
    if (!isConnected()) throw new Error('WhatsApp nao conectado');
    return sock.groupCreate(subject, participants ?? []);
  }

  // Adiciona participantes (por jid <telefone>@s.whatsapp.net). Retorna a lista
  // de status por participante ([{ status, jid }]) — o chamador interpreta.
  async function addParticipants(jid, participants) {
    if (!isConnected()) throw new Error('WhatsApp nao conectado');
    return sock.groupParticipantsUpdate(jid, participants, 'add');
  }
  async function promoteParticipants(jid, participants) {
    if (!isConnected()) throw new Error('WhatsApp nao conectado');
    return sock.groupParticipantsUpdate(jid, participants, 'promote');
  }
  async function demoteParticipants(jid, participants) {
    if (!isConnected()) throw new Error('WhatsApp nao conectado');
    return sock.groupParticipantsUpdate(jid, participants, 'demote');
  }
  // Metadata atual do grupo (tamanho real, para o redirecionamento isiLink).
  async function groupMetadata(jid) {
    if (!isConnected()) throw new Error('WhatsApp nao conectado');
    return sock.groupMetadata(jid);
  }
  // Codigo do link de convite (https://chat.whatsapp.com/<codigo>). Exige admin.
  async function groupInviteCode(jid) {
    if (!isConnected()) throw new Error('WhatsApp nao conectado');
    return sock.groupInviteCode(jid);
  }

  // Participantes atuais do grupo (para mapear telefone -> id do membro).
  async function groupParticipants(jid) {
    if (!isConnected()) throw new Error('WhatsApp nao conectado');
    const md = await sock.groupMetadata(jid);
    return md.participants ?? [];
  }

  // Resolve telefones -> id do participante DENTRO do grupo, contornando o @lid.
  // Retorna { [telefone]: idDoParticipante | null }. Estrategia:
  //  1) casa pelo phoneNumber da metadata (quando o WhatsApp entrega);
  //  2) para os que faltarem, usa o mapa PN->LID do Baileys (getLIDsForPNs) e
  //     casa pelo LID — porque em grupos @lid o participante NAO traz o telefone.
  async function resolveGroupMembers(jid, phones) {
    if (!isConnected()) throw new Error('WhatsApp nao conectado');
    const md = await sock.groupMetadata(jid);
    const parts = md.participants ?? [];
    const store = sock.signalRepository?.lidMapping;

    const byPhone = new Map(); // telefone(digitos) -> id do participante
    const byLidUser = new Map(); // usuario do lid (sem device) -> id do participante

    // (1) direto da metadata: phoneNumber e lid de cada participante.
    for (const p of parts) {
      const id = p.id ?? p.jid ?? p.lid;
      if (!id) continue;
      const ph =
        digitsOnly(p.phoneNumber) ||
        (typeof p.jid === 'string' && p.jid.includes('@s.whatsapp.net') ? digitsOnly(p.jid) : null) ||
        (typeof p.id === 'string' && p.id.includes('@s.whatsapp.net') ? digitsOnly(p.id) : null);
      if (ph) for (const v of phoneVariants(ph)) if (!byPhone.has(v)) byPhone.set(v, id);
      const lu = lidUserOf(p.lid) ?? lidUserOf(p.id);
      if (lu && !byLidUser.has(lu)) byLidUser.set(lu, id);
    }

    // (2) reverso (LID -> telefone) para participantes @lid sem telefone: o
    // participante ja e conhecido pela sessao, entao esse mapa costuma resolver.
    if (store?.getPNForLID) {
      for (const p of parts) {
        const id = p.id ?? p.jid ?? p.lid;
        const lidJid =
          typeof p.lid === 'string' && p.lid.includes('@lid') ? p.lid
          : typeof p.id === 'string' && p.id.includes('@lid') ? p.id
          : null;
        if (!id || !lidJid) continue;
        try {
          const d = digitsOnly(await store.getPNForLID(lidJid));
          if (d) for (const v of phoneVariants(d)) if (!byPhone.has(v)) byPhone.set(v, id);
        } catch { /* ignora */ }
      }
    }

    const lookup = (d) => {
      if (!d) return null;
      for (const v of phoneVariants(d)) if (byPhone.has(v)) return byPhone.get(v);
      return null;
    };

    const out = {};
    const pending = [];
    for (const phone of phones) {
      const d = digitsOnly(phone);
      const matched = lookup(d);
      out[phone] = matched;
      if (!matched && d) pending.push({ phone, d });
    }

    // Casa um telefone (com variantes do 9o digito) contra um mapa pnUser->lidUser.
    const luFrom = (map, d) => {
      for (const v of phoneVariants(d)) {
        const lu = map.get(v);
        if (lu) return lu;
      }
      return null;
    };

    // (3) direto (telefone -> LID) para os que ainda faltaram.
    if (pending.length && store?.getLIDsForPNs) {
      try {
        const mappings = await store.getLIDsForPNs(pending.map((x) => `${x.d}@s.whatsapp.net`));
        const lidByPn = new Map();
        for (const m of mappings ?? []) {
          const pnUser = digitsOnly(m.pn);
          const lu = lidUserOf(m.lid);
          if (pnUser && lu) lidByPn.set(pnUser, lu);
        }
        for (const it of pending) {
          if (out[it.phone]) continue;
          const lu = luFrom(lidByPn, it.d);
          if (lu && byLidUser.has(lu)) out[it.phone] = byLidUser.get(lu);
        }
      } catch (e) {
        console.error(`[wa:${accountId}] PN->LID falhou: ${e?.message}`);
      }
    }

    // (4) fallback: onWhatsApp resolve o telefone no servidor (pode trazer lid).
    const stillPending = pending.filter((x) => !out[x.phone]);
    if (stillPending.length) {
      try {
        const res = (await sock.onWhatsApp(...stillPending.map((x) => `${x.d}@s.whatsapp.net`))) ?? [];
        const luByPn = new Map();
        for (const r of res) {
          const pnUser = digitsOnly(r?.jid);
          const lu = lidUserOf(r?.lid);
          if (pnUser && lu) luByPn.set(pnUser, lu);
        }
        for (const it of stillPending) {
          const lu = luFrom(luByPn, it.d);
          if (lu && byLidUser.has(lu)) out[it.phone] = byLidUser.get(lu);
        }
      } catch (e) {
        console.error(`[wa:${accountId}] onWhatsApp falhou: ${e?.message}`);
      }
    }

    const okN = Object.values(out).filter(Boolean).length;
    console.error(`[wa:${accountId}] resolveGroupMembers ${jid}: ${okN}/${phones.length} encontrados`);
    return out;
  }
  async function setSubject(jid, subject) {
    if (!isConnected()) throw new Error('WhatsApp nao conectado');
    return sock.groupUpdateSubject(jid, subject);
  }
  async function setDescription(jid, description) {
    if (!isConnected()) throw new Error('WhatsApp nao conectado');
    return sock.groupUpdateDescription(jid, description);
  }
  async function setGroupPicture(jid, buffer) {
    if (!isConnected()) throw new Error('WhatsApp nao conectado');
    return sock.updateProfilePicture(jid, buffer); // Baileys reamostra com sharp
  }
  // Foto atual do grupo (Buffer) ou null se nao tiver / nao der para ler.
  async function groupPicture(jid) {
    if (!isConnected()) throw new Error('WhatsApp nao conectado');
    const url = await sock.profilePictureUrl(jid, 'image').catch(() => null);
    if (!url) return null;
    const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
    return res.ok ? Buffer.from(await res.arrayBuffer()) : null;
  }
  // setting: 'announcement'|'not_announcement'|'locked'|'unlocked'
  async function setGroupSetting(jid, setting) {
    if (!isConnected()) throw new Error('WhatsApp nao conectado');
    return sock.groupSettingUpdate(jid, setting);
  }
  // mode: 'admin_add'|'all_member_add'
  async function setMemberAddMode(jid, mode) {
    if (!isConnected()) throw new Error('WhatsApp nao conectado');
    return sock.groupMemberAddMode(jid, mode);
  }
  // mode: 'on'|'off'
  async function setJoinApproval(jid, mode) {
    if (!isConnected()) throw new Error('WhatsApp nao conectado');
    return sock.groupJoinApprovalMode(jid, mode);
  }
  // Checa em quais numeros o WhatsApp existe: [{ jid, exists }].
  async function onWhatsApp(phones) {
    if (!isConnected()) throw new Error('WhatsApp nao conectado');
    return (await sock.onWhatsApp(...phones)) ?? [];
  }

  return {
    start, logout, getState, syncTargets, sendContent, isConnected,
    replyText, sendDirect, removeParticipant, isParticipantAdmin, deleteMessage,
    createGroup, addParticipants, promoteParticipants, demoteParticipants, groupParticipants,
    resolveGroupMembers, groupMetadata, groupInviteCode,
    setSubject, setDescription, setGroupPicture, setGroupSetting, setMemberAddMode,
    setJoinApproval, onWhatsApp, groupPicture,
  };
}

// ===========================================================================
//  Helpers de pool
// ===========================================================================

// Migra a sessao legada (1 chip) de `wa-session/*.json` para `wa-session/1/`.
function migrateLegacySession(root) {
  const legacyCreds = join(root, 'creds.json');
  const oneDir = join(root, '1');
  if (existsSync(legacyCreds) && !existsSync(join(oneDir, 'creds.json'))) {
    mkdirSync(oneDir, { recursive: true });
    for (const f of readdirSync(root)) {
      const full = join(root, f);
      try {
        if (statSync(full).isFile()) renameSync(full, join(oneDir, f));
      } catch {
        /* ignora arquivos que nao deram para mover */
      }
    }
    console.error('[wa] sessao legada migrada -> wa-session/1/');
  }
}

// Grava o tamanho do grupo (tabela group_info, independente de chip).
export function saveMemberCount(db, jid, count, at = new Date().toISOString()) {
  db.prepare(
    `INSERT INTO group_info (jid, member_count, count_at) VALUES (?,?,?)
     ON CONFLICT(jid) DO UPDATE SET member_count = excluded.member_count, count_at = excluded.count_at`
  ).run(jid, count, at);
}

// Garante ao menos uma conta (id=1 em instalacao nova) para o fluxo primario.
function ensurePrimaryAccount(db) {
  const n = db.prepare('SELECT COUNT(*) AS n FROM accounts').get().n;
  if (n === 0) {
    db.prepare("INSERT INTO accounts (label, status, created_at) VALUES (?, 'disconnected', ?)")
      .run('Conta principal', new Date().toISOString());
  }
}

// Monta o agente de proxy da conta (SOCKS5 ou HTTP/HTTPS) para o makeWASocket.
// Sem proxy habilitado -> objeto vazio (conexao direta, comportamento padrao).
function proxyAgentFor(db, accountId) {
  try {
    const a = db
      .prepare('SELECT proxy_url, proxy_enabled FROM accounts WHERE id = ?')
      .get(accountId);
    if (!a || !a.proxy_enabled || !a.proxy_url) return {};
    const agent = makeProxyAgent(a.proxy_url);
    if (!agent) return {};
    console.error(`[wa:${accountId}] usando proxy ${maskProxy(a.proxy_url)}`);
    return { agent, fetchAgent: agent };
  } catch {
    return {};
  }
}

// ===========================================================================
//  Helpers de classificacao / texto (inalterados)
// ===========================================================================

function classifyTarget(g) {
  if (g.isCommunityAnnounce || (g.isCommunity && g.announce)) return 'community_announce';
  if (g.linkedParent || g.communityId || g.parentGroup) return 'community_subgroup';
  if (g.isCommunity) return 'community_announce';
  return 'group';
}

function pickCommunityFlags(g) {
  return {
    isCommunity: g.isCommunity ?? null,
    isCommunityAnnounce: g.isCommunityAnnounce ?? null,
    announce: g.announce ?? null,
    linkedParent: g.linkedParent ?? null,
  };
}

function maskId(id) {
  if (!id) return null;
  const [user, domain] = String(id).split('@');
  const head = user.replace(/[:.].*$/, '').slice(0, 5);
  return `${head}***@${domain ?? '?'}`;
}

function domainOf(id) {
  if (!id) return '?';
  return String(id).split('@')[1] ?? '?';
}

function extractText(m) {
  const msg = m?.message;
  if (!msg) return '';
  return (
    msg.conversation ||
    msg.extendedTextMessage?.text ||
    msg.imageMessage?.caption ||
    msg.videoMessage?.caption ||
    ''
  );
}

function digitsOnly(x) {
  if (!x) return null;
  const user = String(x).split('@')[0].split(':')[0];
  const d = user.replace(/\D/g, '');
  return d || null;
}

// Usuario numerico de um id @lid (sem device/sufixo). null se nao for @lid.
function lidUserOf(x) {
  if (typeof x !== 'string' || !x.includes('@lid')) return null;
  const user = x.split('@')[0].split(':')[0].split('.')[0];
  return user || null;
}

// Variantes de um telefone para o 9o digito brasileiro. O WhatsApp costuma
// guardar celulares antigos SEM o 9 (55+DDD+8 digitos), enquanto o usuario
// digita COM o 9 (55+DDD+9+8). Retorna o numero + a forma alternativa, para o
// casamento telefone<->participante funcionar nos dois formatos.
function phoneVariants(d) {
  if (!d) return [];
  const out = new Set([d]);
  if (d.startsWith('55')) {
    const rest = d.slice(2); // DDD + assinante
    if (rest.length === 11 && rest[2] === '9') {
      out.add('55' + rest.slice(0, 2) + rest.slice(3)); // com 9 -> sem 9
    } else if (rest.length === 10) {
      out.add('55' + rest.slice(0, 2) + '9' + rest.slice(2)); // sem 9 -> com 9
    }
  }
  return [...out];
}

function hasAllMention(text) {
  return /(^|\s)@all\b/i.test(text);
}

function hasUrl(text) {
  return /https?:\/\/[^\s]+/i.test(text);
}

// Mascara credenciais da URL de proxy em logs.
function maskProxy(url) {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.hostname}:${u.port || '?'}`;
  } catch {
    return 'proxy';
  }
}

// Testa um proxy: faz um GET via o agente e retorna o IP de saida (ou erro).
function testProxy(url) {
  return new Promise((resolve) => {
    let agent = null;
    try { agent = makeProxyAgent(url); } catch { /* invalido */ }
    if (!agent) return resolve({ ok: false, error: 'URL de proxy inválida ou biblioteca ausente' });
    const req = https.get('https://api.ipify.org?format=json', { agent, timeout: 8000 }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => {
        try { resolve({ ok: true, ip: JSON.parse(data).ip }); } catch { resolve({ ok: true }); }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: 'timeout (8s)' }); });
    req.on('error', (e) => resolve({ ok: false, error: e?.message ?? 'falha na conexão' }));
  });
}

// Cria o agente de proxy conforme o esquema da URL. As libs sao opcionais:
// se nao estiverem instaladas (ou a URL for invalida), retorna null (sem proxy).
let _proxyLibs;
function makeProxyAgent(url) {
  try {
    const scheme = new URL(url).protocol.replace(':', '').toLowerCase();
    if (!_proxyLibs) {
      _proxyLibs = {};
      try { _proxyLibs.socks = require('socks-proxy-agent'); } catch { /* opcional */ }
      try { _proxyLibs.http = require('https-proxy-agent'); } catch { /* opcional */ }
    }
    if (scheme.startsWith('socks')) {
      return _proxyLibs.socks ? new _proxyLibs.socks.SocksProxyAgent(url) : null;
    }
    if (scheme === 'http' || scheme === 'https') {
      return _proxyLibs.http ? new _proxyLibs.http.HttpsProxyAgent(url) : null;
    }
    return null;
  } catch {
    return null;
  }
}
