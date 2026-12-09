# Ciclo de vida do tctoken: implementação e evidências

Análise e implementação: **04/11/2026**. Base local anterior à mudança: `a08899cd1e7bd18bd711247d27c060ef7720ec34`.

Esta mudança pertence à biblioteca e atende qualquer aplicação que use Hineken. WorkZap é um consumidor, não uma dependência da solução. Não confundir este ajuste com o ACK de `<status>`, corrigido anteriormente.

## O que o consumidor precisa fazer

Atualizar a dependência para o commit desta mudança e garantir que o armazenamento de autenticação persista a categoria **`contacts-tc-token`**. A chamada a `sendMessage` continua igual. Não é necessário adicionar um listener de token no aplicativo, copiar tokens para a tabela de contatos nem anexá-los manualmente às mensagens.

O store deve preservar os campos `token`, `timestamp` e `senderTimestamp`, aceitar `Buffer.alloc(0)` e tratar `set({ 'contacts-tc-token': { [jid]: null } })` como exclusão. São operações do contrato de `SignalKeyStore`; não exigimos `remove()`. Stores personalizados que descartam campos desconhecidos, ignoram buffers vazios ou não persistem essa categoria precisam ser ajustados. `creds.update` sozinho não substitui a persistência de `authState.keys`.

Não há migração de banco obrigatória, nova categoria de chaves nem necessidade de novo QR. A atualização da dependência não altera um processo já em execução; a aplicação precisa carregar o novo pacote em seu procedimento normal de implantação. Este trabalho não executa build ou restart do WorkZap.

## Duas direções diferentes

| Dado | Significado | Quando muda |
|---|---|---|
| `token` e `timestamp` | Token recebido do contato e a data associada a ele | Notificação `privacy_token` ou sincronização de histórico, respeitando a data mais recente |
| `senderTimestamp` | Data da nossa emissão de token para esse contato | Sucesso do IQ de emissão, ou histórico com uma data de emissão mais recente |

Receber um token **não significa que acabamos de emitir o nosso**. Também não se pode presumir que toda primeira mensagem venha acompanhada de um token: a notificação pode chegar separadamente e o histórico pode trazer esse estado.

Fluxo implementado:

1. Uma notificação identifica o contato por `from` e, quando disponível, `sender_lid`. O `jid` do filho `<token>` pode identificar um dispositivo nosso e não deve substituir essa identidade.
2. A biblioteca normaliza o JID, prefere o LID conhecido e grava o token recebido sem mudar a nossa data de emissão. Histórico e notificações antigos não substituem dados mais recentes.
3. Em um envio individual elegível, a biblioteca anexa o token recebido se ainda estiver válido. Quando não há token válido, pode usar `cstoken` se houver `nctSalt` e um LID real do destinatário.
4. Depois que o envio e sua transação retornam com sucesso, a biblioteca verifica se deve emitir o nosso token. A primeira emissão também funciona quando nunca recebemos um token do contato.
5. O sucesso do IQ atualiza `senderTimestamp` mesmo se a resposta não contiver bytes. A resposta da emissão automática não é interpretada como um novo token recebido do contato.
6. Se a emissão falhar, ela não é marcada como concluída. Outro envio elegível pode tentar novamente. A falha não transforma uma mensagem já enviada em erro para o aplicativo nem provoca reenvio automático da mensagem.

Grupos, status, newsletters, mensagens de protocolo, sincronização `category=peer`, envios para si mesmo, PSA/bots reconhecidos e reenvios (`isretry` ou `participant`) não entram nesse fluxo automático. A API pública `getPrivacyTokens` mantém seu contrato de consulta IQ; o controle automático acontece no fluxo de envio da biblioteca.

## Evidências e decisões

As referências abaixo são **código de implementações independentes, fixado por commit**, não uma especificação pública do WhatsApp. Não afirmamos que todos os projetos implementam exatamente as mesmas regras. As diferenças relevantes estão registradas aqui para permitir revisão futura.

### Fontes examinadas

| Fonte | Commit examinado | Arquivos e símbolos relevantes |
|---|---|---|
| Baileys oficial | `81345beb67ca3fb0eb79a2c20cd4ac24da517929` | [tc-token-utils.ts](https://github.com/WhiskeySockets/Baileys/blob/81345beb67ca3fb0eb79a2c20cd4ac24da517929/src/Utils/tc-token-utils.ts): `isTcTokenExpired`, `shouldSendNewTcToken`, resolução de LID e merge; [messages-send.ts](https://github.com/WhiskeySockets/Baileys/blob/81345beb67ca3fb0eb79a2c20cd4ac24da517929/src/Socket/messages-send.ts): emissão após envio, deduplicação e preservação de `senderTimestamp`; [messages-recv.ts](https://github.com/WhiskeySockets/Baileys/blob/81345beb67ca3fb0eb79a2c20cd4ac24da517929/src/Socket/messages-recv.ts): recebimento de `privacy_token` |
| whatsmeow | `54038813c47f3f351eb6fcaafab0e1b99d676850` | [tctoken.go](https://github.com/tulir/whatsmeow/blob/54038813c47f3f351eb6fcaafab0e1b99d676850/tctoken.go): recebimento/emissão e janelas de tempo; [cstoken.go](https://github.com/tulir/whatsmeow/blob/54038813c47f3f351eb6fcaafab0e1b99d676850/cstoken.go): `generateCsToken`; [store.go](https://github.com/tulir/whatsmeow/blob/54038813c47f3f351eb6fcaafab0e1b99d676850/store/sqlstore/store.go): monotonicidade e busca por aliases |
| whatsapp-rust | `ac02b8c3d2108000e82e80dd9bb39c5596d4af6c` | [tctoken_lifecycle.rs](https://github.com/oxidezap/whatsapp-rust/blob/ac02b8c3d2108000e82e80dd9bb39c5596d4af6c/src/send/tctoken_lifecycle.rs): `record_tc_token_sender_timestamp`, emissão e merge atômico; [privacy_business.rs](https://github.com/oxidezap/whatsapp-rust/blob/ac02b8c3d2108000e82e80dd9bb39c5596d4af6c/src/handlers/notification/privacy_business.rs): recebimento; [tctoken.rs](https://github.com/oxidezap/whatsapp-rust/blob/ac02b8c3d2108000e82e80dd9bb39c5596d4af6c/wacore/src/iq/tctoken.rs): validade por buckets |
| Zapo | `bceb268c846763a2cd0b494da830a54aacdc3818` | [WaTrustedContactTokenCoordinator.ts](https://github.com/vinikjkkj/zapo/blob/bceb268c846763a2cd0b494da830a54aacdc3818/src/client/coordinators/WaTrustedContactTokenCoordinator.ts): coordenação e emissões em andamento; [tc-token.ts](https://github.com/vinikjkkj/zapo/blob/bceb268c846763a2cd0b494da830a54aacdc3818/src/client/tokens/tc-token.ts): validade; [cs-token.ts](https://github.com/vinikjkkj/zapo/blob/bceb268c846763a2cd0b494da830a54aacdc3818/src/client/tokens/cs-token.ts) e [WaClientFactory.ts](https://github.com/vinikjkkj/zapo/blob/bceb268c846763a2cd0b494da830a54aacdc3818/src/client/WaClientFactory.ts): cálculo e escolha do argumento do HMAC |

### Por que estas escolhas

| Decisão na Hineken | Evidência e motivo |
|---|---|
| Separar recebimento de emissão | Baileys, whatsmeow, Rust e Zapo mantêm estado distinto. Antes, nosso handler de recebimento preenchia `senderTimestamp` com a hora atual, e o envio verificava a data do token recebido para decidir emissão. Isso misturava duas direções. |
| Registrar sucesso mesmo sem bytes | Baileys e Rust registram a emissão com um placeholder vazio quando necessário. Rust explica explicitamente que o IQ pode não devolver bytes. Esperar bytes faz a primeira emissão não ser registrada e permite repetições. O caminho examinado de whatsmeow tem uma limitação de persistência quando ainda não existe token recebido; não a reproduzimos. |
| Não importar o eco do IQ na emissão automática | O fluxo normal de Rust separa essa confirmação do token recebido. Baileys também tenta importar tokens do resultado. Optamos por atualizar apenas a data da emissão automática, preservando o token recebido por notificação/histórico. APIs explícitas e reemissão por mudança de identidade são fluxos distintos em Rust. |
| Merge com datas independentes e proteção contra concorrência | Rust usa operações atômicas de merge/touch; whatsmeow rejeita atualizações de token mais antigas no SQL. A Hineken usa uma fila curta por objeto de auth store para serializar leitura/merge/gravação, sem manter o lock durante o IQ de rede. |
| Uma emissão simultânea por contato e store | Baileys e Zapo mantêm controle de emissões em andamento. Usamos uma `WeakMap` por auth store e chave canônica do contato, evitando que contas diferentes compartilhem a supressão. |
| LID preferido e migração oportunista do PN | Baileys e Rust resolvem a identidade canônica; whatsmeow consulta aliases PN/LID. Mantemos a categoria existente e, ao acessar pelo PN com mapeamento conhecido, mesclamos seu registro com o LID e removemos o alias PN. As duas datas são comparadas separadamente. |
| `cstoken` com o LID do destinatário | `generateCsToken` de whatsmeow calcula HMAC-SHA256 com o salt local e o LID do destinatário sem dispositivo. Rust segue essa direção. O caminho examinado de Zapo passa o LID da própria conta; não copiamos essa escolha. Sem LID conhecido, não calculamos o HMAC com o telefone como substituto. |
| Preservar data de emissão ao expirar token recebido | Baileys faz essa preservação. Excluir tudo perde a memória de emissão e pode gerar nova solicitação desnecessária. Limpeza usa `set(...null)` ou um registro com buffer vazio e `senderTimestamp`, sem exigir `remove()`. |
| Excluir reenvio por `participant` | Baileys trata `Boolean(participant?.jid)` como reenvio. Um teste do nosso socket reproduziu o envio indevido de `cstoken` quando somente `isretry` era verificado. Passamos a excluir ambos. |

### Validade: não é um cronômetro de 28 dias por contato

Mantivemos os parâmetros já usados pela Hineken: duração `604800` segundos (7 dias) e 4 buckets. A regra é:

```text
bucketAtual = floor(agoraEmSegundos / 604800)
limite = (bucketAtual - (4 - 1)) * 604800
expirado = timestamp < limite
emitirNovamente = senderTimestamp ausente/inválido
                 OU floor(senderTimestamp / 604800) < bucketAtual
```

O limite é inclusivo: um timestamp igual a `limite` ainda é aceito. A duração efetiva depende da posição da emissão no bucket, aproximadamente 21 a 28 dias. A próxima emissão é considerada na mudança de bucket, e não necessariamente 7 dias depois do último envio.

Baileys, whatsmeow e Rust sustentam a fórmula com `numBuckets - 1`. O Zapo examinado subtrai `numBuckets`, mantendo um bucket adicional; não adotamos essa divergência. Timestamps recebidos precisam ser inteiros positivos e finitos: valores ausentes, negativos, zero, `Infinity` e strings parcialmente numéricas não se tornam tokens válidos.

Expirar o token recebido não permite recriar os bytes do contato. Retiramos esses bytes do envio, preservamos `senderTimestamp` e seguimos o fluxo normal. Uma nova notificação ou histórico válido pode fornecer outro token. Emitir o nosso token é uma ação na direção oposta e não garante a renovação imediata do token recebido.

### Compatibilidade e limites deliberados

- A Hineken conserva `contacts-tc-token`; Baileys oficial usa outra categoria. Não renomeamos o store nem exigimos migração dos consumidores.
- Não introduzimos o sistema de propriedades remotas/AB de outras bibliotecas. Baileys condiciona o anexo a `privacyTokenOn1to1`; Rust tem configurações dinâmicas para validade, emissão e fallback NCT. Mantivemos a política existente da Hineken de preferir TC válido e usar CS quando há salt e LID. Não afirmamos equivalência completa com todas essas flags. Em Rust, o primeiro argumento de `choose_privacy_token` é ignorado por compatibilidade: passar `false` ali não comprova que TC foi desligado.
- O IQ mantém o endereço normalizado usado no envio; não adicionamos seleção de PN/LID por uma nova propriedade remota.
- A migração de registro antigo sob PN ocorre quando há um acesso pelo PN com seu LID conhecido. Um acesso somente pelo LID não descobre um PN antigo sem esse mapeamento/caminho de migração. Não varremos todo o banco nem adivinhamos correspondências.
- A serialização cobre os helpers desta biblioteca usando o mesmo objeto de store, no mesmo processo. Dois processos ou escritores externos compartilhando credenciais precisam da coordenação do aplicativo/store. Esta mudança não corrige ownership de workers.
- Datas de emissão gravadas incorretamente por versões antigas não podem ser reconstruídas. Preservamos os valores existentes; não apagamos todo o estado da conta. O fluxo novo deixa de produzir esse erro e volta a considerar emissão quando a janela avançar.
- A limpeza é oportunista, ao consultar o token; não foi acrescentado um job de varredura de todos os contatos.
- Não acrescentamos reemissão por mudança de identidade, política genérica para erro 463 nem loop de reenvio de mensagens.
- `processHistoryMessage` conserva seu retorno síncrono. O caminho assíncrono `downloadAndProcessHistorySyncNotification` espera a gravação dos tokens antes de concluir. Falhas de persistência são reportadas; o parser síncrono não passa a retornar uma Promise.
- Os logs novos não imprimem bytes de token ou salt.

## Evidência executável

Os testes não usam credenciais reais, não abrem conexão com WhatsApp e não enviam mensagens. O transporte, o IQ e o store são simulados; a lógica de `relayMessage`, o handler de `CB:notification` e os helpers são reais.

| Arquivo | O que verifica |
|---|---|
| [test.tc-token-lifecycle.js](src/Tests/test.tc-token-lifecycle.js) | Identidade do remetente; histórico antigo; timestamps inválidos; expiração; migração PN→LID; primeira emissão e IQ vazio; falha e nova tentativa; concorrência entre recebimento e emissão; deduplicação PN/LID; isolamento de contas; HMAC e limites dos buckets |
| [test.tc-token-socket.js](src/Tests/test.tc-token-socket.js) | Conteúdo efetivamente passado a `sendNode`; TC válido; CS com LID do destinatário; ausência de CS para PN não resolvido; falha no envio; emissão após a transação; envios concorrentes; exclusões de retry/participant/peer/protocol; armazenamento, evento e ACK da notificação real |
| [test.tc-token-history.js](src/Tests/test.tc-token-history.js) | Download e processamento de histórico aguardam persistência, inclusive de registro que só tem `senderTimestamp` |

Antes da implementação, a suíte inicial do ciclo de vida teve **16 falhas e 1 sucesso**. Parte das falhas expunha o comportamento anterior e parte correspondia aos novos helpers ainda inexistentes. Separadamente, o teste do reenvio por `participant` falhou com o `cstoken` indevido presente no write e passou após a exclusão. Esses registros não são evidência de produção.

Comandos de verificação a partir da raiz:

```sh
node node_modules/jest/bin/jest.js --runInBand --runTestsByPath src/Tests/test.tc-token-lifecycle.js src/Tests/test.tc-token-socket.js src/Tests/test.tc-token-history.js src/Tests/test.status-ack.js src/Tests/test.button-compatibility.js src/Tests/test.webview-buttons.ts
node node_modules/typescript/bin/tsc --pretty false
npm run example:check
npm run example:test
git diff --check
```

A evidência local cobre os contratos acima. Aceitação dos tokens pelo servidor, entrega a destinatários reais e comportamento prolongado após atualização exigem observação no ambiente consumidor; não são afirmados por estes testes.

Resultado local em 04/11/2026: **6 suítes, 61 testes aprovados**, incluindo 30 testes novos de tctoken e 31 testes de regressão de status/botões/WebView. Compilação TypeScript, `example:check` e `git diff --check` concluídos sem erros. `example:test`: **10/10**, cobrindo os 66 comandos registrados, com socket simulado.
