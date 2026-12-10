// Pacote de diagnostico que o cliente exporta e manda ao suporte (aba Suporte).
// Sai da maquina pelas maos do cliente e fica guardado no suporte: mascara o que
// e dado de terceiro ou credencial antes de zipar.
import { existsSync, readFileSync } from 'node:fs';
import { zipSync } from 'fflate';

// URL inteira pode ser credencial (webhook do Make/n8n) ou convite de grupo:
// fica so o host, que basta para diagnostico de rede.
// Sequencias de 10+ digitos (telefone, @lid, jid de grupo) mantem os 4 ultimos.
export function maskLog(text) {
  return String(text)
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)(?:[^\s"'@/]*@)?([^\s"'/:?#]+)(?:[^\s"']*[^\s"':,;.)])?/gi, '$1$2/…')
    .replace(/\d{6,}(\d{4})/g, '…$1');
}

export function buildDiagnostics({ logPath, info }) {
  const files = {};
  for (const p of [logPath + '.1', logPath]) {
    if (existsSync(p)) files[p.endsWith('.1') ? 'sidecar.log.1' : 'sidecar.log'] = maskLog(readFileSync(p, 'utf8'));
  }
  files['info.json'] = maskLog(JSON.stringify(info, null, 2));
  const enc = new TextEncoder();
  return Buffer.from(zipSync(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, enc.encode(v)])), { level: 6 }));
}
