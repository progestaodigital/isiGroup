// isigroup — sidecar Node
// Servidor HTTP local em 127.0.0.1 protegido por token de sessao.
// Sobe o SQLite, aplica migrations, conecta o WhatsApp (Baileys) e expoe a API.
// Ciclo de vida (spawn/supervise/kill) e responsabilidade do core Rust.

import { createServer } from 'node:http';
import { dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rmSync, existsSync, readFileSync, copyFileSync, writeFileSync, mkdirSync, createReadStream, appendFileSync, statSync, renameSync } from 'node:fs';
import { inspect } from 'node:util';
import { openDatabase } from './src/db.mjs';
import { createWhatsApp } from './src/whatsapp.mjs';
import { createScheduler, archiveRun } from './src/scheduler.mjs';
import { saveUpload } from './src/media.mjs';
import { createAutomation } from './src/automation.mjs';
import { GROUP_WEEKS, createIsilink } from './src/isilink.mjs';
import { createBulk } from './src/bulk.mjs';
import { createActivity } from './src/activity.mjs';
import { createPlans, schemaDoc } from './src/plans.mjs';
import { createIntegration } from './src/integration.mjs';
import { weekAllows, parityToCols, colsToParity } from './src/weeks.mjs';
import { createAi } from './src/ai/agents.mjs';
import { setUploadsDir } from './src/ai/net-guard.mjs';
import { createResponder } from './src/ai/responder.mjs';
import { createExporter, SECOES } from './src/exporter.mjs';
import {
  validate as spinValidate,
  samples as spinSamples,
  VARS_AUTOMATION,
  VARS_BROADCAST,
} from './src/spin.mjs';
import { zipSync } from 'fflate';
import { homedir, release as osRelease } from 'node:os';
import { buildDiagnostics } from './src/diagnostics.mjs';

// Nome/versão vêm do package.json (copiado ao lado deste módulo no bundle),
// para o /health nunca defasar em relação à versão real publicada.
const PKG = JSON.parse(
  readFileSync(new URL('./package.json', import.meta.url), 'utf8'),
);

const TOKEN = process.env.ISI_SIDECAR_TOKEN;
const DB_PATH = process.env.ISI_DB_PATH || './isigroup.db';
const READY_MARKER = '__SIDECAR_READY__';

if (!TOKEN) {
  console.error('[sidecar] ISI_SIDECAR_TOKEN ausente — encerrando.');
  process.exit(1);
}

// Em producao o app e GUI: o stderr que o Rust repassa (eprintln!) nao chega a
// lugar nenhum. Espelha console.error em <dados>/sidecar.log (codigos de queda
// do WhatsApp, erros) para o suporte ter evidencia. Gira em 5 MB (1 copia .1).
const LOG_PATH = join(dirname(DB_PATH), 'sidecar.log');
const LOG_MAX = 5 * 1024 * 1024;
const origError = console.error.bind(console);
console.error = (...args) => {
  origError(...args);
  try {
    if (existsSync(LOG_PATH) && statSync(LOG_PATH).size > LOG_MAX) renameSync(LOG_PATH, LOG_PATH + '.1');
    const line = args.map((a) => (a instanceof Error ? a.stack : typeof a === 'string' ? a : inspect(a))).join(' ');
    appendFileSync(LOG_PATH, `${new Date().toISOString()} ${line}\n`);
  } catch { /* log e best-effort: nunca derruba o sidecar */ }
};
// Promise rejeitada sem dono encerra o Node (padrao desde o 15) e, com ele,
// TODOS os chips — e o Rust nao reinicia o sidecar. Ex. comprovado: falha ao
// gravar creds.json (antivirus/EBUSY) dentro do listener async do Baileys.
process.on('unhandledRejection', (reason) => {
  console.error('[sidecar] promise rejeitada sem tratamento (processo mantido):', reason);
});
// So registra: o processo segue o comportamento padrao (encerra) apos excecao.
process.on('uncaughtExceptionMonitor', (err, origin) => {
  console.error(`[sidecar] excecao fatal (${origin}):`, err);
});
console.error(`[sidecar] iniciando v${PKG.version} (node ${process.version})`);

let db;
try {
  db = openDatabase(DB_PATH);
} catch (err) {
  console.error('[sidecar] falha ao abrir/migrar o banco:', err.message);
  process.exit(1);
}

// Sessao do WhatsApp e midia persistem ao lado do banco.
const dataDir = dirname(DB_PATH);
const sessionDir = join(dataDir, 'wa-session');
const mediaDir = join(dataDir, 'media');
// Sandbox dos arquivos de conhecimento: o unico diretorio de onde a ingestao
// aceita ler. Ver net-guard.mjs — caminho arbitrario do cliente viraria
// leitura de qualquer arquivo do disco, exfiltrada pelas respostas do agente.
const aiUploadsDir = join(dataDir, 'ai-uploads');
// Exportacoes vao para a pasta Downloads (onde o usuario procura), com
// fallback para os dados do app se ela nao existir.
const downloads = join(homedir(), 'Downloads');
const exportDir = existsSync(downloads) ? join(downloads, 'isigroup') : join(dataDir, 'exports');
const wa = createWhatsApp(db, sessionDir);

// Edicao da licenca (free/pro), definida pelo front apos validar a licenca.
// Default free = trava nao-admin ate o front confirmar Pro.
// Declarada ANTES do scheduler porque ele guarda a referencia (o Keymaker e o
// recorrente variavel sao gated no motor, nao so na UI).
const editionState = { edition: 'free' };

// Worker do agendador: re-hidrata a fila e dispara no horario.
const scheduler = createScheduler(db, wa, editionState);
scheduler.start();

// Automacoes & gatilhos: mensagem + entrada/saida de membros.
const automation = createAutomation(db, wa, editionState);
// Redirecionamento isiLink: acompanha o tamanho dos grupos e avisa o isiLink
// quando um grupo lota/reabre. Compartilha o handler de entrada/saida.
const isilink = createIsilink(db, wa, editionState);
isilink.start();
wa.setMembershipHandler(async (eventType, info) => {
  try {
    isilink.onMembership(eventType, info);
  } catch (e) {
    console.error('[isilink] erro no handler:', e?.message);
  }
  await automation.onMembership(eventType, info);
});

// Acoes em massa (bulk): fila propria no SQLite, retomada no arranque.
const bulk = createBulk(db, wa);
const activity = createActivity(db);
const ai = createAi(db);
const exporter = createExporter(db);
setUploadsDir(aiUploadsDir);

// Agentes de IA: respondem no grupo em paralelo as automacoes. Ha UM handler
// de mensagem no pool, entao os dois sao compostos aqui — cada um isola o
// proprio erro para que uma falha nao impeca o outro de rodar.
// Recurso Pro: gating no MOTOR, nao so na UI.
const aiResponder = createResponder(db, wa);
wa.setMessageHandler(async (info) => {
  await Promise.allSettled([
    Promise.resolve(automation.onMessage(info)).catch((e) =>
      console.error('[auto] erro no handler:', e?.message)
    ),
    editionState.edition === 'pro'
      ? Promise.resolve(aiResponder.onMessage(info)).catch((e) =>
          console.error('[ai] erro no handler:', e?.message)
        )
      : Promise.resolve(),
  ]);
});
bulk.start();

// Planos de acao (isiplan): importacao declarativa gerada por IA. O executor
// delega para as filas existentes; self-HTTP para schedules/regras/selecoes.
const plans = createPlans(db, wa, bulk, {
  mediaDir,
  appVersion: PKG.version,
  editionState,
});
plans.start();

// Integracao com IA (ponte MCP): descoberta + aprovacoes + auditoria.
const integration = createIntegration(db, {
  appVersion: PKG.version,
  mcpScriptPath: join(dirname(fileURLToPath(import.meta.url)), 'mcp.mjs'),
});

// Reconexao automatica no arranque: religa todas as contas (chips) com sessao
// salva — sem precisar clicar em "Conectar" nem reescanear o QR.
wa.bootReconnect();

// A webview do Tauri tem origem propria (tauri://localhost). Chamadas ao
// loopback sao cross-origin: liberamos CORS (a protecao real e o token).
const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET,POST,PUT,DELETE,OPTIONS',
  'access-control-allow-headers': 'x-isi-token, content-type, x-filename',
  'access-control-max-age': '600',
};

function json(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...CORS,
  });
  res.end(payload);
}

// Comparacao de token em tempo constante (evita timing leak).
function tokenOk(provided) {
  if (typeof provided !== 'string' || provided.length !== TOKEN.length) return false;
  let diff = 0;
  for (let i = 0; i < TOKEN.length; i++) {
    diff |= provided.charCodeAt(i) ^ TOKEN.charCodeAt(i);
  }
  return diff === 0;
}

const server = createServer((req, res) => {
  // Preflight CORS nao carrega token — responde antes da checagem.
  if (req.method === 'OPTIONS') {
    res.writeHead(204, CORS);
    return res.end();
  }

  // Toda rota exige o token de sessao no header.
  if (!tokenOk(req.headers['x-isi-token'])) {
    return json(res, 401, { error: 'unauthorized' });
  }

  const url = new URL(req.url, 'http://127.0.0.1');
  route(req, res, url).catch((err) => {
    console.error('[sidecar] erro na rota:', err?.message);
    json(res, 500, { error: 'internal', message: err?.message ?? 'erro interno' });
  });
});

async function route(req, res, url) {
  const { method } = req;
  const path = url.pathname;
  const match = (m, p) => method === m && path === p;

  if (match('POST', '/edition')) {
    const b = await readJson(req);
    editionState.edition = b?.edition === 'pro' ? 'pro' : 'free';
    return json(res, 200, { edition: editionState.edition });
  }

  // --- Gate Pro: Agentes de IA, Planos & IA e Exportar ---
  // No MOTOR, nao so na UI: o front nao e a unica porta destas rotas — a ponte
  // MCP e o executor de planos batem nelas direto, com o mesmo token de sessao.
  // Fica ANTES de todas elas para nao depender de lembrar o gate rota a rota.
  const proOnly =
    path.startsWith('/ai/') ||
    path.startsWith('/plans/') ||
    path === '/integration' ||
    path.startsWith('/integration/') ||
    path === '/export' ||
    path.startsWith('/export/') ||
    path.startsWith('/spin') ||
    path.startsWith('/isilink/');
  if (proOnly && editionState.edition !== 'pro') {
    return json(res, 403, {
      error: 'pro_required',
      message: 'Agentes de IA, Planos & IA, Exportar, Keymaker e Redirecionamento isiLink sao exclusivos do plano Pro.',
    });
  }

  // --- Keymaker: contagem de combinacoes + amostras (preview da UI) ---
  // Mesma rota serve a ponte MCP, que pode querer conferir um texto antes de
  // criar o agendamento.
  if (match('POST', '/spin/preview')) {
    const b = await readJson(req);
    const text = String(b?.text ?? '');
    const automacao = b?.scope === 'automation';
    const available = automacao ? VARS_AUTOMATION : VARS_BROADCAST;
    const v = spinValidate(text, { available });
    const n = Number.isInteger(b?.n) && b.n > 0 ? Math.min(b.n, 5) : 3;
    // Contexto de exemplo: as variaveis precisam mostrar algo no preview.
    const ctx = {
      grupo: 'Nome do Grupo',
      nome: automacao ? 'Maria Silva' : '',
      chip: 'Chip 1',
      now: new Date(),
    };
    return json(res, 200, {
      ok: v.ok,
      total: v.total,
      errors: v.errors,
      warnings: v.warnings,
      variables: available,
      samples: v.ok ? spinSamples(text, n, ctx) : [],
    });
  }

  if (match('GET', '/health')) {
    const migrations = db.prepare('SELECT COUNT(*) AS n FROM _migrations').get().n;
    return json(res, 200, {
      ok: true,
      service: PKG.name,
      version: PKG.version,
      migrations_applied: migrations,
      uptime_s: Math.round(process.uptime()),
    });
  }

  // --- Conexao WhatsApp ---
  if (match('POST', '/connection/start')) {
    wa.start();
    return json(res, 202, wa.getState());
  }
  if (match('GET', '/connection/status')) {
    return json(res, 200, wa.getState());
  }
  if (match('POST', '/connection/logout')) {
    await wa.logout();
    return json(res, 200, wa.getState());
  }

  // Pacote de diagnostico (aba Suporte): log mascarado + estado dos chips.
  // Sem gate de edicao — o Start tambem precisa mandar evidencia ao suporte.
  if (match('POST', '/diagnostics/export')) {
    const info = {
      generated_at: new Date().toISOString(),
      app_version: PKG.version,
      node: process.version,
      os: `${process.platform} ${osRelease()}`,
      uptime_s: Math.round(process.uptime()),
      edition: editionState.edition,
      accounts: wa.listAccounts().map((a) => ({
        id: a.id, label: a.label, jid: a.jid, status: a.status, retrying: a.retrying,
        last_error: a.last_error, proxy_enabled: a.proxy_enabled, groups: a.groups,
      })),
    };
    const bytes = buildDiagnostics({ logPath: LOG_PATH, info });
    const filename = `isigroup-diagnostico-${new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-')}.zip`;
    mkdirSync(exportDir, { recursive: true });
    const destino = join(exportDir, filename);
    writeFileSync(destino, bytes);
    return json(res, 200, { path: destino, filename, bytes: bytes.length });
  }

  // --- Contas / chips (multi-chip, Milestone 2) ---
  if (match('GET', '/accounts')) {
    return json(res, 200, { accounts: wa.listAccounts(), edition: editionState.edition });
  }
  if (match('POST', '/accounts')) {
    const b = await readJson(req);
    // Gating: free = 1 chip; pro = ilimitado (enforcement no sidecar, nao so na UI).
    const count = db.prepare('SELECT COUNT(*) AS n FROM accounts').get().n;
    if (editionState.edition !== 'pro' && count >= 1) {
      return json(res, 403, { error: 'pro_required', message: 'Multiplos chips sao exclusivos do plano Pro.' });
    }
    const id = wa.addAccount(b?.label);
    return json(res, 201, { id });
  }
  const acctConnect = path.match(/^\/accounts\/(\d+)\/connect$/);
  if (method === 'POST' && acctConnect) {
    const id = Number(acctConnect[1]);
    // Free: so a conta primaria pode conectar (trava de 2o chip tambem no connect).
    if (editionState.edition !== 'pro') {
      const primary = db.prepare('SELECT id FROM accounts ORDER BY id LIMIT 1').get();
      if (primary && id !== primary.id) {
        return json(res, 403, { error: 'pro_required', message: 'Multiplos chips sao exclusivos do plano Pro.' });
      }
    }
    wa.startAccount(id);
    return json(res, 202, wa.getAccountState(id));
  }
  const acctLogout = path.match(/^\/accounts\/(\d+)\/logout$/);
  if (method === 'POST' && acctLogout) {
    await wa.logoutAccount(Number(acctLogout[1]));
    return json(res, 200, wa.getAccountState(Number(acctLogout[1])));
  }
  const acctStatus = path.match(/^\/accounts\/(\d+)\/status$/);
  if (method === 'GET' && acctStatus) {
    return json(res, 200, wa.getAccountState(Number(acctStatus[1])));
  }
  const acctSync = path.match(/^\/accounts\/(\d+)\/sync$/);
  if (method === 'POST' && acctSync) {
    try {
      return json(res, 200, await wa.syncTargetsForAccount(Number(acctSync[1])));
    } catch (err) {
      return json(res, 409, { error: 'not_connected', message: err.message });
    }
  }
  if (match('POST', '/proxy/test')) {
    const b = await readJson(req);
    if (!b?.proxy_url) return json(res, 400, { error: 'bad_request', message: 'informe a url do proxy' });
    return json(res, 200, await wa.testProxy(String(b.proxy_url)));
  }
  const acctProxy = path.match(/^\/accounts\/(\d+)\/proxy$/);
  if (method === 'POST' && acctProxy) {
    const b = await readJson(req);
    if (b?.proxy_url && !/^(socks5?|https?):\/\//i.test(String(b.proxy_url))) {
      return json(res, 400, { error: 'bad_request', message: 'proxy deve ser socks5:// ou http(s)://' });
    }
    wa.setAccountProxy(Number(acctProxy[1]), b?.proxy_url ?? null, !!b?.proxy_enabled);
    return json(res, 200, { ok: true });
  }
  const acctDel = path.match(/^\/accounts\/(\d+)$/);
  if (method === 'DELETE' && acctDel) {
    await wa.removeAccount(Number(acctDel[1]));
    return json(res, 200, { ok: true });
  }

  // --- Cobertura (multi-chip): quais chips sao membros de quais grupos ---
  if (match('POST', '/coverage')) {
    const b = await readJson(req);
    const groupJids = Array.isArray(b?.group_jids) ? b.group_jids.map(String) : [];
    const accountIds = Array.isArray(b?.account_ids)
      ? b.account_ids.map(Number).filter(Number.isInteger)
      : [];
    return json(res, 200, computeCoverage(groupJids, accountIds));
  }

  // --- Alvos (grupos/comunidades) ---
  if (match('POST', '/targets/sync')) {
    try {
      // Sincroniza todos os chips conectados — a lista de alvos mistura os chips.
      const result = await wa.syncAllTargets();
      return json(res, 200, result);
    } catch (err) {
      return json(res, 409, { error: 'not_connected', message: err.message });
    }
  }
  if (match('GET', '/targets')) {
    return json(res, 200, { targets: wa.listTargets() });
  }

  // Classificacao do grupo (categoria livre + semana par/impar/ambas), por jid.
  if (match('PUT', '/targets/category')) {
    const b = await readJson(req);
    const jid = String(b?.jid ?? '');
    const category = String(b?.category ?? '').trim().slice(0, 60) || null;
    const week = b?.week == null || b.week === '' ? null : String(b.week);
    if (!db.prepare('SELECT 1 FROM targets WHERE jid = ? LIMIT 1').get(jid)) {
      return json(res, 404, { error: 'not_found', message: 'grupo nao encontrado' });
    }
    if (week !== null && !GROUP_WEEKS.includes(week)) {
      return json(res, 400, { error: 'bad_request', message: 'semana deve ser par, impar ou ambas' });
    }
    db.prepare(
      `INSERT INTO group_info (jid, category, week) VALUES (?,?,?)
       ON CONFLICT(jid) DO UPDATE SET category = excluded.category, week = excluded.week`
    ).run(jid, category, week);
    isilink.onClassified(jid);
    return json(res, 200, { ok: true });
  }

  // --- Selecoes de grupos salvas (picker do agendador) ---
  if (match('GET', '/selections')) {
    const rows = db
      .prepare('SELECT id, name, jids_json, created_at, updated_at FROM group_selections ORDER BY name COLLATE NOCASE')
      .all()
      .map((r) => ({
        id: r.id,
        name: r.name,
        jids: JSON.parse(r.jids_json),
        created_at: r.created_at,
        updated_at: r.updated_at,
      }));
    return json(res, 200, { selections: rows });
  }
  if (match('POST', '/selections')) {
    const b = await readJson(req);
    const name = String(b?.name ?? '').trim().slice(0, 80);
    const jids = Array.isArray(b?.jids) ? [...new Set(b.jids.map(String))] : [];
    if (!name) return json(res, 400, { error: 'bad_request', message: 'informe um nome para a selecao' });
    if (jids.length === 0) return json(res, 400, { error: 'bad_request', message: 'selecione ao menos um grupo' });
    const now = new Date().toISOString();
    // Mesmo nome = atualiza a selecao existente (upsert).
    const r = db
      .prepare(`
        INSERT INTO group_selections (name, jids_json, created_at, updated_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(name) DO UPDATE SET jids_json = excluded.jids_json, updated_at = excluded.updated_at
      `)
      .run(name, JSON.stringify(jids), now, now);
    const row = db.prepare('SELECT id FROM group_selections WHERE name = ?').get(name);
    return json(res, r.changes && r.lastInsertRowid === row.id ? 201 : 200, { id: row.id });
  }
  const selDel = path.match(/^\/selections\/(\d+)$/);
  if (method === 'DELETE' && selDel) {
    db.prepare('DELETE FROM group_selections WHERE id = ?').run(Number(selDel[1]));
    return json(res, 200, { ok: true });
  }

  // --- Upload de midia (corpo binario) ---
  if (match('POST', '/media/upload')) {
    const buf = await readBuffer(req);
    if (!buf || buf.length === 0) {
      return json(res, 400, { error: 'bad_request', message: 'arquivo vazio' });
    }
    const mimetype = req.headers['content-type'] || 'application/octet-stream';
    const filename = decodeURIComponent(req.headers['x-filename'] || 'arquivo');
    const media = await saveUpload(mediaDir, buf, mimetype, filename);
    return json(res, 200, { media });
  }

  // --- Leitura de midia (preview na UI) ---
  // So nomes simples: nada de "/" ou "..", entao nunca sai de mediaDir.
  const mediaFile = path.match(/^\/media\/file\/([\w.-]+)$/);
  if (method === 'GET' && mediaFile && !mediaFile[1].includes('..')) {
    const p = join(mediaDir, mediaFile[1]);
    if (!existsSync(p)) return json(res, 404, { error: 'not_found' });
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'cache-control': 'no-store', ...CORS });
    return createReadStream(p).pipe(res);
  }

  // --- Agendamentos ---
  if (match('POST', '/schedules')) {
    const body = await readJson(req);
    return createSchedule(res, body);
  }
  if (match('GET', '/schedules')) {
    return json(res, 200, { schedules: listSchedules() });
  }
  const detail = path.match(/^\/schedules\/(\d+)$/);
  if (method === 'GET' && detail) {
    return scheduleDetail(res, Number(detail[1]));
  }
  const cancel = path.match(/^\/schedules\/(\d+)\/cancel$/);
  if (method === 'POST' && cancel) {
    return cancelSchedule(res, Number(cancel[1]));
  }
  const reschedule = path.match(/^\/schedules\/(\d+)\/reschedule$/);
  if (method === 'POST' && reschedule) {
    return rescheduleSchedule(res, Number(reschedule[1]), await readJson(req));
  }
  const schedUpd = path.match(/^\/schedules\/(\d+)$/);
  if (method === 'PUT' && schedUpd) {
    return updateSchedule(res, Number(schedUpd[1]), await readJson(req));
  }
  const del = path.match(/^\/schedules\/(\d+)$/);
  if (method === 'DELETE' && del) {
    return deleteSchedule(res, Number(del[1]));
  }

  // --- Log (aba unica do que foi feito / em curso / agendado) ---
  if (match('GET', '/activity')) return json(res, 200, { rows: activity.list() });
  if (match('GET', '/activity/detail')) {
    const d = activity.detail(url.searchParams.get('key'));
    return d ? json(res, 200, d) : json(res, 404, { error: 'not_found' });
  }

  // --- Automacao por gatilho ---
  if (match('GET', '/automation/rules')) return json(res, 200, { rules: listRules() });
  if (match('POST', '/automation/rules')) return createRule(res, await readJson(req));
  if (match('GET', '/automation/logs')) return json(res, 200, { logs: listAutoLogs() });
  const ruleToggle = path.match(/^\/automation\/rules\/(\d+)\/toggle$/);
  if (method === 'POST' && ruleToggle) return toggleRule(res, Number(ruleToggle[1]));
  const ruleUpd = path.match(/^\/automation\/rules\/(\d+)$/);
  if (method === 'PUT' && ruleUpd) return updateRule(res, Number(ruleUpd[1]), await readJson(req));
  const ruleDel = path.match(/^\/automation\/rules\/(\d+)$/);
  if (method === 'DELETE' && ruleDel) return deleteRule(res, Number(ruleDel[1]));

  // --- Redirecionamento isiLink (Pro; gate de prefixo acima) ---
  if (match('GET', '/isilink/links')) return json(res, 200, { links: isilink.list() });
  if (match('POST', '/isilink/links')) {
    const r = isilink.create(await readJson(req));
    return r.error ? json(res, 400, { error: 'bad_request', message: r.error }) : json(res, 201, r);
  }
  const ilAction = path.match(/^\/isilink\/links\/(\d+)\/(toggle|resync|events)$/);
  if (ilAction) {
    const id = Number(ilAction[1]);
    if (method === 'GET' && ilAction[2] === 'events') return json(res, 200, { events: isilink.events(id) });
    if (method === 'POST') {
      const r = ilAction[2] === 'toggle' ? isilink.toggle(id) : ilAction[2] === 'resync' ? await isilink.resync(id) : null;
      if (r) return r.error ? json(res, r.status ?? 400, { error: r.error }) : json(res, 200, r);
    }
  }
  const ilLink = path.match(/^\/isilink\/links\/(\d+)$/);
  if (ilLink && method === 'PUT') {
    const r = isilink.update(Number(ilLink[1]), await readJson(req));
    if (r.error) return json(res, r.status ?? 400, { error: r.status === 404 ? 'not_found' : 'bad_request', message: r.error });
    return json(res, 200, r);
  }
  if (ilLink && method === 'DELETE') return json(res, 200, isilink.remove(Number(ilLink[1])));

  // --- Acoes em massa (bulk) ---
  if (match('POST', '/bulk')) {
    const b = await readJson(req);
    const r = bulk.enqueue({ op: b?.op, groups: b?.groups, contacts: b?.contacts, params: b?.params, run_at: b?.run_at });
    if (r.error) return json(res, 400, { error: 'bad_request', message: r.error });
    return json(res, 201, { id: r.id, scheduled: r.scheduled, run_at: r.run_at });
  }
  if (match('GET', '/bulk')) {
    return json(res, 200, { jobs: bulk.list() });
  }
  // Edicao de grupos recorrente (modelo semanal + paridade de semana).
  // Declaradas ANTES de /bulk/:id — "recurring" nao casa com \d+, mas a ordem
  // deixa explicito que sao rotas irmas e nao um job de id "recurring".
  if (match('POST', '/bulk/recurring')) {
    const r = bulk.createRecurring(await readJson(req));
    if (r.error) return json(res, 400, { error: 'bad_request', message: r.error });
    return json(res, 201, { id: r.id });
  }
  if (match('GET', '/bulk/recurring')) {
    return json(res, 200, { recurring: bulk.listRecurring() });
  }
  const recId = path.match(/^\/bulk\/recurring\/(\d+)$/);
  if (method === 'PUT' && recId) {
    const r = bulk.updateRecurring(Number(recId[1]), await readJson(req));
    if (r.error === 'not_found') return json(res, 404, { error: 'not_found' });
    if (r.error) return json(res, 400, { error: 'bad_request', message: r.error });
    return json(res, 200, { ok: true });
  }
  if (method === 'DELETE' && recId) {
    const r = bulk.deleteRecurring(Number(recId[1]));
    if (r.error === 'not_found') return json(res, 404, { error: 'not_found' });
    return json(res, 200, { ok: true });
  }
  const recStatus = path.match(/^\/bulk\/recurring\/(\d+)\/status$/);
  if (method === 'POST' && recStatus) {
    const b = await readJson(req);
    const r = bulk.setRecurringStatus(Number(recStatus[1]), b?.status);
    if (r.error === 'not_found') return json(res, 404, { error: 'not_found' });
    if (r.error) return json(res, 400, { error: 'bad_request', message: r.error });
    return json(res, 200, { ok: true });
  }
  const recRun = path.match(/^\/bulk\/recurring\/(\d+)\/run$/);
  if (method === 'POST' && recRun) {
    const r = bulk.runRecurringNow(Number(recRun[1]));
    if (r.error === 'not_found') return json(res, 404, { error: 'not_found' });
    if (r.error) return json(res, 400, { error: 'bad_request', message: r.error });
    return json(res, 201, { id: r.id });
  }

  const bulkDetail = path.match(/^\/bulk\/(\d+)$/);
  if (method === 'GET' && bulkDetail) {
    const d = bulk.detail(Number(bulkDetail[1]));
    if (!d) return json(res, 404, { error: 'not_found' });
    return json(res, 200, d);
  }
  if (method === 'PUT' && bulkDetail) {
    const r = bulk.updateJob(Number(bulkDetail[1]), await readJson(req));
    if (r.error === 'not_found') return json(res, 404, { error: 'not_found' });
    if (r.error) return json(res, 400, { error: 'bad_request', message: r.error });
    return json(res, 200, { ok: true, run_at: r.run_at });
  }
  const bulkCancel = path.match(/^\/bulk\/(\d+)\/cancel$/);
  if (method === 'POST' && bulkCancel) {
    const r = bulk.cancel(Number(bulkCancel[1]));
    if (r.error === 'not_found') return json(res, 404, { error: 'not_found' });
    return json(res, 200, { ok: true });
  }

  // --- Agentes de IA (RAG + triagem) ---
  // A chave da OpenAI vive no keyring do SO; o front a injeta aqui a cada
  // arranque e ela fica SO em memoria (nunca toca o SQLite).
  if (match('POST', '/ai/key')) {
    const b = await readJson(req);
    return json(res, 200, ai.applyKey(b?.key));
  }
  if (match('POST', '/ai/key/validate')) {
    return json(res, 200, await ai.validateKey());
  }
  // Recebe o ARQUIVO (bytes) e grava no sandbox; devolve o caminho que a
  // ingestao aceita. Espelha /media/upload — o front nunca manda caminho.
  if (match('POST', '/ai/upload')) {
    const buf = await readBuffer(req, 50 * 1024 * 1024);
    if (!buf || buf.length === 0) return json(res, 400, { error: 'bad_request', message: 'arquivo vazio' });
    const filename = decodeURIComponent(req.headers['x-filename'] || 'arquivo');
    const ext = extname(filename).toLowerCase();
    if (!['.txt', '.md', '.markdown', '.csv', '.json', '.log', '.pdf', '.docx'].includes(ext)) {
      return json(res, 400, { error: 'bad_request', message: `formato nao suportado: ${ext || 'sem extensao'} (use .txt, .md, .pdf ou .docx)` });
    }
    mkdirSync(aiUploadsDir, { recursive: true });
    const stored = join(aiUploadsDir, `${Date.now()}-${Math.floor(Math.random() * 1e6)}${ext}`);
    writeFileSync(stored, buf);
    return json(res, 200, { stored_path: stored, name: filename, bytes: buf.length });
  }
  if (match('GET', '/ai/status')) {
    return json(res, 200, ai.status());
  }

  if (match('GET', '/ai/agents')) {
    return json(res, 200, { agents: ai.listAgents() });
  }
  if (match('POST', '/ai/agents')) {
    const r = ai.createAgent(await readJson(req));
    if (r.error) return json(res, 400, { error: 'bad_request', message: r.error });
    return json(res, 201, { id: r.id });
  }
  const agentId = path.match(/^\/ai\/agents\/(\d+)$/);
  if (method === 'GET' && agentId) {
    const a = ai.getAgent(Number(agentId[1]));
    return a ? json(res, 200, { agent: a }) : json(res, 404, { error: 'not_found' });
  }
  if (method === 'PUT' && agentId) {
    const r = ai.updateAgent(Number(agentId[1]), await readJson(req));
    if (r.error === 'not_found') return json(res, 404, { error: 'not_found' });
    if (r.error) return json(res, 400, { error: 'bad_request', message: r.error });
    return json(res, 200, { ok: true });
  }
  if (method === 'DELETE' && agentId) {
    const r = ai.deleteAgent(Number(agentId[1]));
    if (r.error === 'not_found') return json(res, 404, { error: 'not_found' });
    if (r.error) return json(res, 400, { error: 'bad_request', message: r.error });
    return json(res, 200, { ok: true });
  }

  const agentDocs = path.match(/^\/ai\/agents\/(\d+)\/documents$/);
  if (method === 'GET' && agentDocs) {
    return json(res, 200, { documents: ai.listDocuments(Number(agentDocs[1])) });
  }
  if (method === 'POST' && agentDocs) {
    const r = await ai.addDocument(Number(agentDocs[1]), await readJson(req));
    if (r.error === 'not_found') return json(res, 404, { error: 'not_found' });
    if (r.error) return json(res, 400, { error: 'bad_request', message: r.error });
    return json(res, 201, { id: r.id, chars: r.chars });
  }
  const agentSearch = path.match(/^\/ai\/agents\/(\d+)\/search$/);
  if (method === 'POST' && agentSearch) {
    const b = await readJson(req);
    const r = await ai.testSearch(Number(agentSearch[1]), b?.question);
    if (r.error === 'not_found') return json(res, 404, { error: 'not_found' });
    if (r.error) return json(res, 400, { error: 'bad_request', message: r.error });
    return json(res, 200, r);
  }

  // Vinculos grupo <-> agente (ou triagem).
  if (match('GET', '/ai/bindings')) {
    return json(res, 200, { bindings: ai.listBindings() });
  }
  if (match('POST', '/ai/bindings')) {
    const r = ai.createBinding(await readJson(req));
    if (r.error) return json(res, 400, { error: 'bad_request', message: r.error });
    return json(res, 201, { id: r.id });
  }
  const bindId = path.match(/^\/ai\/bindings\/(\d+)$/);
  if (method === 'PUT' && bindId) {
    const r = ai.updateBinding(Number(bindId[1]), await readJson(req));
    if (r.error === 'not_found') return json(res, 404, { error: 'not_found' });
    if (r.error) return json(res, 400, { error: 'bad_request', message: r.error });
    return json(res, 200, { ok: true });
  }
  if (method === 'DELETE' && bindId) {
    const r = ai.deleteBinding(Number(bindId[1]));
    if (r.error === 'not_found') return json(res, 404, { error: 'not_found' });
    return json(res, 200, { ok: true });
  }

  // Log de decisoes/respostas — calibrar limiar e descricoes.
  if (match('GET', '/ai/events')) {
    return json(res, 200, { events: ai.listEvents(Number(url.searchParams.get('limit')) || 50) });
  }

  const docId = path.match(/^\/ai\/documents\/(\d+)$/);
  if (method === 'DELETE' && docId) {
    const r = ai.deleteDocument(Number(docId[1]));
    if (r.error === 'not_found') return json(res, 404, { error: 'not_found' });
    return json(res, 200, { ok: true });
  }
  const docReindex = path.match(/^\/ai\/documents\/(\d+)\/reindex$/);
  if (method === 'POST' && docReindex) {
    const r = ai.reindexDocument(Number(docReindex[1]));
    if (r.error === 'not_found') return json(res, 404, { error: 'not_found' });
    if (r.error) return json(res, 400, { error: 'bad_request', message: r.error });
    return json(res, 200, { ok: true });
  }

  // --- Exportacao da configuracao (gera um isiplan importavel) ---
  if (match('GET', '/export/summary')) {
    return json(res, 200, { sections: exporter.resumo(), available: SECOES });
  }
  if (match('POST', '/export')) {
    const b = await readJson(req);
    const secoes = Array.isArray(b?.sections) && b.sections.length ? b.sections : SECOES;
    const { plan, midias, avisos, contagem } = exporter.build({
      secoes,
      comSegredos: !!b?.include_secrets,
      nome: b?.name,
    });
    if (plan.actions.length === 0) {
      return json(res, 400, { error: 'bad_request', message: 'nada a exportar nas secoes escolhidas' });
    }

    const planJson = JSON.stringify(plan, null, 2);
    const dia = new Date().toISOString().slice(0, 10);
    // Com midia o formato canonico e o pacote .isiplan (zip com plan.json +
    // media/). Sem midia, um .json solto — mais facil de inspecionar e editar.
    const comMidia = midias.size > 0;
    const filename = `isigroup-config-${dia}.${comMidia ? 'isiplan' : 'json'}`;

    let bytes;
    if (comMidia) {
      const arq = { 'plan.json': new Uint8Array(Buffer.from(planJson, 'utf8')) };
      for (const [nome, buf] of midias) arq[`media/${nome}`] = new Uint8Array(buf);
      bytes = Buffer.from(zipSync(arq, { level: 6 }));
    } else {
      bytes = Buffer.from(planJson, 'utf8');
    }

    // Grava em disco em vez de devolver base64: o app nao tem plugin de
    // dialogo de arquivo, e um pacote com video passaria de dezenas de MB
    // trafegando dentro de um JSON.
    mkdirSync(exportDir, { recursive: true });
    const destino = join(exportDir, filename);
    writeFileSync(destino, bytes);

    return json(res, 200, {
      path: destino,
      dir: exportDir,
      filename,
      bytes: bytes.length,
      warnings: avisos,
      counts: contagem,
      actions: plan.actions.length,
      media_files: midias.size,
    });
  }

  // --- Planos de acao (isiplan) ---
  if (match('POST', '/plans/validate')) {
    // Corpo binario: .isiplan/.zip (pacote com midia) ou .json solto.
    const buf = await readBuffer(req, 200 * 1024 * 1024);
    if (!buf || buf.length === 0) return json(res, 400, { error: 'bad_request', message: 'arquivo vazio' });
    const filename = decodeURIComponent(req.headers['x-filename'] || 'plano');
    const r = await plans.validate(buf, filename);
    if (r.error) return json(res, 400, { error: 'bad_request', message: r.error });
    return json(res, 200, r);
  }
  if (match('POST', '/plans/apply')) {
    const b = await readJson(req);
    const r = plans.apply(String(b?.staged_id ?? ''), {
      confirmReapply: !!b?.confirm_reapply,
      source: b?.source === 'mcp' ? 'mcp' : 'import',
    });
    if (r.error === 'already_applied') return json(res, 409, { error: 'already_applied', already_applied: r.already_applied });
    if (r.error) return json(res, 400, { error: 'bad_request', message: r.error });
    return json(res, 201, r);
  }
  if (match('GET', '/plans/runs')) return json(res, 200, { runs: plans.list() });
  const planRun = path.match(/^\/plans\/runs\/(\d+)$/);
  if (method === 'GET' && planRun) {
    const d = plans.detail(Number(planRun[1]));
    if (!d) return json(res, 404, { error: 'not_found' });
    return json(res, 200, d);
  }
  const planCancel = path.match(/^\/plans\/runs\/(\d+)\/cancel$/);
  if (method === 'POST' && planCancel) {
    const r = plans.cancel(Number(planCancel[1]));
    if (r.error === 'not_found') return json(res, 404, { error: 'not_found' });
    return json(res, 200, { ok: true });
  }
  if (match('GET', '/plans/schema')) return json(res, 200, schemaDoc());

  // --- Integracao com IA (ponte MCP) ---
  if (match('GET', '/integration')) return json(res, 200, integration.status());
  if (match('POST', '/integration')) {
    const b = await readJson(req);
    return json(res, 200, integration.setEnabled(!!b?.enabled));
  }
  if (match('POST', '/integration/request')) {
    const b = await readJson(req);
    const r = integration.request({ tool: b?.tool, summary: b?.summary, payload: b?.payload });
    if (r.error) return json(res, 400, { error: 'bad_request', message: r.error });
    return json(res, 201, r);
  }
  if (match('GET', '/integration/approvals')) {
    return json(res, 200, { approvals: integration.listApprovals(url.searchParams.get('status') || undefined) });
  }
  const apprWait = path.match(/^\/integration\/approvals\/(\d+)\/wait$/);
  if (method === 'GET' && apprWait) {
    // Long-poll da ponte MCP: segura ate a decisao do usuario ou o timeout.
    const timeout = Number(url.searchParams.get('timeout_s') ?? 110) * 1000;
    const r = await integration.wait(Number(apprWait[1]), timeout);
    if (r.error === 'not_found') return json(res, 404, { error: 'not_found' });
    return json(res, 200, r);
  }
  const apprDecide = path.match(/^\/integration\/approvals\/(\d+)\/decide$/);
  if (method === 'POST' && apprDecide) {
    const b = await readJson(req);
    const r = await integration.decide(Number(apprDecide[1]), !!b?.approve);
    if (r.error === 'not_found') return json(res, 404, { error: 'not_found' });
    if (r.error) return json(res, 409, { error: r.error, status: r.status });
    return json(res, 200, r);
  }
  const apprGet = path.match(/^\/integration\/approvals\/(\d+)$/);
  if (method === 'GET' && apprGet) {
    const r = integration.getApproval(Number(apprGet[1]));
    if (!r) return json(res, 404, { error: 'not_found' });
    return json(res, 200, r);
  }
  if (match('GET', '/integration/log')) return json(res, 200, { log: integration.listLog() });

  return json(res, 404, { error: 'not_found' });
}

// Le o corpo bruto (binario) — upload de midia (64 MB) e planos (200 MB).
function readBuffer(req, maxBytes = 64 * 1024 * 1024) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', () => resolve(Buffer.concat(chunks)));
  });
}

// Le e parseia o corpo JSON da requisicao (limite simples de tamanho).
function readJson(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > 1_000_000) req.destroy();
    });
    req.on('end', () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch {
        resolve({});
      }
    });
    req.on('error', () => resolve({}));
  });
}

// Cobertura group-first: dado um conjunto de grupos + chips candidatos, calcula
// quais chips cobrem cada grupo (sao membros) e quais grupos ficam descobertos.
function computeCoverage(groupJids, accountIds) {
  const gset = new Set(groupJids);
  if (groupJids.length === 0) return { total_groups: 0, by_account: [], uncovered: [] };

  const nameByJid = {};
  const nameRows = db
    .prepare(`SELECT DISTINCT jid, name FROM targets WHERE jid IN (${groupJids.map(() => '?').join(',')})`)
    .all(...groupJids);
  for (const r of nameRows) nameByJid[r.jid] = r.name;

  const coveredBy = {}; // jid -> Set(accountId)
  let accts = [];
  if (accountIds.length) {
    const ph = accountIds.map(() => '?').join(',');
    accts = db.prepare(`SELECT id, label FROM accounts WHERE id IN (${ph})`).all(...accountIds);
    const rows = db.prepare(`SELECT account_id, jid FROM targets WHERE account_id IN (${ph})`).all(...accountIds);
    for (const r of rows) {
      if (!gset.has(r.jid)) continue;
      (coveredBy[r.jid] ??= new Set()).add(r.account_id);
    }
  }

  const by_account = accts.map((a) => {
    const jids = groupJids.filter((j) => coveredBy[j]?.has(a.id));
    return { account_id: a.id, label: a.label, covers: jids.length, jids };
  });
  const uncovered = groupJids
    .filter((j) => !coveredBy[j] || coveredBy[j].size === 0)
    .map((j) => ({ jid: j, name: nameByJid[j] ?? null }));

  return { total_groups: groupJids.length, by_account, uncovered };
}

// --- Handlers de agendamento ---

// Valida e normaliza o corpo de um agendamento (create/update). Retorna
// { error } ou os campos ja prontos para gravar. Compartilhado por criar/editar.
function parseScheduleInput(body) {
  const {
    name, scheduled_at, content_mode, default_text, targets,
    kind: rawKind, recur_dow, recur_time, recur_week_parity,
    payload_type: rawType, media, poll,
    messages, steps: rawSteps, step_min_s, step_max_s, account_ids,
    options: rawOptions, variant_mode: rawVariantMode,
  } = body ?? {};

  // Pool de chips selecionado (multi-chip) — o scheduler rotaciona por execucao.
  const poolJson =
    Array.isArray(account_ids) && account_ids.length
      ? JSON.stringify(account_ids.map(Number).filter(Number.isInteger))
      : null;

  if (!Array.isArray(targets) || targets.length === 0) {
    return { error: 'selecione ao menos um alvo' };
  }
  const kind = rawKind === 'recurring' ? 'recurring' : 'once';

  if (kind === 'once' && !scheduled_at) {
    return { error: 'data/hora obrigatoria' };
  }
  if (kind === 'recurring') {
    const dowOk = Number.isInteger(recur_dow) && recur_dow >= 0 && recur_dow <= 6;
    const timeOk = typeof recur_time === 'string' && /^\d{2}:\d{2}$/.test(recur_time);
    if (!dowOk || !timeOk) {
      return { error: 'dia da semana (0-6) e horario HH:MM obrigatorios' };
    }
    if (recur_week_parity != null && !['odd', 'even'].includes(recur_week_parity)) {
      return { error: 'paridade da semana deve ser "odd", "even" ou ausente' };
    }
  }

  const mode = content_mode === 'per_target' ? 'per_target' : 'broadcast';

  let payloadType = 'text';
  let defaultJson;
  let richSteps = null; // passos da opcao 0 (compatibilidade)
  let optionSteps = null; // [[passo…], [passo…]] — opcoes do recorrente variavel
  let legacyTextSteps = null; // [string] (broadcast texto legado)
  let legacyMedias = []; // midias do caminho legado (midia unica -> N variacoes)
  let stepMin = null;
  let stepMax = null;

  // Opcoes de mensagem (recorrente variavel). `steps` = uma opcao; `options` =
  // varias. Normaliza as duas formas para a mesma estrutura.
  const optionBodies = Array.isArray(rawOptions) && rawOptions.length
    ? rawOptions.map((o) => (Array.isArray(o) ? o : o?.steps))
    : Array.isArray(rawSteps) && rawSteps.length
      ? [rawSteps]
      : null;

  if (mode === 'per_target') {
    // Mensagem especifica por grupo (somente texto, mensagem unica).
    payloadType = 'text';
    const e = spinError(String(default_text ?? ''), 'mensagem');
    if (e) return { error: e };
    defaultJson = JSON.stringify({ text: String(default_text ?? '') });
  } else if (optionBodies) {
    // SEQUENCIA MULTI-FORMATO: cada passo tem seu proprio tipo + conteudo.
    // Com mais de uma opcao, cada uma e uma sequencia completa e o motor
    // escolhe UMA por disparo (recorrente variavel).
    const opts = [];
    for (const list of optionBodies) {
      if (!Array.isArray(list) || list.length === 0) {
        return { error: 'uma das opcoes de mensagem esta vazia' };
      }
      const normalized = [];
      for (const rs of list) {
        const n = normalizeStep(rs);
        if (n.error) return { error: n.error };
        normalized.push(n);
      }
      opts.push(normalized);
    }
    if (opts.length > 1 && kind !== 'recurring') {
      return { error: 'varias opcoes de mensagem valem so para o agendamento recorrente' };
    }
    optionSteps = opts;
    richSteps = opts[0];
    // O tipo/corpo do agendamento espelha a opcao 1 (o que a lista exibe).
    payloadType = richSteps.length > 1 ? 'sequence' : richSteps[0].payload_type;
    defaultJson = richSteps[0].body_json;
    // A janela entre passos vale para qualquer opcao com 2+ passos.
    if (opts.some((o) => o.length > 1)) {
      stepMin = Number.isInteger(step_min_s) && step_min_s >= 0 ? step_min_s : 5;
      stepMax = Number.isInteger(step_max_s) && step_max_s >= stepMin ? step_max_s : stepMin;
    }
  } else {
    // Caminho legado (broadcast unico ou sequencia de texto via `messages`).
    // Aqui tambem aceita N midias (rodizio) via `medias[]`.
    payloadType = ['text', 'audio', 'video', 'image', 'poll'].includes(rawType) ? rawType : 'text';
    legacyMedias = stepMediaList(body);
    if (legacyMedias.length > MAX_MEDIAS) {
      return { error: `maximo de ${MAX_MEDIAS} midias por mensagem (recebidas ${legacyMedias.length})` };
    }
    if (payloadType === 'text') {
      const msgs = Array.isArray(messages)
        ? messages.map((m) => String(m ?? '').trim()).filter(Boolean)
        : [];
      const single = String(default_text ?? '').trim();
      if (msgs.length) legacyTextSteps = msgs;
      else if (single) legacyTextSteps = [single];
      else return { error: 'mensagem vazia' };
      const e = legacyTextSteps.map((t, i) => spinError(t, `mensagem ${i + 1}`)).find(Boolean);
      if (e) return { error: e };
      defaultJson = JSON.stringify({ text: legacyTextSteps[0] });
      if (legacyTextSteps.length > 1) {
        stepMin = Number.isInteger(step_min_s) && step_min_s >= 0 ? step_min_s : 5;
        stepMax = Number.isInteger(step_max_s) && step_max_s >= stepMin ? step_max_s : stepMin;
      }
    } else if (payloadType === 'video' || payloadType === 'image') {
      if (!legacyMedias.length) return { error: 'envie o arquivo' };
      const e = spinError(String(default_text ?? ''), 'legenda');
      if (e) return { error: e };
      defaultJson = JSON.stringify({ text: String(default_text ?? '') });
    } else if (payloadType === 'audio') {
      if (!legacyMedias.length) return { error: 'envie o audio' };
      defaultJson = JSON.stringify({});
    } else {
      const values = Array.isArray(poll?.values)
        ? poll.values.map((v) => String(v).trim()).filter(Boolean)
        : [];
      if (!String(poll?.name ?? '').trim() || values.length < 2) {
        return { error: 'enquete precisa de pergunta e ao menos 2 opcoes' };
      }
      const selectableCount =
        Number.isInteger(poll.selectableCount) && poll.selectableCount >= 1
          ? Math.min(poll.selectableCount, values.length)
          : 1;
      defaultJson = JSON.stringify({ poll: { name: String(poll.name).trim(), values, selectableCount } });
    }
  }

  // Paridade da semana (opcional) como colunas do motor: mod/resto.
  const weekCols = kind === 'recurring' ? parityToCols(recur_week_parity) : parityToCols(null);

  // Recorrente: se hoje ja e o dia (e a semana bate) e a hora ja passou,
  // marca como "rodado hoje" para nao disparar retroativamente na criacao.
  // Se a semana de hoje NAO bate, nao ha o que suprimir — o proximo disparo
  // cai numa semana valida futura.
  let initialLastRun = null;
  if (kind === 'recurring') {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const hhmm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
    if (d.getDay() === recur_dow && weekAllows(weekCols, d) && hhmm >= recur_time) {
      initialLastRun = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    }
  }

  // Recorrente variavel: 2+ opcoes => rodizio. Uma opcao => 'single', e o
  // agendamento se comporta exatamente como antes.
  const variantCount = optionSteps ? optionSteps.length : 1;
  const variantMode =
    variantCount > 1 ? (rawVariantMode === 'sequential' ? 'sequential' : 'random') : 'single';

  return {
    name: name ?? null,
    kind, mode, payloadType, defaultJson,
    richSteps, optionSteps, legacyTextSteps, stepMin, stepMax,
    variantMode, variantCount,
    media, medias: legacyMedias, poolJson,
    scheduled_at: kind === 'once' ? new Date(scheduled_at).toISOString() : null,
    recur_dow: kind === 'recurring' ? recur_dow : null,
    recur_time: kind === 'recurring' ? recur_time : null,
    recurWeekMod: weekCols.recur_week_mod,
    recurWeekRem: weekCols.recur_week_rem,
    initialLastRun,
    targets,
  };
}

// Garante que o arquivo de midia seja EXCLUSIVO deste agendamento.
//
// Duplicar um agendamento copia os passos, e os passos carregam o caminho do
// arquivo. Se dois agendamentos apontassem para o mesmo arquivo, apagar um
// deles apagaria a midia do outro (deleteSchedule/updateSchedule removem do
// disco). Entao: caminho ja usado por OUTRO agendamento => copia o arquivo e
// usa a copia. Custa disco, mas cada agendamento passa a ser independente.
function ownMediaPath(path, scheduleId) {
  if (!path) return path;
  const usedByOther = db
    .prepare(
      `SELECT 1 FROM schedule_steps WHERE media_path = ? AND schedule_id != ?
       UNION ALL
       SELECT 1 FROM media_assets  WHERE path       = ? AND schedule_id != ?
       UNION ALL
       SELECT 1 FROM schedule_step_media m
         JOIN schedule_steps s ON s.id = m.step_id
        WHERE m.path = ? AND s.schedule_id != ?
       LIMIT 1`
    )
    .get(path, scheduleId, path, scheduleId, path, scheduleId);
  if (!usedByOther) return path;

  const copy = join(mediaDir, `${Date.now()}-${Math.floor(Math.random() * 1e6)}${extname(path)}`);
  try {
    copyFileSync(path, copy);
    return copy;
  } catch (e) {
    // Origem sumiu: mantem o caminho original em vez de perder a referencia.
    console.error(`[sched] nao foi possivel copiar a midia ${path}: ${e?.message}`);
    return path;
  }
}

// Insere os passos/midia/alvos de um agendamento (compartilhado por create/update).
function writeScheduleRows(scheduleId, p) {
  if (p.optionSteps) {
    // Passos multi-formato (autossuficientes), agrupados por OPCAO.
    // option_index = a qual opcao o passo pertence (recorrente variavel);
    // order_index = a ordem do passo DENTRO da opcao.
    const insStep = db.prepare(
      `INSERT INTO schedule_steps
         (schedule_id, order_index, option_index, payload_type, body_json,
          media_path, media_mimetype, media_kind, media_duration_seconds, media_waveform_json)
       VALUES (?,?,?,?,?,?,?,?,?,?)`
    );
    const insMedia = db.prepare(
      `INSERT INTO schedule_step_media
         (step_id, order_index, path, mimetype, kind, duration_seconds, waveform_json)
       VALUES (?,?,?,?,?,?,?)`
    );
    p.optionSteps.forEach((steps, optIdx) => {
      steps.forEach((s, idx) => {
        // Cada arquivo passa pelo ownMediaPath: a copia-se-compartilhado vale
        // por midia, nao por passo.
        const medias = (s.medias ?? []).map((m) => ({
          ...m,
          stored_path: ownMediaPath(m.stored_path, scheduleId),
        }));
        const first = medias[0] ?? null;
        // DUAL-WRITE: a midia 0 vai tambem para as colunas legadas do passo,
        // para que uma versao anterior do app (rollback do auto-updater) ainda
        // veja o agendamento com midia. Ver migration 019.
        const r = insStep.run(
          scheduleId, idx, optIdx, s.payload_type, s.body_json,
          first?.stored_path ?? null,
          first?.mimetype ?? null,
          first?.kind ?? null,
          first?.duration_seconds ?? null,
          first?.waveform_json ?? null
        );
        medias.forEach((m, k) =>
          insMedia.run(
            r.lastInsertRowid, k, m.stored_path,
            m.mimetype ?? null, m.kind ?? null,
            m.duration_seconds ?? null, m.waveform_json ?? null
          )
        );
      });
    });
  } else if (p.legacyTextSteps) {
    // Sequencia de texto legada (coluna text).
    const insStep = db.prepare(
      'INSERT INTO schedule_steps (schedule_id, order_index, payload_type, body_json, text) VALUES (?,?,?,?,?)'
    );
    p.legacyTextSteps.forEach((t, idx) =>
      insStep.run(scheduleId, idx, 'text', JSON.stringify({ text: t }), t)
    );
  } else if (['audio', 'video', 'image'].includes(p.payloadType)) {
    // Midia do caminho legado: a tabela ja aceitava N linhas por agendamento;
    // agora elas sao as variacoes do rodizio (order_index, migration 019).
    const ins = db.prepare(
      `INSERT INTO media_assets
         (schedule_id, path, mimetype, kind, duration_seconds, waveform_json, order_index)
       VALUES (?,?,?,?,?,?,?)`
    );
    const list = p.medias?.length ? p.medias : p.media ? [p.media] : [];
    list.forEach((m, k) =>
      ins.run(
        scheduleId,
        ownMediaPath(m.stored_path, scheduleId),
        m.mimetype ?? null,
        m.kind ?? p.payloadType,
        m.duration_seconds ?? null,
        m.waveform_json ?? null,
        k
      )
    );
  }

  const insTarget = db.prepare(
    `INSERT INTO schedule_targets (schedule_id, target_id, account_id, message_json, status)
     VALUES (?,?,?,?,?)`
  );
  for (const t of p.targets) {
    const targetId = typeof t === 'object' ? t.target_id : t;
    // Roteamento multi-chip: account_id define qual chip envia (null = primaria).
    const accountId = typeof t === 'object' && Number.isInteger(t.account_id) ? t.account_id : null;
    const skipped = typeof t === 'object' && t.skipped;
    const perText = typeof t === 'object' ? t.message : null;
    const msgJson = p.mode === 'per_target' && perText ? JSON.stringify({ text: String(perText) }) : null;
    insTarget.run(scheduleId, targetId, accountId, msgJson, skipped ? 'skipped_no_coverage' : 'pending');
  }
}

// Gate Pro no MOTOR: varias opcoes de mensagem (recorrente variavel) e varias
// midias por mensagem sao Pro. O texto com spintax NAO e barrado aqui — um
// agendamento criado no Pro tem de poder ser re-salvo se a licenca cair, e o
// render resolve a primeira variacao na free em vez de vazar as chaves.
function proFeatureBlocked(p) {
  if (editionState.edition === 'pro') return null;
  if ((p.variantCount ?? 1) > 1) {
    return 'Varias opcoes de mensagem (recorrente variavel) sao exclusivas do plano Pro.';
  }
  const multi =
    (p.optionSteps ?? []).some((steps) => steps.some((s) => (s.medias?.length ?? 0) > 1)) ||
    (p.medias?.length ?? 0) > 1;
  if (multi) return 'Varias midias por mensagem (rodizio) sao exclusivas do plano Pro.';
  return null;
}

function createSchedule(res, body) {
  const p = parseScheduleInput(body);
  if (p.error) return json(res, 400, { error: 'bad_request', message: p.error });
  const blocked = proFeatureBlocked(p);
  if (blocked) return json(res, 403, { error: 'pro_required', message: blocked });

  const now = new Date().toISOString();
  const account = db.prepare('SELECT id FROM accounts ORDER BY id LIMIT 1').get();

  db.exec('BEGIN;');
  let scheduleId;
  try {
    const r = db
      .prepare(
        `INSERT INTO schedules
           (account_id, name, scheduled_at, payload_type, content_mode, default_json, status, created_at,
            kind, recur_dow, recur_time, recur_week_mod, recur_week_rem,
            last_run_at, step_min_s, step_max_s, account_ids_json,
            variant_mode, variant_count, variant_current, variant_used)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      )
      .run(
        account?.id ?? null,
        p.name,
        p.scheduled_at,
        p.payloadType,
        p.mode,
        p.defaultJson,
        p.kind === 'once' ? 'pending' : 'active',
        now,
        p.kind,
        p.recur_dow,
        p.recur_time,
        p.recurWeekMod,
        p.recurWeekRem,
        p.initialLastRun,
        p.stepMin,
        p.stepMax,
        p.poolJson,
        p.variantMode,
        p.variantCount,
        null, // variant_current: sorteado no 1o disparo (e gravado la)
        null // variant_used: ciclo comeca vazio
      );
    scheduleId = r.lastInsertRowid;
    writeScheduleRows(scheduleId, p);
    db.exec('COMMIT;');
  } catch (e) {
    db.exec('ROLLBACK;');
    return json(res, 500, { error: 'internal', message: e?.message ?? 'erro ao criar' });
  }

  return json(res, 201, { id: scheduleId });
}

// Edita um agendamento (unico ou recorrente): mensagens, grupos e data/hora.
// Reescreve passos/midia/alvos e reabilita o disparo (status pending/active).
function updateSchedule(res, id, body) {
  const existing = db.prepare('SELECT * FROM schedules WHERE id = ?').get(id);
  if (!existing) return json(res, 404, { error: 'not_found' });

  const p = parseScheduleInput(body);
  if (p.error) return json(res, 400, { error: 'bad_request', message: p.error });
  const blocked = proFeatureBlocked(p);
  if (blocked) return json(res, 403, { error: 'pro_required', message: blocked });

  // Arquivos de midia antigos: removidos do disco apos o commit, exceto os que
  // a nova versao continua referenciando (edicao mantendo o mesmo arquivo).
  // Inclui as midias dos PASSOS — antes so `media_assets` entrava aqui, e cada
  // edicao de sequencia deixava os arquivos dos passos orfaos no disco.
  const oldAssets = [
    ...db.prepare('SELECT path FROM media_assets WHERE schedule_id = ?').all(id),
    ...db
      .prepare(
        `SELECT m.path FROM schedule_step_media m
           JOIN schedule_steps s ON s.id = m.step_id
          WHERE s.schedule_id = ?`
      )
      .all(id),
    ...db
      .prepare('SELECT media_path AS path FROM schedule_steps WHERE schedule_id = ? AND media_path IS NOT NULL')
      .all(id),
  ];
  const keepPaths = new Set();
  for (const steps of p.optionSteps ?? []) {
    for (const s of steps) for (const m of s.medias ?? []) if (m.stored_path) keepPaths.add(m.stored_path);
  }
  if (['audio', 'video', 'image'].includes(p.payloadType)) {
    for (const m of p.medias?.length ? p.medias : p.media ? [p.media] : []) {
      if (m.stored_path) keepPaths.add(m.stored_path);
    }
  }

  db.exec('BEGIN;');
  try {
    archiveRun(db, existing); // a edicao repoe os alvos e zera recur_fired_at
    db.prepare(
      `UPDATE schedules SET
         name = ?, scheduled_at = ?, payload_type = ?, content_mode = ?, default_json = ?,
         status = ?, kind = ?, recur_dow = ?, recur_time = ?,
         recur_week_mod = ?, recur_week_rem = ?, last_run_at = ?, recur_fired_at = NULL,
         step_min_s = ?, step_max_s = ?, account_ids_json = ?, rotation_offset = 0,
         variant_mode = ?, variant_count = ?, variant_current = NULL, variant_used = NULL
       WHERE id = ?`
    ).run(
      p.name,
      p.scheduled_at,
      p.payloadType,
      p.mode,
      p.defaultJson,
      p.kind === 'once' ? 'pending' : 'active',
      p.kind,
      p.recur_dow,
      p.recur_time,
      p.recurWeekMod,
      p.recurWeekRem,
      p.initialLastRun,
      p.stepMin,
      p.stepMax,
      p.poolJson,
      p.variantMode,
      p.variantCount,
      id
    );
    db.prepare('DELETE FROM schedule_targets WHERE schedule_id = ?').run(id);
    // As midias dos passos saem ANTES dos passos: com PRAGMA foreign_keys = ON,
    // apagar o passo com filhos referenciando-o falha a transacao.
    db.prepare(
      'DELETE FROM schedule_step_media WHERE step_id IN (SELECT id FROM schedule_steps WHERE schedule_id = ?)'
    ).run(id);
    db.prepare('DELETE FROM schedule_steps WHERE schedule_id = ?').run(id);
    db.prepare('DELETE FROM media_assets WHERE schedule_id = ?').run(id);
    writeScheduleRows(id, p);
    db.exec('COMMIT;');
  } catch (e) {
    db.exec('ROLLBACK;');
    return json(res, 500, { error: 'internal', message: e?.message ?? 'erro ao atualizar' });
  }

  for (const a of oldAssets) {
    if (a.path && !keepPaths.has(a.path)) rmSync(a.path, { force: true });
  }
  return json(res, 200, { ok: true });
}

// --- Handlers de automacao ---

function listRules() {
  const rules = db
    .prepare('SELECT * FROM automation_rules ORDER BY id DESC')
    .all();
  return rules.map((r) => ({
    ...r,
    scope_json: undefined,
    account_ids_json: undefined,
    scope: safeArr(r.scope_json),
    account_ids: safeArr(r.account_ids_json),
    actions: db
      .prepare('SELECT action_type, config_json, order_index FROM automation_actions WHERE rule_id = ? ORDER BY order_index')
      .all(r.id)
      .map((a) => ({ action_type: a.action_type, order_index: a.order_index, config: safeObj(a.config_json) })),
  }));
}

// Valida o corpo de uma regra (create/update). Retorna { error } ou os campos prontos.
function validateRuleBody(body) {
  const { name, trigger_type: rawTrigger, match_type, pattern, case_sensitive, scope, actions, account_ids } = body ?? {};
  const accountIdsJson =
    Array.isArray(account_ids) && account_ids.length
      ? JSON.stringify(account_ids.map(Number).filter(Number.isInteger))
      : null;
  const trigger = ['message', 'message_link', 'join', 'leave'].includes(rawTrigger) ? rawTrigger : 'message';

  if (!String(name ?? '').trim()) return { error: 'nome obrigatorio' };
  if (trigger === 'message') {
    const validMatch = ['starts_with', 'contains', 'ends_with', 'exact'].includes(match_type);
    if (!validMatch || !String(pattern ?? '').trim()) return { error: 'tipo de match e padrao sao obrigatorios' };
  }
  if (!Array.isArray(scope) || scope.length === 0) return { error: 'selecione ao menos um grupo' };
  if (!Array.isArray(actions) || actions.length === 0) return { error: 'defina ao menos uma acao' };

  const prepared = [];
  for (const a of actions) {
    const type = ['group_message', 'dm', 'remove', 'webhook', 'delete_message'].includes(a?.type) ? a.type : null;
    if (!type) continue;
    // "Apagar mensagem" so faz sentido em gatilhos de mensagem (ha algo para apagar).
    if (type === 'delete_message' && trigger !== 'message' && trigger !== 'message_link') {
      return { error: 'apagar mensagem so vale para gatilhos de mensagem' };
    }
    let cfg = {};
    if (type === 'group_message' || type === 'dm') {
      const rawSteps = Array.isArray(a.steps) && a.steps.length
        ? a.steps
        : a.text
          ? [{ type: 'text', text: a.text }]
          : [];
      if (rawSteps.length === 0) return { error: 'uma acao de mensagem esta vazia' };
      const norm = [];
      for (const rs of rawSteps) {
        const n = normalizeStep(rs);
        if (n.error) return { error: n.error };
        norm.push(n);
      }
      cfg = { steps: norm };
      if (norm.length > 1) {
        cfg.step_min_s = Number.isInteger(a.step_min_s) && a.step_min_s >= 0 ? a.step_min_s : 5;
        cfg.step_max_s = Number.isInteger(a.step_max_s) && a.step_max_s >= cfg.step_min_s ? a.step_max_s : cfg.step_min_s;
      }
    } else if (type === 'webhook') {
      if (!/^https?:\/\//i.test(String(a.url ?? ''))) return { error: 'webhook precisa de url http(s)' };
      cfg = { url: String(a.url), secret: String(a.secret ?? '') };
    }
    // Intervalo irregular (janela) antes da proxima acao.
    const dmin = Number.isInteger(a.delay_min_s) && a.delay_min_s >= 0 ? a.delay_min_s : 0;
    const dmax = Number.isInteger(a.delay_max_s) && a.delay_max_s >= dmin ? a.delay_max_s : dmin;
    if (dmax > 0) {
      cfg.delay_min_s = dmin;
      cfg.delay_max_s = dmax;
    }
    prepared.push({ type, cfg });
  }
  if (prepared.length === 0) return { error: 'defina ao menos uma acao valida' };

  return {
    trigger,
    match_type: trigger === 'message' ? match_type : null,
    pattern: trigger === 'message' ? String(pattern) : null,
    case_sensitive: case_sensitive ? 1 : 0,
    scope: JSON.stringify(Array.isArray(scope) ? scope : []),
    account_ids_json: accountIdsJson,
    prepared,
  };
}

function insertActions(ruleId, prepared) {
  const insAct = db.prepare(
    'INSERT INTO automation_actions (rule_id, action_type, config_json, order_index) VALUES (?,?,?,?)'
  );
  prepared.forEach((p, idx) => insAct.run(ruleId, p.type, JSON.stringify(p.cfg), idx));
}

function createRule(res, body) {
  const v = validateRuleBody(body);
  if (v.error) return json(res, 400, { error: 'bad_request', message: v.error });
  const account = db.prepare('SELECT id FROM accounts ORDER BY id LIMIT 1').get();

  db.exec('BEGIN;');
  let ruleId;
  try {
    const r = db
      .prepare(
        `INSERT INTO automation_rules (account_id, name, enabled, trigger_type, match_type, pattern, case_sensitive, scope_json, account_ids_json)
         VALUES (?,?,?,?,?,?,?,?,?)`
      )
      .run(account?.id ?? null, String(body.name).trim(), 1, v.trigger, v.match_type, v.pattern, v.case_sensitive, v.scope, v.account_ids_json);
    ruleId = r.lastInsertRowid;
    insertActions(ruleId, v.prepared);
    db.exec('COMMIT;');
  } catch (e) {
    db.exec('ROLLBACK;');
    return json(res, 500, { error: 'internal', message: e?.message });
  }
  return json(res, 201, { id: ruleId });
}

function updateRule(res, id, body) {
  const existing = db.prepare('SELECT id FROM automation_rules WHERE id = ?').get(id);
  if (!existing) return json(res, 404, { error: 'not_found' });
  const v = validateRuleBody(body);
  if (v.error) return json(res, 400, { error: 'bad_request', message: v.error });

  db.exec('BEGIN;');
  try {
    db.prepare(
      `UPDATE automation_rules SET name=?, trigger_type=?, match_type=?, pattern=?, case_sensitive=?, scope_json=?, account_ids_json=? WHERE id=?`
    ).run(String(body.name).trim(), v.trigger, v.match_type, v.pattern, v.case_sensitive, v.scope, v.account_ids_json, id);
    db.prepare('DELETE FROM automation_actions WHERE rule_id = ?').run(id);
    insertActions(id, v.prepared);
    db.exec('COMMIT;');
  } catch (e) {
    db.exec('ROLLBACK;');
    return json(res, 500, { error: 'internal', message: e?.message });
  }
  return json(res, 200, { ok: true });
}

function toggleRule(res, id) {
  const r = db.prepare('SELECT enabled FROM automation_rules WHERE id = ?').get(id);
  if (!r) return json(res, 404, { error: 'not_found' });
  db.prepare('UPDATE automation_rules SET enabled = ? WHERE id = ?').run(r.enabled ? 0 : 1, id);
  return json(res, 200, { enabled: r.enabled ? 0 : 1 });
}

function deleteRule(res, id) {
  db.exec('BEGIN;');
  try {
    db.prepare('DELETE FROM automation_actions WHERE rule_id = ?').run(id);
    // logs têm FK para a regra: desvincula em vez de apagar, o histórico fica
    db.prepare('UPDATE automation_logs SET rule_id = NULL WHERE rule_id = ?').run(id);
    db.prepare('DELETE FROM automation_rules WHERE id = ?').run(id);
    db.exec('COMMIT;');
  } catch (e) {
    db.exec('ROLLBACK;');
    return json(res, 500, { error: 'internal', message: e?.message });
  }
  return json(res, 200, { ok: true });
}

function listAutoLogs() {
  return db
    .prepare(
      `SELECT l.id, l.target_jid, l.sender_e164, l.matched_text, l.actions_taken, l.created_at,
              r.name AS rule_name, a.label AS chip_label
         FROM automation_logs l
         LEFT JOIN automation_rules r ON r.id = l.rule_id
         LEFT JOIN accounts a ON a.id = l.account_id
        ORDER BY l.id DESC LIMIT 100`
    )
    .all();
}

function safeArr(s) {
  try {
    const v = JSON.parse(s ?? '[]');
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}
function safeObj(s) {
  try {
    return JSON.parse(s ?? '{}');
  } catch {
    return {};
  }
}

// Keymaker: maximo de midias por mensagem (rodizio). Nao e truncamento
// silencioso — passar do teto e erro, para o usuario saber.
const MAX_MEDIAS = 10;

// Midias de um passo. `medias[]` e a forma nova; `media` (singular) segue
// aceito — e o que clientes antigos, planos e a ponte MCP mandam.
function stepMediaList(raw) {
  const list = Array.isArray(raw?.medias) && raw.medias.length
    ? raw.medias
    : raw?.media
      ? [raw.media]
      : [];
  return list.filter((m) => m && m.stored_path);
}

// Keymaker: recusa sintaxe de variacao quebrada ANTES de gravar. Estrito na
// porta, tolerante no disparo — o worker manda o texto literal em vez de
// travar a fila, mas aqui o usuario esta na tela e pode corrigir.
function spinError(text, label) {
  if (typeof text !== 'string' || !text.includes('{{')) return null;
  const v = spinValidate(text);
  return v.ok ? null : `${label}: ${v.errors[0]}`;
}

// Valida e normaliza um passo de sequencia (qualquer formato).
// Retorna { payload_type, body_json, media, medias } ou { error }.
function normalizeStep(raw) {
  const type = ['text', 'image', 'audio', 'video', 'poll'].includes(raw?.type) ? raw.type : 'text';
  const medias = stepMediaList(raw);
  if (medias.length > MAX_MEDIAS) {
    return { error: `maximo de ${MAX_MEDIAS} midias por mensagem (recebidas ${medias.length})` };
  }

  if (type === 'text') {
    const text = String(raw.text ?? '').trim();
    if (!text) return { error: 'mensagem de texto vazia na sequencia' };
    const e = spinError(text, 'texto');
    if (e) return { error: e };
    return { payload_type: 'text', body_json: JSON.stringify({ text }), media: null, medias: [] };
  }
  if (type === 'image' || type === 'video') {
    if (!medias.length) return { error: `envie o arquivo de ${type === 'image' ? 'imagem' : 'video'}` };
    const caption = String(raw.text ?? raw.caption ?? '');
    const e = spinError(caption, 'legenda');
    if (e) return { error: e };
    return { payload_type: type, body_json: JSON.stringify({ caption }), media: medias[0], medias };
  }
  if (type === 'audio') {
    if (!medias.length) return { error: 'envie o arquivo de audio' };
    return { payload_type: 'audio', body_json: JSON.stringify({}), media: medias[0], medias };
  }
  // poll
  const values = Array.isArray(raw.poll?.values)
    ? raw.poll.values.map((v) => String(v).trim()).filter(Boolean)
    : [];
  if (!String(raw.poll?.name ?? '').trim() || values.length < 2) {
    return { error: 'enquete da sequencia precisa de pergunta e 2+ opcoes' };
  }
  const pollErr =
    spinError(raw.poll.name, 'pergunta da enquete') ||
    values.map((v, i) => spinError(v, `opcao ${i + 1} da enquete`)).find(Boolean);
  if (pollErr) return { error: pollErr };
  const selectableCount =
    Number.isInteger(raw.poll.selectableCount) && raw.poll.selectableCount >= 1
      ? Math.min(raw.poll.selectableCount, values.length)
      : 1;
  return {
    payload_type: 'poll',
    body_json: JSON.stringify({ poll: { name: String(raw.poll.name).trim(), values, selectableCount } }),
    media: null,
    medias: [],
  };
}

function listSchedules() {
  return db
    .prepare(
      `SELECT s.id, s.name, s.scheduled_at, s.payload_type, s.content_mode, s.status, s.created_at,
              s.kind, s.recur_dow, s.recur_time, s.recur_week_mod, s.recur_week_rem, s.last_run_at,
              s.variant_mode, s.variant_count, s.variant_current,
              COUNT(st.id) AS total,
              SUM(st.status = 'sent')   AS sent,
              SUM(st.status = 'failed') AS failed,
              SUM(st.status IN ('skipped_no_coverage', 'skipped_no_admin')) AS skipped,
              GROUP_CONCAT(DISTINCT a.label) AS chips
         FROM schedules s
         LEFT JOIN schedule_targets st ON st.schedule_id = s.id
         LEFT JOIN accounts a ON a.id = st.account_id
        GROUP BY s.id
        ORDER BY s.created_at DESC`
    )
    .all();
}

function scheduleDetail(res, id) {
  const schedule = db.prepare('SELECT * FROM schedules WHERE id = ?').get(id);
  if (!schedule) return json(res, 404, { error: 'not_found' });
  const targets = db
    .prepare(
      `SELECT st.id, st.target_id, st.status, st.sent_at, st.error, st.message_json, st.account_id, t.name, t.jid
         FROM schedule_targets st JOIN targets t ON t.id = st.target_id
        WHERE st.schedule_id = ?`
    )
    .all(id);

  // Passos normalizados (para reidratar o editor). Cada passo traz a LISTA de
  // midias (rodizio) e `media` = a primeira, que os clientes antigos leem.
  const rows = db
    .prepare(
      `SELECT * FROM schedule_steps WHERE schedule_id = ?
        ORDER BY COALESCE(option_index, 0), order_index`
    )
    .all(id);

  const stepMediasFor = (stepId, legacy) => {
    const list = db
      .prepare(
        `SELECT path, mimetype, kind, duration_seconds, waveform_json
           FROM schedule_step_media WHERE step_id = ? ORDER BY order_index, id`
      )
      .all(stepId)
      .map((m) => ({
        stored_path: m.path,
        mimetype: m.mimetype ?? null,
        kind: m.kind ?? null,
        duration_seconds: m.duration_seconds ?? null,
        waveform_json: m.waveform_json ?? null,
      }));
    return list.length ? list : legacy ? [legacy] : [];
  };

  const normalized = rows.map((s) => {
    const legacy = s.media_path
      ? {
          stored_path: s.media_path,
          mimetype: s.media_mimetype ?? null,
          kind: s.media_kind ?? null,
          duration_seconds: s.media_duration_seconds ?? null,
          waveform_json: s.media_waveform_json ?? null,
        }
      : null;
    const medias = stepMediasFor(s.id, legacy);
    return {
      order_index: s.order_index,
      option_index: s.option_index ?? 0,
      payload_type: s.payload_type ?? 'text',
      body_json: s.body_json ?? (s.text ? JSON.stringify({ text: s.text }) : '{}'),
      media: medias[0] ?? null,
      medias,
    };
  });

  // Agendamento legado sem passos (midia/enquete/texto unico via default_json):
  // sintetiza um passo para que qualquer agendamento broadcast seja editavel.
  if (normalized.length === 0 && schedule.content_mode === 'broadcast') {
    const body = safeObj(schedule.default_json);
    const pt = schedule.payload_type;
    const assets = db
      .prepare('SELECT * FROM media_assets WHERE schedule_id = ? ORDER BY COALESCE(order_index, 0), id')
      .all(id);
    const base = { order_index: 0, option_index: 0 };
    if (pt === 'poll' && body.poll) {
      normalized.push({ ...base, payload_type: 'poll', body_json: JSON.stringify({ poll: body.poll }), media: null, medias: [] });
    } else if (['image', 'video', 'audio'].includes(pt) && assets.length) {
      const medias = assets.map((a) => ({
        stored_path: a.path,
        mimetype: a.mimetype ?? null,
        kind: a.kind ?? null,
        duration_seconds: a.duration_seconds ?? null,
        waveform_json: a.waveform_json ?? null,
      }));
      const bj = pt === 'audio' ? '{}' : JSON.stringify({ caption: body.text ?? '' });
      normalized.push({ ...base, payload_type: pt, body_json: bj, media: medias[0], medias });
    } else {
      normalized.push({ ...base, payload_type: 'text', body_json: JSON.stringify({ text: body.text ?? '' }), media: null, medias: [] });
    }
  }

  // `options` = passos agrupados por opcao (recorrente variavel).
  // `steps` = a opcao 1, mantido para nao quebrar cliente/plano que le so isso.
  const optionCount = Math.max(1, ...normalized.map((s) => (s.option_index ?? 0) + 1));
  const options = Array.from({ length: optionCount }, (_, i) =>
    normalized.filter((s) => (s.option_index ?? 0) === i)
  ).filter((list) => list.length > 0);

  return json(res, 200, {
    schedule: {
      ...schedule,
      account_ids: safeArr(schedule.account_ids_json),
      recur_week_parity: colsToParity(schedule),
    },
    steps: options[0] ?? [],
    options,
    targets,
  });
}

function cancelSchedule(res, id) {
  const s = db.prepare('SELECT status FROM schedules WHERE id = ?').get(id);
  if (!s) return json(res, 404, { error: 'not_found' });
  // 'pending' = unico aguardando; 'active' = recorrente em vigor. Ambos podem ser cancelados.
  if (s.status !== 'pending' && s.status !== 'active') {
    return json(res, 409, { error: 'not_cancelable', message: 'agendamento nao pode ser cancelado neste estado' });
  }
  db.prepare("UPDATE schedules SET status = 'canceled' WHERE id = ?").run(id);
  db.prepare("UPDATE schedule_targets SET status = 'canceled' WHERE schedule_id = ? AND status = 'pending'").run(id);
  return json(res, 200, { ok: true });
}

// Apaga um agendamento por completo (registros + arquivos de midia).
function deleteSchedule(res, id) {
  const s = db.prepare('SELECT id FROM schedules WHERE id = ?').get(id);
  if (!s) return json(res, 404, { error: 'not_found' });

  const assets = [
    ...db.prepare('SELECT path FROM media_assets WHERE schedule_id = ?').all(id),
    ...db
      .prepare(
        `SELECT m.path FROM schedule_step_media m
           JOIN schedule_steps s ON s.id = m.step_id
          WHERE s.schedule_id = ?`
      )
      .all(id),
    ...db
      .prepare('SELECT media_path AS path FROM schedule_steps WHERE schedule_id = ? AND media_path IS NOT NULL')
      .all(id),
  ];
  db.exec('BEGIN;');
  try {
    db.prepare('DELETE FROM schedule_targets WHERE schedule_id = ?').run(id);
    // Filhos antes do pai (PRAGMA foreign_keys = ON).
    db.prepare(
      'DELETE FROM schedule_step_media WHERE step_id IN (SELECT id FROM schedule_steps WHERE schedule_id = ?)'
    ).run(id);
    db.prepare('DELETE FROM schedule_steps WHERE schedule_id = ?').run(id);
    db.prepare('DELETE FROM media_assets WHERE schedule_id = ?').run(id);
    db.prepare('DELETE FROM schedules WHERE id = ?').run(id);
    db.prepare('DELETE FROM schedule_run_items WHERE schedule_id = ?').run(id);
    db.exec('COMMIT;');
  } catch (e) {
    db.exec('ROLLBACK;');
    return json(res, 500, { error: 'internal', message: e?.message });
  }
  // Remove os arquivos de midia do disco (fora da transacao).
  for (const a of assets) {
    if (a.path) rmSync(a.path, { force: true });
  }
  return json(res, 200, { ok: true });
}

// Reagenda: muda data/hora (unico) ou dia/horario (recorrente) e reabilita o disparo.
function rescheduleSchedule(res, id, body) {
  const s = db.prepare('SELECT * FROM schedules WHERE id = ?').get(id);
  if (!s) return json(res, 404, { error: 'not_found' });

  if (s.kind === 'once') {
    if (!body?.scheduled_at) {
      return json(res, 400, { error: 'bad_request', message: 'data/hora obrigatoria' });
    }
    db.prepare("UPDATE schedules SET scheduled_at = ?, status = 'pending' WHERE id = ?")
      .run(new Date(body.scheduled_at).toISOString(), id);
  } else {
    const dowOk = Number.isInteger(body?.recur_dow) && body.recur_dow >= 0 && body.recur_dow <= 6;
    const timeOk = typeof body?.recur_time === 'string' && /^\d{2}:\d{2}$/.test(body.recur_time);
    if (!dowOk || !timeOk) {
      return json(res, 400, { error: 'bad_request', message: 'dia (0-6) e horario HH:MM obrigatorios' });
    }
    if (body?.recur_week_parity != null && !['odd', 'even'].includes(body.recur_week_parity)) {
      return json(res, 400, { error: 'bad_request', message: 'paridade da semana deve ser "odd", "even" ou ausente' });
    }
    // Paridade ausente no corpo = "toda semana". O reagendamento reescreve a
    // recorrencia inteira, entao a paridade antiga nao sobrevive calada.
    const wk = parityToCols(body?.recur_week_parity);
    archiveRun(db, s); // os alvos sao repostos logo abaixo
    db.prepare(
      `UPDATE schedules SET recur_dow = ?, recur_time = ?, recur_week_mod = ?, recur_week_rem = ?,
              status = 'active', last_run_at = NULL, recur_fired_at = NULL WHERE id = ?`
    ).run(body.recur_dow, body.recur_time, wk.recur_week_mod, wk.recur_week_rem, id);
  }
  // Reabilita todos os alvos, inclusive os pulados: a cobertura/admin e
  // reavaliada no disparo (chipFor), que re-pula sem tentar se nada mudou.
  db.prepare("UPDATE schedule_targets SET status = 'pending', sent_at = NULL, error = NULL, seq_step = 0 WHERE schedule_id = ?").run(id);
  return json(res, 200, { ok: true });
}

// Bind em porta efemera no loopback; o OS escolhe a porta livre.
server.listen(0, '127.0.0.1', () => {
  const { port } = server.address();
  // Self-HTTP (planos/aprovacoes executam contra a propria API) + descoberta MCP.
  plans.setSelf({ port, token: TOKEN });
  integration.setSelf({ port, token: TOKEN });
  // O core Rust le este marcador no stdout para descobrir a porta.
  console.log(`${READY_MARKER}${JSON.stringify({ port })}`);
});

function shutdown(signal) {
  console.error(`[sidecar] recebido ${signal}, encerrando.`);
  // O arquivo de descoberta MCP so vale enquanto o sidecar esta vivo.
  integration.cleanup();
  server.close(() => {
    try {
      db.close();
    } catch {
      /* noop */
    }
    process.exit(0);
  });
  // Failsafe: nao trava se conexoes ficarem penduradas.
  setTimeout(() => process.exit(0), 2000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
// Se o pai (Rust) morrer, o stdin fecha — encerramos junto.
process.stdin.on('close', () => shutdown('stdin-close'));
process.stdin.resume();
