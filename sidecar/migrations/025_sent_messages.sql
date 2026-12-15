-- Mensagens enviadas pelo app, para o getMessage do Baileys. Quando o aparelho
-- do destinatario nao consegue descriptografar ("Aguardando mensagem"), ele pede
-- reenvio; o cache interno do Baileys so guarda 5 min em memoria, entao sem isto
-- o pedido de um lead que estava offline (ou apos reiniciar o app) ficava sem
-- resposta para sempre. message = proto.Message codificado. Podado por idade.
CREATE TABLE IF NOT EXISTS sent_messages (
  msg_id      TEXT PRIMARY KEY,   -- id gerado pelo Baileys (unico); o jid do recibo pode vir @lid
  account_id  INTEGER,
  remote_jid  TEXT,
  message     BLOB NOT NULL,
  created_at  INTEGER NOT NULL    -- epoch ms
);
CREATE INDEX IF NOT EXISTS idx_sent_messages_created ON sent_messages(created_at);
