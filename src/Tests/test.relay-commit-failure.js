const { EventEmitter } = require('events')
const { createHmac } = require('crypto')
jest.mock('../Socket/newsletter', () => ({ makeNewsletterSocket: jest.fn() }))
const { makeNewsletterSocket } = require('../Socket/newsletter')
const { makeMessagesSocket } = require('../Socket/messages-send')
const { makeMessagesRecvSocket } = require('../Socket/messages-recv')
const caches = require('../Utils/cache-utils').default
const { KeyStoreCommitError, KeyStoreError } = require('../Utils/auth-utils')
const PN = '551100000001@s.whatsapp.net'
const LID = '999000001@lid'
const NOW = 2000 * 604800 + 100
const settle = () => new Promise(resolve => setImmediate(resolve))
let data, keys, sendNode, query, config, lower, transactionDepth, commitFailure

// o que o servidor responderia na consulta de aparelhos (o cache de aparelhos agora é por conexão, MSG-ABSENT-119-1):
// o aparelho 0 de cada contato; "eu" sem outros aparelhos. A consulta de LID (por telefone) não acha mapeamento.
const usyncDevices = query => ({
	list: query.users
		.filter(u => u.id)
		.map(u => ({ id: u.id, devices: { deviceList: ['550000000000', '888000001'].includes(u.id.split('@')[0]) ? [] : [{ id: 0 }] } }))
})
beforeEach(() => {
	jest.spyOn(Date, 'now').mockReturnValue(NOW * 1000)
	caches.lidCache.flushAll()
	data = {}
	transactionDepth = 0
	commitFailure = undefined
	keys = {
		get: jest.fn(async (type, ids) =>
			type === 'session'
				? Object.fromEntries(ids.map(id => [id, { established: true }]))
				: Object.fromEntries(ids.filter(id => data[id]).map(id => [id, data[id]]))
		),
		set: jest.fn(async values => {
			for (const [id, value] of Object.entries(values['contacts-tc-token'] || {})) {
				if (value === null) delete data[id]
				else data[id] = value
			}
		}),
		transaction: async work => {
			transactionDepth++
			let result
			try {
				result = await work()
			} finally {
				transactionDepth--
			}

			// o commit das chaves acontece depois do trabalho (como no addTransactionCapability)
			if (commitFailure === 'after-work') {
				throw new KeyStoreCommitError(new Error('Redis indisponível (sintético)'), result, 1, 1)
			}

			return result
		}
	}
	sendNode = jest.fn(async () => undefined)
	query = jest.fn(async node => {
		expect(node.attrs.xmlns).toBe('privacy')
		expect(transactionDepth).toBe(0)
		return { tag: 'iq', attrs: { type: 'result' } }
	})
	const ev = new EventEmitter()
	ev.buffer = jest.fn()
	ev.flush = jest.fn()
	const ws = new EventEmitter()
	ws.isOpen = true
	lower = {
		ev,
		ws,
		sendNode,
		query,
		authState: {
			keys,
			creds: { me: { id: '550000000000:1@s.whatsapp.net', lid: '888000001@lid' }, nctSalt: Buffer.from('salt') }
		},
		signalRepository: {
			jidToSignalProtocolAddress: jid => jid,
			encryptMessage: jest.fn(async () => ({ type: 'msg', ciphertext: Buffer.from('encrypted') }))
		},
		processingMutex: { mutex: work => work() },
		executeUSyncQuery: jest.fn(async query => usyncDevices(query)),
		onUnexpectedError: jest.fn(),
		upsertMessage: jest.fn()
	}
	makeNewsletterSocket.mockReturnValue(lower)
	config = {
		logger: Object.fromEntries(['trace', 'debug', 'info', 'warn', 'error'].map(key => [key, jest.fn()])),
		patchMessageBeforeSending: async message => message,
		shouldIgnoreJid: () => false
	}
})
afterEach(() => jest.restoreAllMocks())

const relay = (socket, jid = LID, extra = {}, message = { conversation: 'test' }) =>
	socket.relayMessage(jid, message, { messageId: 'test-message', ...extra })
const privacyNodes = () => sendNode.mock.calls[0][0].content.filter(node => ['tctoken', 'cstoken'].includes(node.tag))

// TCTOKEN-PERSIST-1 (WorkZap), item c no envio — o relayMessage manda a mensagem DENTRO da transação das chaves. Quando
// o commit falha depois do envio, a mensagem já saiu: o relay devolve o msgId (sem erro → o app não reenvia) e registra
// a falha de persistência. Falha antes do envio continua sendo erro do envio. Dados sintéticos; harness do
// test.tc-token-socket.js.
test('commit das chaves falha DEPOIS do envio: devolve o msgId, não lança, e registra a falha', async () => {
	commitFailure = 'after-work'
	const msgId = await relay(makeMessagesSocket(config))
	expect(msgId).toBe('test-message')
	expect(sendNode).toHaveBeenCalledTimes(1)
	expect(config.logger.error).toHaveBeenCalledWith(
		expect.objectContaining({ msgId: 'test-message' }),
		'message sent, but signal keys failed to persist'
	)
})

test('controle: o store falha ANTES do envio — o relay lança e nada é enviado', async () => {
	keys.get.mockImplementation(async () => {
		throw new KeyStoreError('get', new Error('Redis indisponível (sintético)'))
	})
	await expect(relay(makeMessagesSocket(config))).rejects.toThrow()
	expect(sendNode).not.toHaveBeenCalled()
})

test('controle: falha do próprio envio continua sendo erro do envio', async () => {
	sendNode.mockRejectedValueOnce(new Error('write failed'))
	await expect(relay(makeMessagesSocket(config))).rejects.toThrow('write failed')
})
