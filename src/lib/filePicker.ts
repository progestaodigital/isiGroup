// Seletor de arquivos nativo para todo <input type="file"> do app.
//
// Por quê: o diálogo de arquivo do WebView2 roda num processo auxiliar do Edge;
// em algumas máquinas (antivírus, política, instalação do WebView2) ele não abre
// e o clique simplesmente não faz nada. Aqui o clique é interceptado e quem abre
// o diálogo é o próprio app (plugin dialog do Tauri). Os arquivos escolhidos são
// lidos (plugin fs; o dialog libera só os caminhos escolhidos), colocados no
// input e um "change" é disparado — os handlers existentes não mudam.
import { open } from "@tauri-apps/plugin-dialog";
import { readFile } from "@tauri-apps/plugin-fs";

const MIME: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif", bmp: "image/bmp",
  mp3: "audio/mpeg", ogg: "audio/ogg", opus: "audio/opus", m4a: "audio/mp4", aac: "audio/aac", wav: "audio/wav",
  amr: "audio/amr", flac: "audio/flac", wma: "audio/x-ms-wma",
  mp4: "video/mp4", mov: "video/quicktime", m4v: "video/x-m4v", avi: "video/x-msvideo", mkv: "video/x-matroska",
  webm: "video/webm", "3gp": "video/3gpp", wmv: "video/x-ms-wmv",
  txt: "text/plain", md: "text/markdown", markdown: "text/markdown", csv: "text/csv", log: "text/plain",
  json: "application/json", pdf: "application/pdf", zip: "application/zip", isiplan: "application/zip",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
};

const ext = (p: string) => (p.split(/[\\/]/).pop()!.split(".").pop() ?? "").toLowerCase();

/** `accept` do input → extensões do filtro do diálogo (vazio = qualquer arquivo). */
export function extensoesDe(accept: string): string[] {
  const out = new Set<string>();
  for (const tok of accept.split(",").map((t) => t.trim().toLowerCase()).filter(Boolean)) {
    if (tok.startsWith(".")) out.add(tok.slice(1));
    else if (tok.endsWith("/*")) {
      const grupo = tok.slice(0, -1);
      for (const [e, m] of Object.entries(MIME)) if (m.startsWith(grupo)) out.add(e);
    } else for (const [e, m] of Object.entries(MIME)) if (m === tok) out.add(e);
  }
  return [...out];
}

async function escolher(input: HTMLInputElement) {
  const exts = extensoesDe(input.accept);
  const sel = await open({
    multiple: input.multiple,
    directory: false,
    filters: exts.length ? [{ name: "Arquivos", extensions: exts }] : undefined,
  });
  const paths = sel == null ? [] : Array.isArray(sel) ? sel : [sel];
  if (!paths.length) return;
  const dt = new DataTransfer();
  for (const p of paths) {
    const bytes = await readFile(p);
    dt.items.add(new File([bytes], p.split(/[\\/]/).pop()!, { type: MIME[ext(p)] ?? "" }));
  }
  input.files = dt.files;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

export function instalarSeletorNativo() {
  if (!("__TAURI_INTERNALS__" in window)) return; // no navegador (vite puro) fica o diálogo do WebView
  document.addEventListener(
    "click",
    (e) => {
      const el = e.target;
      if (!(el instanceof HTMLInputElement) || el.type !== "file" || el.disabled) return;
      e.preventDefault();
      escolher(el).catch((err) => {
        console.error("seletor de arquivos:", err);
        alert(`Não foi possível abrir o arquivo: ${err}`);
      });
    },
    true,
  );
}
