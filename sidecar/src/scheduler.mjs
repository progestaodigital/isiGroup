// Worker do agendador (Fase 2). A fila vive no SQLite (fonte de verdade).
// Um tick periodico re-hidrata a fila a cada arranque: nada se perde em reinicio.
// Disparo sequencial com espacamento curto e levemente aleatorio entre grupos —
// apenas para nao floodar e respeitar rate limit, nunca para evadir deteccao.

import { weekAllows } from './weeks.mjs';
import { createMediaCache } from './mediapool.mjs';
import { applySpin, createDeckSet, nextVariant } from './spin.mjs';

const TICK_MS = 5000;
const SPACING_MIN_MS = 2500;
const SPACING_MAX_MS = 6000;
const SEND_ATTEMPTS = 2; // tentativas por alvo (re-tenta 1x erro transitorio)
const SEND_RETRY_PAUSE_MS = 2000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jitter = () => SPACING_MIN_MS + Math.floor(Math.random() * (SPACING_MAX_MS - SPACING_MIN_MS));

// Sentinelas do roteamento em tempo de disparo (retorno de chipFor):
// pular sem tentar (e sem contar como falha) ou adiar mantendo 'pending'.
const SKIP_NO_COVERAGE = Symbol('skip_no_coverage'); // nenhum chip do pool esta no grupo
const SKIP_NO_ADMIN = Symbol('skip_no_admin'); // grupo "so admins" sem chip admin
const DEFER = Symbol('defer'); // ha chip elegivel, mas nenhum conectado agora

export function createScheduler(db, wa, editionState) {
  const inFlight = new Set();
  let timer = null;

  // --- Keymaker (Fase K): variacao de mensagem/midia ------------------------
  // Na edicao free o recurso e bloqueado, mas o render CONTINUA rodando com o
  // indice 0: a mensagem nunca pode sair com as chaves cruas num grupo (um
  // plano importado via MCP pode ter spintax mesmo na free).
  const isPro = () => editionState?.edition === 'pro';

  // Label do chip, para a variavel {{chip}}. Cache por execucao.
  const labels = new Map();
  function chipLabel(accountId) {
    const id = accountId ?? null;
    if (labels.has(id)) return labels.get(id);
    const row = id
      ? db.prepare('SELECT label FROM accounts WHERE id = ?').get(id)
      : db.prepare('SELECT label FROM accounts ORDER BY id LIMIT 1').get();
    const v = row?.label ?? '';
    labels.set(id, v);
    return v;
  }

  // Midias de um passo (rodizio). Prefere a tabela filha; cai nas colunas
  // legadas do passo quando ela esta vazia (ver migration 019).
  function stepMedias(step) {
    const rows = db
      .prepare(
        `SELECT path, mimetype, kind, duration_seconds, waveform_json
           FROM schedule_step_media WHERE step_id = ? ORDER BY order_index, id`
      )
      .all(step.id);
    if (rows.length) return rows;
    if (step.media_path) {
      return [
        {
          path: step.media_path,
          mimetype: step.media_mimetype,
          kind: step.media_kind,
          duration_seconds: step.media_duration_seconds,
          waveform_json: step.media_waveform_json,
        },
      ];
    }
    return [];
  }

  // Sorteia a midia e ja devolve o buffer. Se o arquivo sorteado desapareceu
  // do disco, tenta as outras — so fica sem midia se TODAS sumirem.
  function pickMedia(medias, cache, key, draw) {
    if (!medias.length) return { media: null, buf: null };
    const idx = medias.length > 1 ? draw(key, medias.length) : 0;
    const order = [idx];
    for (let k = 0; k < medias.length; k++) if (k !== idx) order.push(k);
    for (const k of order) {
      const buf = cache.read(medias[k].path);
      if (buf) {
        if (k !== idx) console.error(`[sched] midia ${idx} ausente; usando a variacao ${k}`);
        return { media: medias[k], buf };
      }
    }
    return { media: medias[idx], buf: null };
  }

  // Quantas opcoes de mensagem o agendamento tem (recorrente variavel).
  // Conta no banco em vez de confiar em variant_count: se o usuario apagou uma
  // opcao entre disparos, o total reflete a realidade e nextVariant sanea os
  // indices gravados que sairam de faixa.
  function variantTotal(scheduleId) {
    const row = db
      .prepare(
        'SELECT COUNT(DISTINCT COALESCE(option_index, 0)) AS n FROM schedule_steps WHERE schedule_id = ?'
      )
      .get(scheduleId);
    return Math.max(1, row?.n ?? 1);
  }

  // Opcao do disparo EM CURSO. Para o recorrente, foi gravada na transacao que
  // marcou o dia — a retomada le daqui em vez de sortear de novo.
  function currentOption(schedule) {
    const total = variantTotal(schedule.id);
    const cur = Number.isInteger(schedule.variant_current) ? schedule.variant_current : 0;
    return cur >= 0 && cur < total ? cur : 0;
  }

  // Sorteia a opcao do proximo disparo recorrente (estado persistido).
  function pickVariant(schedule) {
    const total = variantTotal(schedule.id);
    if (total <= 1 || !isPro()) return { index: 0, used: [0] };
    const mode = schedule.variant_mode === 'sequential' ? 'sequential' : 'random';
    return nextVariant(
      total,
      parseArr(schedule.variant_used),
      Number.isInteger(schedule.variant_current) ? schedule.variant_current : null,
      mode
    );
  }

  // Passos da opcao escolhida. Se a opcao gravada sumiu (edicao do usuario),
  // cai na opcao 0 em vez de nao enviar nada.
  function loadSteps(scheduleId, optionIndex) {
    const q = (opt) =>
      db
        .prepare(
          `SELECT * FROM schedule_steps
            WHERE schedule_id = ? AND COALESCE(option_index, 0) = ?
            ORDER BY order_index`
        )
        .all(scheduleId, opt);
    const steps = q(optionIndex);
    if (steps.length === 0 && optionIndex !== 0) {
      console.error(`[sched] #${scheduleId}: opcao ${optionIndex} nao existe mais; usando a opcao 1`);
      return q(0);
    }
    return steps;
  }

  // Roteamento por chip (Milestone 2). account_id nulo = conta primaria.
  const isReachable = (accountId) =>
    accountId ? wa.isAccountConnected(accountId) : wa.isConnected();
  function sendVia(accountId, jid, content) {
    if (accountId) {
      if (!wa.isAccountConnected(accountId)) throw new Error('chip desconectado');
      return wa.accountSend(accountId, jid, content);
    }
    return wa.sendContent(jid, content); // conta primaria (single-chip)
  }
  const anyConnected = () => wa.isConnected() || wa.connectedAccountIds().length > 0;

  // Grupo em modo "so admins enviam"? (aviso de comunidade ou announce=1 na sync).
  // announce NULL = desconhecido (sync antiga): nao restringe, comporta-se como antes.
  const isAdminOnly = (row) => row?.type === 'community_announce' || row?.announce === 1;

  // Chips do pool aptos a postar no grupo: membros e, em grupo "so admins", admins.
  function eligibleChips(jid, pool) {
    const ph = pool.map(() => '?').join(',');
    const rows = db
      .prepare(`SELECT account_id, is_admin, type, announce FROM targets WHERE jid = ? AND account_id IN (${ph})`)
      .all(jid, ...pool);
    const adminOnly = rows.some(isAdminOnly);
    const members = rows.map((r) => r.account_id).filter(Boolean);
    const eligible = rows
      .filter((r) => !adminOnly || r.is_admin === 1)
      .map((r) => r.account_id)
      .filter(Boolean);
    return { members, eligible };
  }

  // Marca o alvo como pulado (decisao de roteamento, nao falha de envio).
  function markSkipped(targetId, sentinel) {
    const st = sentinel === SKIP_NO_ADMIN ? 'skipped_no_admin' : 'skipped_no_coverage';
    db.prepare("UPDATE schedule_targets SET status = ?, sent_at = NULL, error = NULL WHERE id = ?").run(st, targetId);
    return st;
  }

  // Envio com re-tentativa para erro transitorio (Timed Out, rate limit…).
  // Chip caiu no meio -> propaga na hora (o chamador mantem o alvo pendente).
  async function sendWithRetry(acct, jid, content) {
    for (let attempt = 1; ; attempt++) {
      try {
        return await sendVia(acct, jid, content);
      } catch (e) {
        if (attempt >= SEND_ATTEMPTS || !isReachable(acct)) throw e;
        console.error(`[sched] envio falhou (tentativa ${attempt}: ${e?.message}); repetindo`);
        await sleep(SEND_RETRY_PAUSE_MS);
      }
    }
  }

  function start() {
    // Re-hidratacao: agendamentos que ficaram 'sending' (app caiu no meio)
    // voltam para 'pending' e os alvos ja enviados continuam marcados como sent.
    db.prepare("UPDATE schedules SET status = 'pending' WHERE status = 'sending'").run();
    timer = setInterval(() => tick().catch((e) => console.error('[sched] tick erro:', e?.message)), TICK_MS);
    tick().catch(() => {});
    console.error('[sched] worker iniciado');
  }

  function stop() {
    if (timer) clearInterval(timer);
  }

  async function tick() {
    if (!anyConnected()) return; // nenhum chip conectado; tenta no proximo tick
    await tickOnce();
    await tickRecurring();
  }

  // --- Disparo unico ---
  async function tickOnce() {
    const nowIso = new Date().toISOString();
    const due = db
      .prepare(
        "SELECT id FROM schedules WHERE kind = 'once' AND status = 'pending' AND scheduled_at <= ? ORDER BY scheduled_at"
      )
      .all(nowIso);

    for (const { id } of due) {
      if (inFlight.has(id)) continue;
      inFlight.add(id);
      try {
        await processOnce(id);
      } catch (e) {
        console.error(`[sched] falha no agendamento ${id}:`, e?.message);
      } finally {
        inFlight.delete(id);
      }
    }
  }

  async function processOnce(scheduleId) {
    const schedule = db.prepare('SELECT * FROM schedules WHERE id = ?').get(scheduleId);
    if (!schedule || schedule.status !== 'pending') return;
    db.prepare("UPDATE schedules SET status = 'sending' WHERE id = ?").run(scheduleId);
    await sendPending(scheduleId, schedule);
    finalizeStatus(scheduleId);
  }

  // --- Disparo recorrente (semanal: dia da semana + horario local) ---
  async function tickRecurring() {
    const now = new Date();
    const dow = now.getDay();
    const hhmm = `${pad(now.getHours())}:${pad(now.getMinutes())}`;
    const today = localDate(now);

    const recs = db
      .prepare("SELECT id FROM schedules WHERE kind = 'recurring' AND status = 'active'")
      .all();
    const getRow = db.prepare("SELECT * FROM schedules WHERE id = ? AND status = 'active'");

    for (const { id } of recs) {
      // Rele a linha AQUI, nao antes do loop: os ticks se sobrepoem (setInterval
      // nao espera o await), e enquanto este tick enviava outro agendamento um
      // tick paralelo pode ter disparado este. Com a linha velha, last_run_at
      // ainda nao era hoje -> repunha os alvos e reenviava tudo (disparo dobrado).
      const s = getRow.get(id);
      if (!s) continue;
      if (s.recur_dow !== dow) continue;
      // Filtro opcional de paridade da semana ISO (semanas pares/impares).
      // Sem filtro, weekAllows e sempre true (comportamento de toda semana).
      // Semana que nao bate nao dispara e nao deixa nada pendente: o proximo
      // disparo e na proxima semana valida, pelo caminho normal.
      if (!weekAllows(s, now)) continue;
      if (hhmm < (s.recur_time ?? '99:99')) continue; // ainda nao chegou a hora
      if (inFlight.has(s.id)) continue;

      const firstToday = s.last_run_at !== today;
      if (!firstToday) {
        // Ja disparou hoje (ou foi criado hoje para pular o dia). Retomada no
        // mesmo dia: so quando o disparo de hoje realmente COMECOU
        // (recur_fired_at) e sobraram alvos pendentes (chip/app caiu no meio).
        if (s.recur_fired_at !== today) continue;
        const pend = db
          .prepare("SELECT COUNT(*) AS n FROM schedule_targets WHERE schedule_id = ? AND status = 'pending'")
          .get(s.id).n;
        if (pend === 0) continue;
      }

      inFlight.add(s.id);
      try {
        if (firstToday) {
          // Marca o dia ANTES de enviar: no maximo um disparo por dia, sem duplicar.
          // Catch-up: se o app estava fora as 19:00 e subiu 19:10, ainda dispara hoje.
          // O reset revive inclusive alvos pulados: a cobertura e reavaliada no
          // disparo (chipFor), que re-pula sem tentar se continuar descoberto.
          // RECORRENTE VARIAVEL: a opcao e sorteada AQUI, na mesma transacao
          // que marca o dia e repoe os alvos, e fica gravada em
          // variant_current. A retomada do mesmo dia LE esse valor (ver o
          // caminho `!firstToday` acima) — se sorteasse de novo, metade dos
          // grupos receberia outra mensagem e `seq_step` apontaria para o
          // passo de outra opcao.
          const variant = pickVariant(s);
          db.exec('BEGIN;');
          try {
            archiveRun(db, s); // guarda o disparo anterior antes de repor os alvos (aba Log)
            db.prepare(
              `UPDATE schedules SET last_run_at = ?, recur_fired_at = ?, variant_current = ?, variant_used = ?
                 WHERE id = ?`
            ).run(today, today, variant.index, JSON.stringify(variant.used), s.id);
            db.prepare(
              "UPDATE schedule_targets SET status = 'pending', sent_at = NULL, error = NULL, seq_step = 0 WHERE schedule_id = ?"
            ).run(s.id);
            db.exec('COMMIT;');
          } catch (e) {
            db.exec('ROLLBACK;');
            throw e;
          }
          s.variant_current = variant.index;
          const totalOpts = variantTotal(s.id);
          const qual = totalOpts > 1 ? ` opcao ${variant.index + 1}/${totalOpts}` : '';
          console.error(`[sched] recorrente #${s.id} disparando ${today} ${hhmm}${qual}`);
        }
        const r = await sendPending(s.id, s); // status do schedule permanece 'active'
        if (!firstToday && r.attempted > 0) {
          console.error(`[sched] recorrente #${s.id}: retomada de hoje — ${r.sent} enviado(s), ${r.failed} falha(s)`);
        }
      } catch (e) {
        console.error(`[sched] falha no recorrente ${s.id}:`, e?.message);
      } finally {
        inFlight.delete(s.id);
      }
    }
  }

  // --- Loop de envio compartilhado ---
  // Retorna contadores { attempted, sent, failed, skipped, deferred } — a
  // retomada recorrente usa `attempted` para logar/rotacionar so quando ha acao.
  async function sendPending(scheduleId, schedule) {
    const targets = db
      .prepare(
        `SELECT st.id, st.message_json, st.account_id, st.seq_step,
                t.jid, t.name, t.type, t.is_admin, t.announce
           FROM schedule_targets st
           JOIN targets t ON t.id = st.target_id
          WHERE st.schedule_id = ? AND st.status = 'pending'`
      )
      .all(scheduleId);

    // Multi-chip: pool de chips selecionado + offset de rotacao (rodizio por execucao).
    const pool = parseArr(schedule.account_ids_json);
    const offset = schedule.rotation_offset || 0;
    // Resolve o chip de cada alvo EM TEMPO DE DISPARO (rodizio + failover) e
    // grava o chip real usado. Pode devolver uma sentinela: SKIP_* (pular sem
    // tentar — grupo descoberto ou "so admins" sem chip admin) ou DEFER
    // (nenhum chip elegivel conectado agora — mantem pendente para retomada).
    const chipFor = (tgt, i) => {
      if (!pool.length) {
        // Single-chip: chip fixo do alvo (null = primaria). Grupo "so admins"
        // em que a conta nao e admin: pula em vez de falhar toda execucao.
        if (isAdminOnly(tgt) && !tgt.is_admin) return SKIP_NO_ADMIN;
        return tgt.account_id;
      }
      const { members, eligible } = eligibleChips(tgt.jid, pool);
      if (!members.length) return SKIP_NO_COVERAGE;
      if (!eligible.length) return SKIP_NO_ADMIN;
      const connected = eligible.filter((id) => wa.isAccountConnected(id)).sort((a, b) => a - b);
      if (!connected.length) return DEFER;
      const acct = connected[(offset + i) % connected.length];
      if (acct !== tgt.account_id) {
        db.prepare('UPDATE schedule_targets SET account_id = ? WHERE id = ?').run(acct, tgt.id);
        tgt.account_id = acct;
      }
      return acct;
    };

    // Sequencia de mensagens (broadcast texto): 1+ passos com intervalo entre eles.
    // No recorrente variavel, os passos sao os da opcao sorteada para este dia.
    if (schedule.content_mode === 'broadcast') {
      const steps = loadSteps(scheduleId, currentOption(schedule));
      if (steps.length > 0) {
        const stats = await sendSequence(scheduleId, schedule, targets, steps, chipFor);
        if (pool.length && stats.attempted > 0) bumpRotation(scheduleId);
        return stats;
      }
      // sem passos: agendamento legado (midia/poll/texto unico via default_json)
    }

    // Midia (imagem/audio/video): N variacoes, sorteadas POR GRUPO. O cache
    // com orcamento de bytes evita somar os arquivos todos na RAM.
    let medias = [];
    if (['audio', 'video', 'image'].includes(schedule.payload_type)) {
      medias = db
        .prepare(
          `SELECT path, mimetype, kind, duration_seconds, waveform_json
             FROM media_assets WHERE schedule_id = ? ORDER BY COALESCE(order_index, 0), id`
        )
        .all(scheduleId);
    }
    const cache = createMediaCache();
    const draw = createDeckSet(); // baralhos desta execucao (sem repetir entre grupos)

    const stats = { attempted: 0, sent: 0, failed: 0, skipped: 0, deferred: 0 };
    for (let i = 0; i < targets.length; i++) {
      const tgt = targets[i];
      const acct = chipFor(tgt, i);
      if (acct === SKIP_NO_COVERAGE || acct === SKIP_NO_ADMIN) {
        const st = markSkipped(tgt.id, acct);
        stats.skipped++;
        console.error(`[sched] #${scheduleId} pulado (${st}) -> ${tgt.name || tgt.jid}`);
        continue;
      }
      if (acct === DEFER) {
        stats.deferred++;
        continue; // permanece 'pending'; retomada quando um chip reconectar
      }
      // Um sorteio POR GRUPO: midia, texto e legenda resolvidos agora.
      const { media, buf } = pickMedia(medias, cache, 'midia', draw);
      const ctx = { grupo: tgt.name ?? '', chip: chipLabel(acct), now: new Date() };
      const content = applySpin(buildContent(schedule, tgt, media, buf), {
        ctx,
        draw: isPro() ? draw : () => 0,
      });

      stats.attempted++;
      try {
        await sendWithRetry(acct, tgt.jid, content);
        db.prepare(
          "UPDATE schedule_targets SET status = 'sent', sent_at = ?, error = NULL WHERE id = ?"
        ).run(new Date().toISOString(), tgt.id);
        stats.sent++;
        console.error(`[sched] enviado #${scheduleId}${acct ? ` [chip ${acct}]` : ''} -> ${tgt.name || tgt.jid}`);
      } catch (e) {
        if (!isReachable(acct)) {
          stats.deferred++;
          console.error(`[sched] chip indisponivel durante #${scheduleId}; mantendo pendentes`);
          continue;
        }
        db.prepare("UPDATE schedule_targets SET status = 'failed', error = ? WHERE id = ?").run(
          e?.message ?? 'erro', tgt.id
        );
        stats.failed++;
        console.error(`[sched] FALHA #${scheduleId} -> ${tgt.name || tgt.jid}: ${e?.message}`);
      }

      if (i < targets.length - 1) await sleep(jitter());
    }
    if (pool.length && stats.attempted > 0) bumpRotation(scheduleId);
    return stats;
  }

  // Avanca o offset de rotacao do schedule (rodizio entre execucoes).
  function bumpRotation(scheduleId) {
    db.prepare('UPDATE schedules SET rotation_offset = rotation_offset + 1 WHERE id = ?').run(scheduleId);
  }

  function finalizeStatus(scheduleId) {
    const counts = db
      .prepare(
        `SELECT
           SUM(status = 'sent')   AS sent,
           SUM(status = 'failed') AS failed,
           SUM(status = 'pending') AS pending,
           COUNT(*) AS total
         FROM schedule_targets WHERE schedule_id = ?`
      )
      .get(scheduleId);

    let status;
    if (counts.pending > 0) status = 'pending'; // sobrou algo (ex: caiu a conexao) — re-tenta no proximo tick
    else if (counts.failed === 0) status = 'sent';
    else if (counts.sent === 0) status = 'failed';
    else status = 'partial';

    db.prepare('UPDATE schedules SET status = ? WHERE id = ?').run(status, scheduleId);
  }

  // Envio de sequencia POR GRUPO: cada alvo recebe a sequencia COMPLETA
  // (passos 1..N, com a janela step_min_s..step_max_s entre passos) antes de
  // o disparo passar ao proximo grupo. Entre grupos, o espacamento anti-flood.
  // Resumability (#7): `seq_step` por alvo guarda o ultimo passo enviado; numa
  // queda, ao re-rodar, cada alvo retoma de onde parou (sem reenviar passos).
  async function sendSequence(scheduleId, schedule, targets, steps, chipFor) {
    const minMs = (schedule.step_min_s ?? 0) * 1000;
    const maxMs = Math.max(minMs, (schedule.step_max_s ?? schedule.step_min_s ?? 0) * 1000);
    const stepWait = () => minMs + Math.floor(Math.random() * Math.max(1, maxMs - minMs + 1));
    const stats = { attempted: 0, sent: 0, failed: 0, skipped: 0, deferred: 0 };
    const failed = {}; // target.id -> erro
    const stuck = new Set(); // alvos cujo chip caiu no meio -> seguem 'pending'
    const skipped = new Set(); // alvos pulados no roteamento (ja marcados no DB)
    // Cada alvo usa um unico chip em toda a sequencia (resolvido uma vez).
    const chipByTarget = {};
    targets.forEach((t, i) => {
      const c = chipFor ? chipFor(t, i) : t.account_id;
      if (c === SKIP_NO_COVERAGE || c === SKIP_NO_ADMIN) {
        const st = markSkipped(t.id, c);
        skipped.add(t.id);
        stats.skipped++;
        console.error(`[sched] seq #${scheduleId} pulado (${st}) -> ${t.name || t.jid}`);
      } else if (c === DEFER) {
        stuck.add(t.id); // nenhum chip elegivel conectado agora -> segue 'pending'
        stats.deferred++;
      } else {
        chipByTarget[t.id] = c;
      }
    });
    // Nada a enviar (tudo pulado/adiado): sai sem gastar as esperas entre passos.
    if (targets.every((t) => skipped.has(t.id) || stuck.has(t.id))) return stats;

    // Midia lida sob demanda, com cache por caminho e orcamento de bytes (o
    // rodizio pode ter N arquivos por passo — ver mediapool.mjs).
    //
    // O TEXTO nao pode mais ser montado uma vez e reusado em todos os grupos:
    // cada grupo recebe o seu sorteio. Por isso o conteudo passa a ser montado
    // DENTRO do loop de alvos (`contentFor`), enquanto a leitura de disco
    // continua acontecendo uma vez por arquivo, no cache.
    const cache = createMediaCache();
    const draw = createDeckSet(); // baralhos desta execucao (por passo e campo)
    const mediasByStep = steps.map((step) => stepMedias(step));

    const contentFor = (s, ctx) => {
      const { media, buf } = pickMedia(mediasByStep[s], cache, `s${s}:midia`, draw);
      const base = buildStepContent(steps[s], media, buf);
      return applySpin(base, {
        ctx,
        draw: isPro() ? (key, total) => draw(`s${s}:${key}`, total) : () => 0,
      });
    };

    for (let i = 0; i < targets.length; i++) {
      const tgt = targets[i];
      if (stuck.has(tgt.id) || skipped.has(tgt.id)) continue;
      const acct = chipByTarget[tgt.id];
      let sentAny = false; // enviou algum passo a este grupo nesta execucao?
      // Contexto das variaveis deste grupo ({{grupo}}, {{chip}}, {{saudacao}}…).
      const ctx = { grupo: tgt.name ?? '', chip: chipLabel(acct), now: new Date() };

      for (let s = 0; s < steps.length; s++) {
        if (s < (tgt.seq_step || 0)) continue; // passo ja enviado a este alvo (retomada)
        // Intervalo entre mensagens do MESMO grupo (nao antes da primeira).
        if (sentAny) {
          const wait = stepWait();
          console.error(`[sched] seq #${scheduleId}: aguardando ${Math.round(wait / 1000)}s ate o passo ${s + 1} -> ${tgt.name || tgt.jid}`);
          await sleep(wait);
        }
        stats.attempted++;
        try {
          await sendWithRetry(acct, tgt.jid, contentFor(s, ctx));
          db.prepare('UPDATE schedule_targets SET seq_step = ? WHERE id = ?').run(s + 1, tgt.id);
          tgt.seq_step = s + 1;
          sentAny = true;
          console.error(`[sched] seq #${scheduleId} passo ${s + 1}/${steps.length}${acct ? ` [chip ${acct}]` : ''} -> ${tgt.name || tgt.jid}`);
        } catch (e) {
          if (!isReachable(acct)) {
            console.error(`[sched] chip indisponivel na sequencia #${scheduleId}; mantendo pendente`);
            stuck.add(tgt.id); // segue 'pending' -> retomado quando reconectar (seq_step preserva o progresso)
            stats.deferred++;
          } else {
            failed[tgt.id] = e?.message ?? 'erro';
          }
          break; // interrompe a sequencia deste grupo; segue para o proximo
        }
      }

      // Espacamento anti-flood entre grupos (nao apos o ultimo).
      if (sentAny && i < targets.length - 1) await sleep(jitter());
    }

    // Marca status final por alvo (sequencia concluida). seq_step volta a 0.
    const now = new Date().toISOString();
    for (const tgt of targets) {
      if (stuck.has(tgt.id)) continue; // chip caiu -> permanece 'pending' (re-tenta)
      if (skipped.has(tgt.id)) continue; // ja marcado como pulado no roteamento
      if (failed[tgt.id]) {
        db.prepare("UPDATE schedule_targets SET status = 'failed', error = ? WHERE id = ?").run(failed[tgt.id], tgt.id);
        stats.failed++;
      } else {
        db.prepare("UPDATE schedule_targets SET status = 'sent', sent_at = ?, error = NULL, seq_step = 0 WHERE id = ?").run(now, tgt.id);
        stats.sent++;
      }
    }
    return stats;
  }

  return { start, stop, tick };
}

// Copia o resultado do ultimo disparo de um recorrente para o historico
// (schedule_run_items) — chamar ANTES de qualquer reset de schedule_targets e
// zerar recur_fired_at junto, senao o mesmo disparo seria arquivado 2x.
// `s` = linha de schedules ANTES do reset.
export function archiveRun(db, s) {
  if (s?.kind !== 'recurring' || !s.recur_fired_at) return;
  db.prepare(
    `INSERT INTO schedule_run_items
       (schedule_id, run_date, option_index, group_name, group_jid, account_id, status, sent_at, error)
     SELECT st.schedule_id, ?, ?, t.name, t.jid, st.account_id, st.status, st.sent_at, st.error
       FROM schedule_targets st JOIN targets t ON t.id = st.target_id
      WHERE st.schedule_id = ?`
  ).run(s.recur_fired_at, Number.isInteger(s.variant_current) ? s.variant_current : null, s.id);
}

// Conteudo de um PASSO de sequencia (autossuficiente: tipo + corpo + midia).
// `media` e a variacao SORTEADA: waveform, duracao e mimetype do audio vem
// dela, nao das colunas do passo — cada arquivo tem os seus (Fase K5).
function buildStepContent(step, media, mediaBuffer) {
  const type = step.payload_type || 'text';
  const body = step.body_json ? parseContent(step.body_json) : { text: step.text ?? '' };
  switch (type) {
    case 'image':
      return { image: mediaBuffer, caption: body.caption ? String(body.caption) : undefined };
    case 'video':
      return { video: mediaBuffer, caption: body.caption ? String(body.caption) : undefined };
    case 'audio':
      return {
        audio: mediaBuffer,
        ptt: true,
        mimetype: media?.mimetype || step.media_mimetype || 'audio/ogg; codecs=opus',
        seconds: media?.duration_seconds || step.media_duration_seconds || undefined,
        waveform: waveformBuffer(media?.waveform_json ?? step.media_waveform_json),
      };
    case 'poll':
      return { poll: body.poll };
    default:
      return { text: body.text ?? step.text ?? '' };
  }
}

// Monta o objeto de conteudo do Baileys conforme o tipo do agendamento (legado/per_target).
function buildContent(schedule, tgt, media, mediaBuffer) {
  switch (schedule.payload_type) {
    case 'audio':
      return {
        audio: mediaBuffer,
        ptt: true, // nota de voz (com a ondinha), nao anexo de arquivo
        mimetype: media?.mimetype || 'audio/ogg; codecs=opus',
        seconds: media?.duration_seconds || undefined,
        waveform: waveformBuffer(media?.waveform_json),
      };
    case 'image': {
      const c = parseContent(schedule.default_json);
      return { image: mediaBuffer, caption: c.text ? String(c.text) : undefined };
    }
    case 'video': {
      const c = parseContent(schedule.default_json);
      return { video: mediaBuffer, caption: c.text ? String(c.text) : undefined };
    }
    case 'poll': {
      const c = parseContent(schedule.default_json);
      const p = c.poll ?? {};
      return { poll: { name: p.name, values: p.values, selectableCount: p.selectableCount ?? 1 } };
    }
    default: {
      // texto: suporta override por alvo (per_target)
      return schedule.content_mode === 'per_target' && tgt.message_json
        ? parseContent(tgt.message_json)
        : parseContent(schedule.default_json);
    }
  }
}

function waveformBuffer(waveformJson) {
  if (!waveformJson) return undefined;
  try {
    const arr = JSON.parse(waveformJson);
    return Array.isArray(arr) ? Uint8Array.from(arr) : undefined;
  } catch {
    return undefined;
  }
}

function parseContent(jsonStr) {
  try {
    return JSON.parse(jsonStr ?? '{}');
  } catch {
    return { text: '' };
  }
}

// Array de account_ids (pool de chips) a partir do JSON; [] se ausente/invalido.
function parseArr(jsonStr) {
  try {
    const v = JSON.parse(jsonStr ?? '[]');
    return Array.isArray(v) ? v.filter((n) => Number.isInteger(n)) : [];
  } catch {
    return [];
  }
}

const pad = (n) => String(n).padStart(2, '0');

// Data local YYYY-MM-DD (para marcar o dia do disparo recorrente).
export function localDate(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
