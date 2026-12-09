# ExempleMigrate

Exemplo **standalone** extraído do [ApiUsavel](../ApiUsavel) com o essencial para:

1. **Conectar** uma instância WhatsApp via Hineken (fork Baileys) + SQLite
2. **Migrar** sessão capturada no WhatsApp Web pela extensão Conector
3. Tratar os **novos status de pareamento** (passkey, código, WEB_COMPANION_ONLY)

> Parte do monorepo [conector](../). Requer a pasta `Hineken/` no mesmo nível (`file:../Hineken`).

---

## Índice

- [Arquitetura](#arquitetura)
- [Fluxo completo (extensão → API)](#fluxo-completo-extensão--api)
- [Instalação](#instalação)
- [Configuração (.env)](#configuração-env)
- [Endpoints](#endpoints)
- [Status e eventos de conexão](#status-e-eventos-de-conexão)
- [Passkey e QR code](#passkey-e-qr-code)
- [Migração wa-web](#migração-wa-web)
- [Estrutura do projeto](#estrutura-do-projeto)
- [Diferença para ApiUsavel completo](#diferença-para-apiusavel-completo)

---

## Arquitetura

```mermaid
sequenceDiagram
  participant WA as WhatsApp Web (aba)
  participant EXT as Extensão Conector
  participant API as ExempleMigrate
  participant MIG as wa-store-migrate
  participant DB as SQLite db/key/
  participant HK as Hineken socket

  Note over WA,EXT: Caminho A — Migração (recomendado para contas passkey)
  WA->>EXT: inject-dump.js lê IDB + model-storage
  EXT->>API: POST /instances/migrate { key, dump }
  API->>MIG: migrate(wa-web → baileys)
  MIG->>API: creds + keys (tctoken)
  API->>DB: importSQLiteAuthState + repair contacts-tc-token
  API->>HK: makeWASocket + useSQLiteAuthState
  HK-->>API: connection.update open
  API-->>EXT: { status: ONLINE, jid, lid }

  Note over API,HK: Caminho B — QR code (contas sem restrição)
  API->>HK: POST /instances/connect
  HK-->>API: qrCodeUpdate
  API-->>Cliente: status QRCODE + SSE events
```

| Componente | Papel |
|------------|-------|
| **Extensão** | Executa `wa-web-dump.js` na aba logada do WhatsApp Web e envia JSON |
| **wa-store-migrate** | Converte dump canônico wa-web → snapshot Baileys/Hineken |
| **SQLite** | Persiste `creds` + chaves Signal em `db/{key}/db.sqlite` |
| **Hineken** | Socket WhatsApp; lê auth do SQLite; emite `connection.update`, passkey, etc. |

---

## Fluxo completo (extensão → API)

### 1. Usuário abre link de pareamento

A extensão (`extension/content-pair.js`) salva o token e a URL base do servidor quando o usuário visita:

```
https://seu-servidor/conectar/{token}
```

### 2. WhatsApp Web logado

Com a aba `web.whatsapp.com` aberta e **sessão ativa**, o usuário clica no ícone da extensão e inicia a captura.

O script `inject-dump.js` (cópia de `public/wa-web-dump.js`) lê:

| Fonte | Dados |
|-------|-------|
| IndexedDB `wawc` | Chaves Signal, noise key, registration |
| IndexedDB `model-storage` | Contatos, sync keys, **orphan TC tokens**, device lists |
| Módulos internos WA | Noise key descriptografada, ADV identity |

O resultado é um JSON `waWebDump` com campos como `device`, `sessions`, `privacyTokens`, `contacts`, etc.

### 3. Extensão envia para a API

```http
POST http://localhost:3000/instances/migrate
Content-Type: application/json

{
  "key": "demo",
  "dump": { /* waWebDump completo */ }
}
```

### 4. API processa

```
closeSessionForMigrate()
  → dumpToAuthState()      // wa-store-migrate
  → toHinekenKeys()        // tctoken → contacts-tc-token
  → importSQLiteAuthState()
  → repairTcTokenKeys()
  → startSock()
  → waitForConnectionOpen()
```

### 5. Limpeza local (extensão)

Após migração bem-sucedida, a extensão apaga dados locais do WA Web **sem logout** — a sessão passa a viver só no SQLite da API.

---

## Instalação

```bash
# Na raiz do monorepo conector
cd ExempleMigrate

cp .env.example .env
# Edite INSTANCE_KEY se quiser

npm install
npm run build
npm start
```

**Requisitos**

- Node.js ≥ 18
- Pasta `../Hineken` compilada (`cd ../Hineken && npm install && npm run build:tsc`)
- Windows: o `postinstall` tenta rebuild do `sqlite3` nativo

**Desenvolvimento**

```bash
npm run dev
```

---

## Configuração (.env)

| Variável | Padrão | Descrição |
|----------|--------|-----------|
| `PORT` | `3000` | Porta HTTP |
| `INSTANCE_KEY` | `demo` | Chave usada no bootstrap e nas requisições |
| `AUTH_DIR` | `./db` | Pasta raiz do SQLite (`db/{key}/db.sqlite`) |
| `API_TOKEN` | _(obrigatório)_ | Exigido em todas as requisições como `Authorization: Bearer <token>`; sem ele a API responde 503 |
| `WA_VERSION` | `2,3000,1035370989` | Versão WA Web fixa |

Ao subir, se já existir `db/{INSTANCE_KEY}/db.sqlite`, o servidor **reconecta automaticamente**.

---

## Endpoints

### `POST /instances/connect`

Inicia conexão via **QR code** (pareamento clássico).

```bash
curl -X POST http://localhost:3000/instances/connect \
  -H "Content-Type: application/json" \
  -d '{"key":"demo"}'
```

### `POST /instances/migrate`

Importa dump da extensão.

```bash
curl -X POST http://localhost:3000/instances/migrate \
  -H "Content-Type: application/json" \
  -d '{"key":"demo","dump":{...}}'
```

### `POST /instances/status`

```bash
curl -X POST http://localhost:3000/instances/status \
  -H "Content-Type: application/json" \
  -d '{"key":"demo"}'
```

### `GET /instances/events?key=demo`

Stream **SSE** com todos os `connectionUpdate` e `qrCodeUpdate` — útil para debugar passkey/QR.

```bash
curl -N http://localhost:3000/instances/events?key=demo
```

### `POST /instances/logout`

Remove socket e apaga pasta `db/{key}/`.

### `GET /instances/health`

Health check simples.

---

## Status e eventos de conexão

Cada mudança relevante emite um payload tipado (`ConnectionUpdateEventPayload`):

```typescript
{
  type: 'connectionUpdate',
  key: 'demo',
  status: 'QRCODE',           // ver tabela abaixo
  connection: 'connecting',
  jid: '',
  lid: '',
  qr: '2@...',                // quando status = QRCODE
  pairingHint: '...',         // mensagem amigável
  pairingCode: 'ABCD-EFGH',   // quando status = CODE_REQUIRED
  reachoutTimeLock: {         // restrição de companion
    isActive: true,
    enforcementType: 'WEB_COMPANION_ONLY'
  },
  connection_code: 401,       // em disconnect
  connection_reason: 'loggedOut',
  disconnect_action: 'delete' // reconnect | delete | ignore
}
```

### Tabela de status

| Status | Quando ocorre | O que fazer |
|--------|---------------|-------------|
| `DISCONNECTED` | Sem sessão / logout / QR expirou | `connect` ou `migrate` |
| `CONNECTING` | Socket subindo | Aguardar |
| `QRCODE` | QR disponível | Escanear no celular |
| `ONLINE` | `connection: open` | Pronto |
| `RECONNECTING` | Queda temporária de rede | Automático |
| `IMPORTING` | Durante `migrate` | Aguardar |
| `PASSKEY_REQUIRED` | Conta exige passkey no celular | **Usar extensão / migrate** — QR não funciona |
| `CODE_REQUIRED` | Pareamento por código numérico | Digitar `pairingCode` no celular |
| `PAIRING` | Usuário confirmando passkey | Aguardar confirmação |
| `WEB_COMPANION_ONLY` | Conta só aceita companion Web | **Obrigatório migrar via extensão** |

---

## Passkey e QR code

Contas novas do WhatsApp podem exigir **passkey** (biometria/PIN no celular) em vez do QR tradicional.

### O que acontece ao escanear QR

```mermaid
stateDiagram-v2
  [*] --> QRCODE: connection.update + qr
  QRCODE --> PASSKEY_REQUIRED: pair.passkey.request
  QRCODE --> CODE_REQUIRED: creds.update.pairingCode
  QRCODE --> WEB_COMPANION_ONLY: reachoutTimeLock
  PASSKEY_REQUIRED --> PAIRING: pair.passkey.confirmation
  PASSKEY_REQUIRED --> PASSKEY_REQUIRED: pair.passkey.error
  PAIRING --> ONLINE: connection open
  CODE_REQUIRED --> ONLINE: código aceito
  WEB_COMPANION_ONLY --> [*]: migrate via extensão
  QRCODE --> ONLINE: conta legada sem restrição
```

### Eventos Hineken tratados

| Evento socket | Status | Campo extra |
|---------------|--------|-------------|
| `connection.update` + `qr` | `QRCODE` | `qr` |
| `connection.update` + `reachoutTimeLock.enforcementType = WEB_COMPANION_ONLY` | `WEB_COMPANION_ONLY` | `pairingHint` |
| `pair.passkey.request` | `PASSKEY_REQUIRED` | `pairingHint` |
| `pair.passkey.confirmation` | `PAIRING` | `pairingHint` |
| `pair.passkey.error` | `PASSKEY_REQUIRED` | `error` |
| `creds.update` + `pairingCode` | `CODE_REQUIRED` | `pairingCode` |

### Mensagens (`pairingHint`)

```typescript
PASSKEY_REQUIRED   → 'Conta exige passkey — conecte via WhatsApp Web com a extensão Conector'
CODE_REQUIRED      → 'Use o código de pareamento exibido no celular...'
WEB_COMPANION_ONLY → 'Esta conta só permite vincular via WhatsApp Web — use a extensão...'
PAIRING            → 'Confirme o pareamento no celular'
```

### `waitForConnectionOpen` em migrações

Durante `POST /migrate`, se o status virar `PASSKEY_REQUIRED` ou `WEB_COMPANION_ONLY`, a API **falha imediatamente** com a mensagem do `pairingHint` — evita timeout de 90s sem explicação.

> **Recomendação:** para contas com passkey ou `WEB_COMPANION_ONLY`, não use QR. Migre a sessão já logada no WhatsApp Web com a extensão.

---

## Migração wa-web

### Validação do dump

O dump precisa de `device.noiseKey`. Sem isso:

```
Dump inválido — conecte no WhatsApp Web antes de capturar
```

### Conversão de chaves

`wa-store-migrate` produz chaves no formato Baileys. Duas adaptações para Hineken:

1. **`toHinekenKeys()`** — renomeia `tctoken` → `contacts-tc-token` antes de gravar
2. **`repairTcTokenKeys()`** — corrige linhas legadas `tctoken-*` no SQLite

### TC tokens vs identity-key

| Chave SQLite | Função |
|--------------|--------|
| `identity-key-*` | Criptografia Signal (milhares de entradas — normal) |
| `contacts-tc-token-*` | Privacy tokens para envio 1:1 (poucas entradas — normal) |

Não confunda as duas. Poucos TC tokens não significa migração falha.

### Resumo do dump (`privacyTokens`)

No console da aba WA Web, o dump loga:

```
privacyTokens: N
```

Se `N = 0`, o WhatsApp Web não tinha tokens orphan naquele momento — não é bug do import.

---

## Estrutura do projeto

```
ExempleMigrate/
├── README.md
├── .env.example
├── package.json
├── tsconfig.json
└── src/
    ├── server.ts                 # Bootstrap Express + auto-reconnect
    ├── config.ts                 # Lê .env
    ├── types/index.ts            # Tipos públicos
    ├── store/instance-store.ts   # Estado em memória (substitui MySQL)
    ├── events/emitter.ts         # Bus de eventos (substitui RabbitMQ)
    ├── routes/instances.ts       # Rotas HTTP
    └── services/
        ├── whatsapp.ts           # Socket Hineken + handlers
        ├── connection-update.ts  # mapDisconnectReason, buildPayload
        └── wa-import/
            ├── index.ts          # dump → SQLite
            └── migrate.ts        # Orquestração migrate
```

---

## Diferença para ApiUsavel completo

| ApiUsavel | ExempleMigrate |
|-----------|----------------|
| MySQL + Sequelize | Store em memória |
| RabbitMQ webhooks | `EventEmitter` + SSE |
| Mensagens, grupos, mídia | Apenas conexão + migrate |
| Container manager / axios | Removido |
| Múltiplas instâncias em DB | Uma instância por processo (configurável via `key`) |

O código de **conexão**, **migração** e **eventos passkey** é o mesmo núcleo usado em produção, só sem a infraestrutura ao redor.

---

## Publicar no GitHub

1. Suba o monorepo `conector` (ou copie `ExempleMigrate/` + `Hineken/`).
2. Documente que `Hineken` é dependência local (`file:../Hineken`).
3. Alternativa: publique Hineken no npm/git e troque em `package.json`:

```json
"Hineken": "github:renatoiub/Hineken"
```

4. Nunca commite `.env` — use `.env.example`.

---

## Licença

MIT — mesmo espírito do projeto conector.
