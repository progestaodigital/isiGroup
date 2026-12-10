## Correções

### WhatsApp caindo
- **Todos os chips caíam juntos e só voltavam ao reabrir o programa.** Quando o computador não deixava o isiGroup gravar o arquivo da conexão (por exemplo, com o antivírus analisando o arquivo naquele momento), o motor do app se encerrava. Agora ele registra o problema, tenta gravar de novo e segue funcionando.
- **O WhatsApp pedia QR Code de novo sem motivo.** Algumas quedas comuns do servidor do WhatsApp eram tratadas como "sessão estragada" e a conexão era apagada. Agora o app reconecta normalmente e só pede um QR novo quando a sessão realmente não funciona mais.
- **"Esta sessão foi aberta em outro lugar" sem ter outra janela aberta.** Clicar em "Conectar" no exato momento em que o app já estava reconectando sozinho abria uma segunda conexão do mesmo número, e o WhatsApp derrubava uma delas. Isso não acontece mais.

## Novidade

### Exportar diagnóstico (aba Suporte)
Se algo der errado, clique em **Suporte → Exportar diagnóstico**. O app gera um arquivo `.zip` na pasta **Downloads\isigroup** com o registro técnico do que aconteceu (quedas, erros e versões). Envie esse arquivo ao nosso suporte para analisarmos o seu caso.

Por segurança, os números de telefone saem mascarados (aparecem só os 4 últimos dígitos) e os links (webhooks, convites de grupo) aparecem só com o endereço do site. Suas mensagens e a sua conexão do WhatsApp **não** vão no arquivo.
