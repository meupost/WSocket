// TCTOKEN-PERSIST-1 (WorkZap), cuidado 1 do dono — recebimento com a gravação das chaves falhando. Se o store rejeitar
// durante a decriptação (sessão Signal/token gravados no Redis do app), a mensagem NÃO pode ser perdida: nada de ack
// (o servidor deixaria de reentregar), nada de "não decriptada" com pedido de reenvio, o socket não cai, e a mensagem é
// processada de novo sozinha quando o store volta. Hoje o erro do store vira mensagem "não decriptada"
// (decode-wa-message: catch → CIPHERTEXT), que recebe ack + pedido de reenvio. Dados sintéticos.
const { EventEmitter } = require('events')

jest.mock('../Socket/messages-send', () => ({ makeMessagesSocket: jest.fn() }))

const { makeMessagesSocket } = require('../Socket/messages-send')
const { makeMessagesRecvSocket } = require('../Socket/messages-recv')
const { addTransactionCapability, makeCacheableSignalKeyStore } = require('../Utils/auth-utils')
const { writeRandomPadMax16 } = require('../Utils/generics')
const { proto } = require('../../WAProto')

const settle = () => new Promise(resolve => setImmediate(resolve))
const silent = Object.fromEntries(['trace', 'debug', 'info', 'warn', 'error'].map(level => [level, jest.fn()]))
silent.child = () => silent
const FROM = '999000001@lid'
const messageNode = id => ({
	tag: 'message',
	attrs: { id, from: FROM, t: '1793000000', type: 'text', notify: 'Sintetico' },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: Buffer.from('cifra-sintetica') }]
})
const plaintext = () => writeRandomPadMax16(proto.Message.encode({ conversation: 'oi sintetico' }).finish())

let ws, ev, sendNode, onUnexpectedError, upsertMessage, sendReceipt, failures, rawSets, end, order, keys
// como a sessão nova é gravada: direto pelo keys.set (o que o fork faz hoje no libsignal.ts) ou numa transação
let viaTransaction = false
beforeEach(() => {
	jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
	ws = new EventEmitter()
	ws.isOpen = true
	ev = new EventEmitter()
	ev.buffer = jest.fn()
	ev.flush = jest.fn()
	sendNode = jest.fn(async n => {
		if (n.tag === 'ack') order.push('ack')
	})
	onUnexpectedError = jest.fn()
	upsertMessage = jest.fn()
	sendReceipt = jest.fn().mockResolvedValue(undefined)
	end = jest.fn()
	failures = 0
	rawSets = 0
	order = []
	// Store do app (o helper do WorkZap no Redis) falhando nas primeiras `failures` gravações.
	const raw = {
		get: async () => ({}),
		set: async () => {
			rawSets += 1
			if (failures > 0) {
				failures -= 1
				throw new Error('Redis indisponível (sintético)')
			}

			order.push('sessão gravada')
		}
	}
	keys = addTransactionCapability(makeCacheableSignalKeyStore(raw, silent), silent, {
		maxCommitRetries: 1,
		delayBetweenTriesMs: 1
	})
	const signalRepository = {
		jidToSignalProtocolAddress: jid => jid,
		// a decriptação grava a sessão nova (como a libsignal) e devolve o texto
		decryptMessage: jest.fn(async () => {
			const store = () => keys.set({ session: { [FROM]: Buffer.from('sessao-nova-sintetica') } })
			if (viaTransaction) {
				await keys.transaction(store)
			} else {
				await store()
			}

			return plaintext()
		})
	}
	makeMessagesSocket.mockReturnValue({
		ws,
		ev,
		end,
		sendNode,
		onUnexpectedError,
		upsertMessage,
		sendReceipt,
		signalRepository,
		processingMutex: { mutex: work => work() },
		authState: { creds: { me: { id: '550000000000:1@s.whatsapp.net', lid: '888000001@lid' } }, keys }
	})
	makeMessagesRecvSocket({ logger: silent, shouldIgnoreJid: () => false, retryRequestDelayMs: 0, maxMsgRetryCount: 5 })
})
afterEach(() => {
	jest.clearAllTimers()
	jest.useRealTimers()
	viaTransaction = false
})

const acksFor = id => sendNode.mock.calls.filter(([n]) => n.tag === 'ack' && n.attrs.id === id)
const retryReceiptsFor = id => sendNode.mock.calls.filter(([n]) => n.tag === 'receipt' && n.attrs.id === id && n.attrs.type === 'retry')
const cipherStubs = () => upsertMessage.mock.calls.filter(([m]) => m.messageStubType === proto.WebMessageInfo.StubType.CIPHERTEXT)

// O commit da sessão desiste depois da 1ª tentativa (maxCommitRetries 1, 1 ms de espera). Hoje a desistência é
// engolida: a decriptação "dá certo", a mensagem recebe ack e a sessão nova não foi gravada.
const ateDesistirDoCommit = async () => {
	for (let i = 0; i < 5; i++) await settle()
	jest.advanceTimersByTime(10)
	for (let i = 0; i < 10; i++) await settle()
}

const caminhos = [
	['gravação direta (fork hoje)', false],
	['gravação em transação', true]
]

test.each(caminhos)('%s — store falha na decriptação: sem ack, sem pedido de reenvio, sem "não decriptada", e o socket não cai', async (_nome, tx) => {
	viaTransaction = tx
	failures = 1
	ws.emit('CB:message', messageNode('MSG-1'))
	await ateDesistirDoCommit()

	expect(acksFor('MSG-1')).toHaveLength(0)
	expect(retryReceiptsFor('MSG-1')).toHaveLength(0)
	expect(cipherStubs()).toHaveLength(0)
	expect(end).not.toHaveBeenCalled()
	expect(onUnexpectedError).not.toHaveBeenCalled()
	expect(upsertMessage.mock.calls.filter(([m]) => m.message?.conversation === 'oi sintetico')).toHaveLength(0)
})

test.each(caminhos)('%s — o store volta: a mesma mensagem é processada sozinha (1 ack, mensagem entregue ao app)', async (_nome, tx) => {
	viaTransaction = tx
	failures = 1
	ws.emit('CB:message', messageNode('MSG-2'))
	await ateDesistirDoCommit()

	for (let t = 0; t < 12; t++) {
		jest.advanceTimersByTime(5_000)
		for (let i = 0; i < 10; i++) await settle()
	}

	expect(acksFor('MSG-2')).toHaveLength(1)
	const entregues = upsertMessage.mock.calls.filter(([m]) => m.message?.conversation === 'oi sintetico')
	expect(entregues).toHaveLength(1)
	expect(cipherStubs()).toHaveLength(0)
	// a sessão nova foi gravada ANTES do ack (antes: ack com a sessão perdida)
	expect(order.indexOf('sessão gravada')).toBeGreaterThanOrEqual(0)
	expect(order.indexOf('sessão gravada')).toBeLessThan(order.indexOf('ack'))
})

test('controle: store saudável, a mensagem é processada na hora com 1 ack', async () => {
	ws.emit('CB:message', messageNode('MSG-3'))
	for (let i = 0; i < 5; i++) await settle()

	expect(acksFor('MSG-3')).toHaveLength(1)
	expect(upsertMessage.mock.calls.filter(([m]) => m.message?.conversation === 'oi sintetico')).toHaveLength(1)
})

test('store fora do ar até o fim das tentativas: segue sem ack (o servidor reentrega) e o socket não cai', async () => {
	failures = Infinity
	ws.emit('CB:message', messageNode('MSG-4'))
	await ateDesistirDoCommit()
	for (let t = 0; t < 120; t++) {
		jest.advanceTimersByTime(10_000)
		for (let i = 0; i < 10; i++) await settle()
	}

	expect(acksFor('MSG-4')).toHaveLength(0)
	expect(cipherStubs()).toHaveLength(0)
	expect(end).not.toHaveBeenCalled()
	expect(onUnexpectedError).not.toHaveBeenCalled()
	// 1 tentativa original + 10 novas, e para
	expect(rawSets).toBe(11)
})

test('conexão fecha com tentativa pendente: a tentativa é cancelada', async () => {
	failures = 1
	ws.emit('CB:message', messageNode('MSG-5'))
	await ateDesistirDoCommit()
	ev.emit('connection.update', { connection: 'close' })
	for (let t = 0; t < 12; t++) {
		jest.advanceTimersByTime(5_000)
		for (let i = 0; i < 10; i++) await settle()
	}

	expect(acksFor('MSG-5')).toHaveLength(0)
	expect(rawSets).toBe(1)
})

// O próprio tctoken chega numa notificação privacy_token. Hoje o handleNotification dá ack no `finally` mesmo com a
// gravação falhando: o token se perde (o servidor não reentrega notificação confirmada).
const tokenNotification = id => ({
	tag: 'notification',
	attrs: { id, from: '551100000001@s.whatsapp.net', sender_lid: FROM, type: 'privacy_token' },
	content: [
		{
			tag: 'tokens',
			attrs: {},
			content: [
				{
					tag: 'token',
					attrs: { jid: '550000000000:1@s.whatsapp.net', type: 'trusted_contact', t: String(Math.floor(Date.now() / 1000)) },
					content: Buffer.from('token-sintetico')
				}
			]
		}
	]
})

test('notificação do token com o store falhando: sem ack; quando o store volta, grava e confirma 1 vez', async () => {
	failures = 1
	const updates = []
	ev.on('chats.update', value => updates.push(value))
	ws.emit('CB:notification', tokenNotification('N-1'))
	for (let i = 0; i < 10; i++) await settle()

	expect(acksFor('N-1')).toHaveLength(0)
	expect(updates).toHaveLength(0)

	for (let t = 0; t < 12; t++) {
		jest.advanceTimersByTime(5_000)
		for (let i = 0; i < 10; i++) await settle()
	}

	expect(acksFor('N-1')).toHaveLength(1)
	expect(updates).toHaveLength(1)
	expect(order.indexOf('sessão gravada')).toBeLessThan(order.indexOf('ack'))
	expect(onUnexpectedError).not.toHaveBeenCalled()
})

test('controle: notificação do token com o store saudável — grava e confirma na hora', async () => {
	ws.emit('CB:notification', tokenNotification('N-2'))
	for (let i = 0; i < 10; i++) await settle()
	expect(acksFor('N-2')).toHaveLength(1)
})
