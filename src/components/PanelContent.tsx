// Banners e avisos pop-up vindos do painel isitools (GET /v1/banners e /v1/notices).
// O Rust faz a chamada com a license_key do keyring; aqui fica o cache e as regras.
// Nenhuma falha trava o app: sem resposta nem cache, o banner some e não há aviso.
import { useEffect, useRef, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { panelGet } from "../lib/api";
import alertaUrl from "../assets/alerta.wav";

type Banner = { id: string; html: string; link_url: string | null };
type BannersResp = { aspect_ratio: { width: number; height: number }; banners: Banner[] };
type Notice = {
  id: string;
  title: string;
  message: string;
  cta_label: string | null;
  cta_url: string | null;
  frequency: "once" | "every_n_hours" | "every_launch";
  interval_hours: number | null;
  dismissible: boolean;
  updated_at: string;
};
type NoticesResp = { poll_interval_minutes: number; notices: Notice[] };

// Chamada com fallback para a última resposta boa salva localmente.
async function comCache<T>(resource: "banners" | "notices"): Promise<T | null> {
  const chave = `isi.panel.${resource}`;
  try {
    const r = await panelGet<T>(resource);
    try { localStorage.setItem(chave, JSON.stringify(r)); } catch {}
    return r;
  } catch {
    try {
      const c = localStorage.getItem(chave);
      return c ? (JSON.parse(c) as T) : null;
    } catch {
      return null;
    }
  }
}

// Só http(s) sai para o navegador padrão; nada abre dentro do app.
function abrirFora(url: string | null) {
  if (url && /^https?:\/\//i.test(url)) openUrl(url).catch(() => {});
}

// ---------- Banners ----------

let bannersDaSessao: Promise<BannersResp | null> | null = null;
function carregarBanners() {
  // Uma chamada por sessão; a ordem embaralhada (Fisher–Yates) vale até fechar o app.
  bannersDaSessao ??= comCache<BannersResp>("banners").then((r) => {
    if (!r || !Array.isArray(r.banners)) return null;
    const b = [...r.banners];
    for (let i = b.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [b[i], b[j]] = [b[j], b[i]];
    }
    return { ...r, banners: b };
  });
  return bannersDaSessao;
}

// Cada vez que a Visão geral abre mostra o próximo da ordem embaralhada: um banner
// por visita, sem rotação enquanto a tela está aberta.
let visitas = 0;

export function PanelBanner() {
  const [dados, setDados] = useState<BannersResp | null>(null);
  const pos = useRef<number | null>(null); // ref: o StrictMode roda o efeito 2x, mas conta 1 visita

  useEffect(() => {
    let vivo = true;
    if (pos.current == null) pos.current = visitas++;
    carregarBanners().then((r) => vivo && setDados(r));
    return () => { vivo = false; };
  }, []);

  const total = dados?.banners.length ?? 0;
  if (!dados || total === 0 || pos.current == null) return null;
  const banner = dados.banners[pos.current % total];
  const { width, height } = dados.aspect_ratio ?? {};
  const proporcao = width > 0 && height > 0 ? height / width : 375 / 1200;
  return (
    <div className="panel-banner">
      <BannerFrame key={banner.id} banner={banner} proporcao={proporcao} />
    </div>
  );
}

// html/body sem margem; a altura do body é a do conteúdo (é ela que medimos).
function comBase(html: string) {
  const base = "<style>html,body{margin:0}html{overflow:hidden}</style>";
  return /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, (m) => m + base) : base + html;
}

function BannerFrame({ banner, proporcao }: { banner: Banner; proporcao: number }) {
  // sandbox="allow-same-origin" SEM allow-scripts: o HTML não executa nada (não alcança o
  // app nem o Tauri) e não envia formulário, abre pop-up ou navega o topo. A mesma origem
  // só serve para o app medir a altura do conteúdo. Se o frame navegar mesmo assim
  // (ex.: meta refresh), o 2º load recria o iframe com o HTML original.
  const ref = useRef<HTMLIFrameElement>(null);
  const carregou = useRef(false);
  const obs = useRef<ResizeObserver | null>(null);
  const [recarga, setRecarga] = useState(0);
  const [altura, setAltura] = useState<number | null>(null);

  useEffect(() => () => obs.current?.disconnect(), []);

  const medir = () => {
    const body = ref.current?.contentDocument?.body;
    if (!body) return;
    const h = Math.ceil(body.scrollHeight);
    setAltura(h > 10 ? h : null); // conteúdo sem altura própria (ex.: só absolutos): usa a proporção
  };

  return (
    <>
      <iframe
        ref={ref}
        key={recarga}
        title="Banner"
        sandbox="allow-same-origin"
        referrerPolicy="no-referrer"
        srcDoc={comBase(banner.html)}
        style={altura != null ? { height: altura } : { aspectRatio: `${1 / proporcao}` }}
        onLoad={() => {
          if (carregou.current) { carregou.current = false; setRecarga((r) => r + 1); return; }
          carregou.current = true;
          medir();
          obs.current?.disconnect();
          const body = ref.current?.contentDocument?.body;
          if (body) { obs.current = new ResizeObserver(medir); obs.current.observe(body); }
        }}
      />
      {/* Camada por cima: todo clique vem para cá, nunca para links do HTML. */}
      <div
        className={`panel-banner-hit ${banner.link_url ? "link" : ""}`}
        onClick={() => abrirFora(banner.link_url)}
        role={banner.link_url ? "link" : undefined}
        aria-label={banner.link_url ? "Abrir banner no navegador" : undefined}
      />
    </>
  );
}

// ---------- Avisos ----------

type Estado = Record<string, { last_shown_at: number | null; dismissed: boolean }>;
const CHAVE_ESTADO = "isi.notices";
const mostradosNestaAbertura = new Set<string>(); // every_launch: polls da mesma sessão não contam

function lerEstado(): Estado {
  try { return JSON.parse(localStorage.getItem(CHAVE_ESTADO) || "{}") as Estado; } catch { return {}; }
}
function salvarEstado(e: Estado) {
  try { localStorage.setItem(CHAVE_ESTADO, JSON.stringify(e)); } catch {}
}

function apto(n: Notice, s: Estado[string] | undefined, agora: number): boolean {
  if (s?.dismissed) return false;
  const ultimo = s?.last_shown_at ?? null;
  switch (n.frequency) {
    case "once":
      return ultimo == null;
    case "every_n_hours":
      return ultimo == null || (n.interval_hours != null && agora - ultimo >= n.interval_hours * 3_600_000);
    case "every_launch":
      return !mostradosNestaAbertura.has(n.id);
    default:
      return false;
  }
}

export function PanelNotices() {
  const [fila, setFila] = useState<Notice[]>([]);
  const atual = fila[0] ?? null;

  useEffect(() => {
    let vivo = true;
    let timer: ReturnType<typeof setTimeout>;
    const ciclo = async () => {
      const r = await comCache<NoticesResp>("notices");
      if (!vivo) return;
      if (r && Array.isArray(r.notices)) {
        const estado = lerEstado();
        const ids = new Set(r.notices.map((n) => n.id));
        for (const id of Object.keys(estado)) if (!ids.has(id)) delete estado[id];
        salvarEstado(estado);
        const agora = Date.now();
        const novos = r.notices.filter((n) => apto(n, estado[n.id], agora));
        setFila((f) => [...f, ...novos.filter((n) => !f.some((x) => x.id === n.id))]);
      }
      const min = r?.poll_interval_minutes;
      timer = setTimeout(ciclo, (typeof min === "number" && min > 0 ? min : 15) * 60_000);
    };
    ciclo();
    return () => { vivo = false; clearTimeout(timer); };
  }, []);

  // Ao exibir: grava last_shown_at e toca o alerta.
  useEffect(() => {
    if (!atual) return;
    mostradosNestaAbertura.add(atual.id);
    const e = lerEstado();
    e[atual.id] = { dismissed: e[atual.id]?.dismissed ?? false, last_shown_at: Date.now() };
    salvarEstado(e);
    new Audio(alertaUrl).play().catch(() => {});
  }, [atual?.id]);

  if (!atual) return null;
  const fechar = () => setFila((f) => f.slice(1));
  const naoReceber = () => {
    const e = lerEstado();
    e[atual.id] = { last_shown_at: e[atual.id]?.last_shown_at ?? Date.now(), dismissed: true };
    salvarEstado(e);
    fechar();
  };
  return (
    <div className="notice-backdrop">
      <div className="notice-modal card" role="dialog" aria-modal="true" aria-labelledby="notice-title">
        <h2 id="notice-title">{atual.title}</h2>
        <p className="notice-msg">{atual.message}</p>
        <div className="notice-actions">
          {atual.cta_label && atual.cta_url && (
            <button type="button" className="cta" onClick={() => abrirFora(atual.cta_url)}>
              {atual.cta_label}
            </button>
          )}
          <button type="button" autoFocus onClick={fechar}>Fechar</button>
        </div>
        {atual.dismissible && (
          <button type="button" className="link subtle notice-dismiss" onClick={naoReceber}>
            Não receber mais esta mensagem
          </button>
        )}
      </div>
    </div>
  );
}
