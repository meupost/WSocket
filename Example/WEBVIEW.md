# Botão de URL com WebView

`createWebviewButton(texto, url)` monta um botão `cta_url` que solicita abertura dentro do WhatsApp. Está disponível no export principal da biblioteca. A apresentação depende do cliente receptor; o envio aceito não garante que o aplicativo abra uma WebView.

## Com sendMessage

```ts
import { createWebviewButton } from '../src'

await sock.sendMessage(jid, {
  text: 'Abra nosso catálogo:',
  footer: 'Catálogo',
  interactiveButtons: [
    createWebviewButton('Abrir catálogo', 'https://example.com')
  ]
})
```

## Com interactiveMessage e relayMessage

```ts
import { createWebviewButton, generateWAMessageFromContent } from '../src'

const interactiveMessage = {
  body: { text: 'Abra nosso catálogo:' },
  nativeFlowMessage: {
    messageVersion: 1,
    buttons: [createWebviewButton('Abrir catálogo', 'https://example.com')]
  }
}

const m = generateWAMessageFromContent(jid, { interactiveMessage }, {
  userJid: sock.user!.id
})
await sock.relayMessage(jid, m.message!, { messageId: m.key.id! })
```

Ao importar a biblioteca instalada, substitua `../src` pelo nome do pacote usado no seu sistema.

O helper produz os parâmetros abaixo, preservando o texto e a URL informados:

```json
{
  "name": "cta_url",
  "buttonParamsJson": "{\"display_text\":\"Abrir catálogo\",\"url\":\"https://example.com\",\"merchant_url\":\"https://example.com\",\"webview_presentation\":\"full\",\"webview_interaction\":true}"
}
```

Não é um botão de nome `webview` no protocolo. O nome enviado continua sendo `cta_url`, com `webview_interaction` booleano, não a string `"true"`. Não há conversão automática dos seus botões de URL normais.

Referência do formato: commit `daae3f3a0a9e17fe2b4536249d205ff81cc42a8b` do repositório `meupost/whatsmeow`, função `buildWebviewNativeButton`. Não foi importado o bloqueio de mistura de categorias da API Go; a API existente da Hineken foi preservada.
