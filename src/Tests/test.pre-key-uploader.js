// TCTOKEN-PERSIST-1 (WorkZap), cuidado 3 do dono — pre-keys. Hoje (Socket/socket.ts:285-295) as pre-keys são ENVIADAS
// ao servidor antes de gravadas (o commit da transação vem depois do `query`) e o `CB:success` (:664) faz
// `await uploadPreKeysToServerIfRequired()` antes de anunciar `open`. Com a falha de gravação passando a ser reportada
// (item c), uma falha ali deixaria a conexão sem abrir → timeout no app → nova tentativa → loop de reconexão.
// Contrato do módulo novo `Utils/pre-key-uploader` (que o socket.ts passa a usar):
//  - grava as pre-keys ANTES de enviá-las e só então emite o creds.update;
//  - falha de GRAVAÇÃO: não envia, não emite creds, não lança (a conexão segue abrindo) e tenta de novo mais tarde,
//    com espera crescente, enquanto o socket estiver aberto;
//  - falha do ENVIO (query) segue como antes (erro para quem chamou).
// Dados sintéticos.
const { KeyStoreError } = require('../Utils/auth-utils')
const { makePreKeyUploader } = require('../Utils/pre-key-uploader')

const silent = Object.fromEntries(['trace', 'debug', 'info', 'warn', 'error'].map(level => [level, jest.fn()]))
const settle = () => new Promise(resolve => setImmediate(resolve))

let order, open, persistFailures
const deps = () => ({
	logger: silent,
	isOpen: () => open,
	retryDelaysMs: [1000, 2000, 4000],
	generateAndPersist: jest.fn(async count => {
		if (persistFailures > 0) {
			persistFailures -= 1
			throw new KeyStoreError('set', new Error('Redis indisponível (sintético)'))
		}

		order.push('gravou')
		return { node: { tag: 'iq', attrs: { count: String(count) } }, update: { nextPreKeyId: 31 } }
	}),
	upload: jest.fn(async () => {
		order.push('enviou')
	}),
	onCredsUpdate: jest.fn(() => {
		order.push('creds')
	})
})

beforeEach(() => {
	jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
	order = []
	open = true
	persistFailures = 0
})
afterEach(() => {
	jest.clearAllTimers()
	jest.useRealTimers()
})

test('grava as pre-keys ANTES de enviá-las e só então emite o creds.update', async () => {
	const d = deps()
	await makePreKeyUploader(d).uploadSafely(30)
	expect(order).toEqual(['gravou', 'creds', 'enviou'])
})

test('falha de gravação: não envia, não emite creds, não lança e tenta de novo mais tarde (sem loop de reconexão)', async () => {
	persistFailures = 2
	const d = deps()
	const uploader = makePreKeyUploader(d)

	await expect(uploader.uploadSafely(30)).resolves.toBe(false)
	expect(d.upload).not.toHaveBeenCalled()
	expect(d.onCredsUpdate).not.toHaveBeenCalled()

	jest.advanceTimersByTime(1000) // 2ª tentativa: falha de novo
	for (let i = 0; i < 5; i++) await settle()
	expect(d.upload).not.toHaveBeenCalled()

	jest.advanceTimersByTime(2000) // 3ª tentativa: grava e envia
	for (let i = 0; i < 5; i++) await settle()
	expect(order).toEqual(['gravou', 'creds', 'enviou'])
	expect(d.generateAndPersist).toHaveBeenCalledTimes(3)
})

test('socket fechado: a nova tentativa não roda', async () => {
	persistFailures = 1
	const d = deps()
	await makePreKeyUploader(d).uploadSafely(30)
	open = false
	jest.advanceTimersByTime(10_000)
	for (let i = 0; i < 5; i++) await settle()
	expect(d.generateAndPersist).toHaveBeenCalledTimes(1)
	expect(d.upload).not.toHaveBeenCalled()
})

test('controle: falha do ENVIO (query) segue como antes, para quem chamou', async () => {
	const d = deps()
	d.upload.mockRejectedValueOnce(new Error('timed out (sintético)'))
	await expect(makePreKeyUploader(d).uploadSafely(30)).rejects.toThrow('timed out')
})
