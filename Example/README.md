# Exemplo completo da Hineken

O arquivo [example.ts](./example.ts) reúne conexão, sessão SQLite, comandos e payloads. Cada comando tem um handler com seu objeto de envio. A biblioteca é importada de `../src`, portanto o exemplo usa os fontes locais.

## Executar

Com as dependências da Hineken já instaladas, rode na raiz do repositório:

```sh
npm run example:setup
npm run example
```

O setup instala somente o gerador de QR na pasta `Example/node_modules`, sem alterar as dependências nem o `yarn.lock` da biblioteca. Alternativa com Yarn: `yarn --cwd Example install --frozen-lockfile`.

O QR aparece no terminal e também em `baileys_auth_info_example/qrcode.png`. Ele é gerado localmente. No celular, abra **Aparelhos conectados > Conectar um aparelho**.

Para usar código de pareamento:

```sh
npm run example -- --use-pairing-code --phone 5511999999999
```

Substitua pelo número da conta que será conectada. A sessão é salva em `baileys_auth_info_example`, pasta ignorada pelo Git. Ctrl+C fecha a conexão sem logout. A conexão é refeita automaticamente após quedas transitórias; logout ou conexão substituída encerram o exemplo e preservam a pasta.

Após conectar, **envie os comandos a partir de outra conta do WhatsApp** para a conta conectada. O exemplo responde no chat que recebeu o comando. Mensagens enviadas pela própria conta são ignoradas para evitar ciclos de resposta. Ele não envia nada ao iniciar e não reproduz comandos recebidos apenas no histórico.

```text
!help
!tresformatos
!buttonsvideo
!buttonwebview
!pixboleto
!todostipos
```

Há um comando por vez por chat. Comandos recebidos enquanto um teste daquele chat está em andamento são ignorados e registrados no terminal. Aguarde o lote terminar antes de iniciar outro.

## Opções

| Opção                 | Função                                                                         |
| --------------------- | ------------------------------------------------------------------------------ |
| `--help`              | Ajuda do terminal, sem conectar                                                |
| `--list-commands`     | Lista completa dos comandos, sem conectar                                      |
| `--auth-dir CAMINHO`  | Outra pasta de sessão SQLite e mensagens para retry                            |
| `--use-pairing-code`  | Pareamento por código                                                          |
| `--phone NUMERO`      | Número da conta para pareamento, com DDI                                       |
| `--test-phone NUMERO` | Número usado no botão de ligação e vCard; padrão demonstrativo `5511999999999` |
| `--pdf CAMINHO`       | PDF usado por `!pdf`, `!pixboleto` e `!boleto`                                 |
| `--allow-jid JID`     | Responde somente ao chat indicado; pode ser PN ou LID conforme chega no evento |
| `--full-history`      | Solicita sincronização completa do histórico                                   |

Não execute duas conexões usando a mesma sessão ao mesmo tempo. Use uma pasta distinta ou encerre o processo anterior antes de reutilizar a sessão.

## Comandos e payloads

Localize o nome do comando no `example.ts` para copiar o handler e seu payload.

| Categoria                | Comandos                                                                             |
| ------------------------ | ------------------------------------------------------------------------------------ |
| Texto                    | `!text`, `!format`, `!mention`                                                       |
| Mídia                    | `!image`, `!video`, `!audio`, `!voice`, `!document`, `!pdf`, `!sticker`, `!viewonce` |
| Básicos                  | `!location`, `!contact`, `!react`, `!poll`, `!polladvanced`, `!event`                |
| Botões antigos           | `!buttonstext`, `!buttonsimage`, `!buttonsvideo`, `!buttonsdocument`, `!list`        |
| Respostas interativas    | `!buttons`, `!buttonsfooter`, `!buttonsheader`, `!interactive`                       |
| CTA                      | `!buttoncopy`, `!buttonurl`, `!buttonphone`, `!buttonscta`                           |
| CTA com mídia            | `!buttoncopyimage`, `!interactiveimage`, `!interactivevideo`, `!interactivedocument` |
| WebView                  | `!buttonwebview`, `!webview`, `!webviewrelay`                                        |
| Carrossel                | `!carousel`, `!carrossel`                                                            |
| Cobranças demonstrativas | `!buttonpix`, `!reviewpay`, `!pixboleto`, `!boleto`, `!buttonboleto`                 |
| Compatibilidade          | `!buttonsmixed`, `!template`, `!allbuttons`                                          |
| Ações                    | `!edit`, `!delete`, `!forward`, `!ephemeral`, `!ephemeraloff`, `!pin`, `!keep`       |
| Grupo/status             | `!groupinvite`, `!status`, `!newsletter`                                             |
| Sistema                  | `!jid`, `!lid`, `!sharenumber`, `!requestnumber`, `!resyncapp`                       |
| Lotes e ajuda            | `!tresformatos`, `!todostipos`, `!help`, `!comandos`                                 |

`!tresformatos` envia três mensagens: 3 CTAs, 3 respostas antigas e 3 respostas interativas. `!todostipos` envia **24 exemplos**, com numeração e intervalo de dois segundos. Esse lote não altera configurações do chat, não publica status e não executa os testes de compatibilidade; esses comandos são individuais.

`!ephemeral` altera a duração de mensagens no chat; `!ephemeraloff` desativa. `!pin` e `!keep` atuam sobre uma mensagem criada pelo próprio teste. `!status` usa uma lista explícita com o solicitante e a conta conectada. `!groupinvite` exige as permissões do grupo. `!newsletter` exige acesso e permissão no canal; entrega de comandos de canal depende dos eventos disponibilizados pela conta.

## Três formas de enviar

- `send(jid, payload)` chama `sock.sendMessage`, gera um ID e guarda a mensagem enviada para retry. Os payloads de texto, mídia e `interactiveButtons` são exemplos da API de alto nível.
- `relay(jid, interactiveMessage)` chama `generateWAMessageFromContent` e `sock.relayMessage`, preservando o mesmo ID. Os objetos `nativeFlowMessage` ficam visíveis nos handlers.
- `prepareWAMessageMedia` aparece nos exemplos com imagem ou PDF no cabeçalho. O PDF tem `documentMessage` e `hasMediaAttachment: true`, sem `title` duplicado.

`native(name, params)` serializa `buttonParamsJson` e cria um NativeFlowButton tipado. `quick`, `copy`, `url`, `call` e `legacy` no início do arquivo mostram os parâmetros comuns. `!webviewrelay` contém todos os parâmetros da WebView; `!buttonwebview` usa o helper público `createWebviewButton`.

## PIX, boleto e PDF

`paymentParams` contém o objeto completo com `currency`, `payment_settings`, `order`, `total_amount` e `reference_id`. O botão usa `payment_info` em `!buttonpix` e `review_and_pay` nos demais exemplos de cobrança.

- `!pixboleto`: inclui PIX, boleto e PDF.
- `!boleto`: remove apenas o item PIX de `payment_settings`, mantendo boleto e PDF.
- O PDF de demonstração está em [assets/Boleto_demo.pdf](./assets/Boleto_demo.pdf). Pode ser substituído por `--pdf`.
- A chave PIX é demonstrativa e o arquivo não representa boleto bancário emitido. O exemplo não executa pagamentos.

## Respostas, retries e compatibilidade

`readButtonResponse` mostra como ler respostas de `buttonsResponseMessage`, `listResponseMessage`, `templateButtonReplyMessage` e `interactiveResponseMessage`. A seleção aparece no terminal. Copiar, abrir link e ligar podem executar ações no cliente sem enviar uma resposta ao bot.

`createExampleMessageStore` mantém até 1.000 mensagens no disco e retorna cópias no `getMessage`, evitando que retries alterem o original. É um store didático, não um armazenamento de produção. Os logs mostram recibos e os votos do evento de enquete recebido, não um total histórico acumulado.

Resultados observados no laboratório:

- Botões antigos, respostas interativas e CTAs separados renderizaram nos clientes testados.
- Misturar resposta rápida com CTA apareceu somente no celular. Use `!buttonsmixed` para reproduzir.
- O template antigo `templateButtons` falhou nas duas versões testadas. `!template` e seu alias `!allbuttons` permanecem disponíveis para comparação.
- A abertura efetiva de WebView depende do cliente e ainda exige confirmação após tocar no botão.
- Áudio/nota de voz, eventos, ações de chat e permissões de grupo/canal têm exemplos disponíveis, mas não foram todos validados visualmente nesta sessão. Para produção, prepare notas de voz em um formato aceito pelo cliente (normalmente OGG/Opus); o exemplo `!voice` usa o MP3 local.

## Verificação local sem WhatsApp

```sh
npm run example:check
npm run example:test
npm run example -- --help
npm run example -- --list-commands
```

Os testes usam um socket simulado, verificam os payloads, a seleção de formatos, as respostas e a persistência de retries. Não conectam uma conta, não fazem upload real e não enviam mensagens. A verificação visual nos aplicativos é uma etapa separada.
