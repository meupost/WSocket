const { EventEmitter } = require('events')
const { createHmac } = require('crypto')
jest.mock('../Socket/newsletter', () => ({ makeNewsletterSocket: jest.fn() }))
const { makeNewsletterSocket } = require('../Socket/newsletter')
const { makeMessagesSocket } = require('../Socket/messages-send')
const { makeMessagesRecvSocket } = require('../Socket/messages-recv')
const caches = require('../Utils/cache-utils').default
const PN = '551100000001@s.whatsapp.net'
const LID = '999000001@lid'
const NOW = 2000 * 604800 + 100
const settle = () => new Promise(resolve => setImmediate(resolve))
let data, keys, sendNode, query, config, lower, transactionDepth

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
			try {
				return await work()
			} finally {
				transactionDepth--
			}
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

test('actual relay attaches peer token and issues separately after transaction completion', async () => {
	data[LID] = { token: Buffer.from('peer'), timestamp: String(NOW), senderTimestamp: NOW - 604800 }
	await relay(makeMessagesSocket(config))
	await settle()
	expect(privacyNodes()).toEqual([{ tag: 'tctoken', attrs: {}, content: Buffer.from('peer') }])
	expect(query).toHaveBeenCalledTimes(1)
	expect(data[LID].senderTimestamp).toBe(NOW)
	expect(data[LID].token.toString()).toBe('peer')
})

test('expired peer token falls back to recipient LID HMAC and retains recent issuance', async () => {
	data[LID] = { token: Buffer.from('expired'), timestamp: String(NOW - 40 * 86400), senderTimestamp: NOW }
	await relay(makeMessagesSocket(config))
	await settle()
	expect(privacyNodes()).toEqual([
		{ tag: 'cstoken', attrs: {}, content: createHmac('sha256', 'salt').update(LID).digest() }
	])
	expect(data[LID]).toEqual({ token: Buffer.alloc(0), senderTimestamp: NOW })
	expect(query).not.toHaveBeenCalled()
})

test('unknown PN mapping never produces a cstoken based on phone number', async () => {
	await relay(makeMessagesSocket(config), PN)
	await settle()
	expect(privacyNodes()).toEqual([])
	expect(data[PN].senderTimestamp).toBe(NOW)
})

test('failed message write does not issue a privacy token', async () => {
	sendNode.mockRejectedValueOnce(new Error('write failed'))
	await expect(relay(makeMessagesSocket(config))).rejects.toThrow('write failed')
	await settle()
	expect(query).not.toHaveBeenCalled()
})

test('parallel sends issue once; empty IQ success survives later sends', async () => {
	const socket = makeMessagesSocket(config)
	await Promise.all([relay(socket), relay(socket), relay(socket)])
	await settle()
	await relay(socket)
	await settle()
	expect(query).toHaveBeenCalledTimes(1)
	expect(data[LID]).toEqual({ token: Buffer.alloc(0), senderTimestamp: NOW })
})

test.each([
	['retry', { isretry: true }, { conversation: 'test' }],
	['participant resend', { participant: { jid: LID, count: 1 } }, { conversation: 'test' }],
	['peer', { additionalAttributes: { category: 'peer' } }, { conversation: 'test' }],
	['protocol', {}, { protocolMessage: { type: 0 } }]
])('%s message neither attaches nor issues privacy tokens', async (_name, extra, message) => {
	await relay(makeMessagesSocket(config), LID, extra, message)
	await settle()
	expect(privacyNodes()).toEqual([])
	expect(query).not.toHaveBeenCalled()
})

test('real notification handler saves by sender LID, ACKs, and resists older notifications', async () => {
	makeMessagesRecvSocket(config)
	const updates = []
	lower.ev.on('chats.update', value => updates.push(value))
	const notification = (t, content) => ({
		tag: 'notification',
		attrs: { id: 'n1', from: PN, sender_lid: LID, type: 'privacy_token' },
		content: [
			{
				tag: 'tokens',
				attrs: {},
				content: [
					{
						tag: 'token',
						attrs: { jid: lower.authState.creds.me.id, type: 'trusted_contact', t: String(t) },
						content: Buffer.from(content)
					}
				]
			}
		]
	})
	lower.ws.emit('CB:notification', notification(NOW, 'peer'))
	await settle()
	lower.ws.emit('CB:notification', notification(NOW - 1, 'old'))
	await settle()
	expect(data[LID]).toEqual({ token: Buffer.from('peer'), timestamp: String(NOW) })
	expect(Object.keys(data)).toEqual([LID])
	expect(updates).toEqual([[{ id: LID, tcToken: Buffer.from('peer') }], [{ id: LID, tcToken: Buffer.from('peer') }]])
	expect(sendNode).toHaveBeenCalledTimes(2)
	expect(sendNode.mock.calls[0][0]).toEqual({
		tag: 'ack',
		attrs: { id: 'n1', to: PN, class: 'notification', type: 'privacy_token' }
	})
	expect(lower.onUnexpectedError).not.toHaveBeenCalled()
})
