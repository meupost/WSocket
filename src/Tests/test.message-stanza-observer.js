// TCTOKEN-PROBE-1: observer of the FINAL message stanza handed to sendNode by relayMessage. Every case checks the
// object the (fake) sendNode actually received, never the stored token or the send eligibility.
const { EventEmitter } = require('events')
jest.mock('../Socket/newsletter', () => ({ makeNewsletterSocket: jest.fn() }))
const { makeNewsletterSocket } = require('../Socket/newsletter')
const { makeMessagesSocket } = require('../Socket/messages-send')
const { hasNonEmptyTcToken, makeMessageStanzaObserver } = require('../Utils/message-stanza-observer')
const caches = require('../Utils/cache-utils').default
const PN = '551100000001@s.whatsapp.net'
const LID = '999000001@lid'
const GROUP = '120363000000000001@g.us'
const NOW = 2000 * 604800 + 100
const TOKEN = Buffer.from('peer-token-bytes')
const settle = () => new Promise(resolve => setImmediate(resolve))
let data, keys, sendNode, lower, config, observed, order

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
	keys = {
		get: jest.fn(async (type, ids) =>
			type === 'session'
				? Object.fromEntries(ids.map(id => [id, { established: true }]))
				: type === 'contacts-tc-token'
					? Object.fromEntries(ids.filter(id => data[id]).map(id => [id, data[id]]))
					: {}
		),
		set: jest.fn(async values => {
			for (const [id, value] of Object.entries(values['contacts-tc-token'] || {})) {
				if (value === null) delete data[id]
				else data[id] = value
			}
		}),
		transaction: async work => work()
	}
	order = []
	sendNode = jest.fn(async () => {
		order.push('sendNode')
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
		query: jest.fn(async () => ({ tag: 'iq', attrs: { type: 'result' } })),
		groupMetadata: jest.fn(async id => ({ id, subject: 'g', participants: [{ id: LID }], addressingMode: 'lid' })),
		authState: {
			keys,
			creds: { me: { id: '550000000000:1@s.whatsapp.net', lid: '888000001@lid' }, nctSalt: Buffer.from('salt') }
		},
		signalRepository: {
			jidToSignalProtocolAddress: jid => jid,
			encryptMessage: jest.fn(async () => ({ type: 'msg', ciphertext: Buffer.from('encrypted') })),
			encryptGroupMessage: jest.fn(async () => ({
				ciphertext: Buffer.from('group-encrypted'),
				senderKeyDistributionMessage: Buffer.from('skdm')
			}))
		},
		processingMutex: { mutex: work => work() },
		executeUSyncQuery: jest.fn(async query => usyncDevices(query)),
		onUnexpectedError: jest.fn(),
		upsertMessage: jest.fn()
	}
	makeNewsletterSocket.mockReturnValue(lower)
	observed = []
	config = {
		logger: Object.fromEntries(['trace', 'debug', 'info', 'warn', 'error'].map(key => [key, jest.fn()])),
		patchMessageBeforeSending: async message => message,
		shouldIgnoreJid: () => false,
		onMessageStanza: info => {
			order.push('observer')
			observed.push(info)
		}
	}
})
afterEach(() => jest.restoreAllMocks())

const relay = (socket, jid = LID, extra = {}, message = { conversation: 'secret text' }) =>
	socket.relayMessage(jid, message, { messageId: 'msg-1', ...extra })
// independent look at what sendNode received: direct children named tctoken with non-empty bytes
const sentTcTokens = call => sendNode.mock.calls[call][0].content.filter(node => node.tag === 'tctoken')
const validToken = () => {
	data[LID] = { token: TOKEN, timestamp: String(NOW), senderTimestamp: NOW }
}

describe('individual send', () => {
	test('valid stored token: the stanza handed to sendNode has tctoken and the observer says present', async () => {
		validToken()
		await relay(makeMessagesSocket(config))
		await settle()
		expect(sendNode).toHaveBeenCalledTimes(1)
		expect(sentTcTokens(0)).toEqual([{ tag: 'tctoken', attrs: {}, content: TOKEN }])
		expect(observed).toEqual([{ id: 'msg-1', attempt: 1, tctoken: true }])
	})

	test('no stored token: no tctoken in the stanza and the observer says absent', async () => {
		await relay(makeMessagesSocket(config), PN)
		await settle()
		expect(sentTcTokens(0)).toEqual([])
		expect(observed).toEqual([{ id: 'msg-1', attempt: 1, tctoken: false }])
	})

	test('expired stored token: the stanza carries cstoken, not tctoken, and the observer says absent', async () => {
		data[LID] = { token: TOKEN, timestamp: String(NOW - 40 * 86400), senderTimestamp: NOW }
		await relay(makeMessagesSocket(config))
		await settle()
		const children = sendNode.mock.calls[0][0].content.map(node => node.tag)
		expect(children).toContain('cstoken')
		expect(sentTcTokens(0)).toEqual([])
		expect(observed).toEqual([{ id: 'msg-1', attempt: 1, tctoken: false }])
	})

	test('stored token with empty bytes: not attached, observer says absent', async () => {
		data[LID] = { token: Buffer.alloc(0), timestamp: String(NOW), senderTimestamp: NOW }
		await relay(makeMessagesSocket(config))
		await settle()
		expect(sentTcTokens(0)).toEqual([])
		expect(observed).toEqual([{ id: 'msg-1', attempt: 1, tctoken: false }])
	})
})

describe('resends and groups (real relayMessage behaviour)', () => {
	test.each([
		['participant resend', { participant: { jid: LID, count: 1 } }],
		['retry flag', { isretry: true }]
	])('%s of the same id is attempt 2 and, with a valid stored token, carries no tctoken', async (_name, extra) => {
		validToken()
		const socket = makeMessagesSocket(config)
		await relay(socket)
		await relay(socket, LID, extra)
		await settle()
		expect(sendNode).toHaveBeenCalledTimes(2)
		expect(sentTcTokens(0)).toHaveLength(1)
		expect(sentTcTokens(1)).toEqual([])
		expect(observed).toEqual([
			{ id: 'msg-1', attempt: 1, tctoken: true },
			{ id: 'msg-1', attempt: 2, tctoken: false }
		])
	})

	test('different ids are counted separately', async () => {
		validToken()
		const socket = makeMessagesSocket(config)
		await relay(socket, LID, { messageId: 'msg-a' })
		await relay(socket, LID, { messageId: 'msg-b' })
		await settle()
		expect(observed.map(({ id, attempt }) => [id, attempt])).toEqual([
			['msg-a', 1],
			['msg-b', 1]
		])
	})

	test('group send: no tctoken in the stanza handed to sendNode and the observer says absent', async () => {
		validToken()
		await relay(makeMessagesSocket(config), GROUP)
		await settle()
		expect(sendNode).toHaveBeenCalledTimes(1)
		expect(sendNode.mock.calls[0][0].attrs.to).toBe(GROUP)
		expect(sentTcTokens(0)).toEqual([])
		expect(observed).toEqual([{ id: 'msg-1', attempt: 1, tctoken: false }])
	})
})

describe('exposure', () => {
	test('the observer gets only id, attempt and the boolean — no stanza, recipient, content or token bytes', async () => {
		validToken()
		await relay(makeMessagesSocket(config))
		await settle()
		const [info] = observed
		expect(Object.keys(info).sort()).toEqual(['attempt', 'id', 'tctoken'])
		expect(typeof info.id).toBe('string')
		expect(typeof info.attempt).toBe('number')
		expect(typeof info.tctoken).toBe('boolean')
		const dump = JSON.stringify(info)
		for (const forbidden of [
			TOKEN.toString(),
			TOKEN.toString('hex'),
			TOKEN.toString('base64'),
			'secret text',
			'999000001',
			'551100000001',
			'encrypted'
		]) {
			expect(dump).not.toContain(forbidden)
		}
	})
})

describe('the observer cannot block, delay or break the send', () => {
	test('it runs only after sendNode was called', async () => {
		validToken()
		await relay(makeMessagesSocket(config))
		await settle()
		expect(order).toEqual(['sendNode', 'observer'])
	})

	test('synchronous throw: same stanza sent, relay resolves, nothing unhandled, error not logged', async () => {
		validToken()
		const unhandled = jest.fn()
		process.on('uncaughtException', unhandled)
		config.onMessageStanza = () => {
			throw new Error('observer exploded with secret-detail')
		}
		try {
			await expect(relay(makeMessagesSocket(config))).resolves.toBe('msg-1')
			await settle()
		} finally {
			process.removeListener('uncaughtException', unhandled)
		}
		expect(unhandled).not.toHaveBeenCalled()
		expect(sendNode).toHaveBeenCalledTimes(1)
		expect(sentTcTokens(0)).toHaveLength(1)
		const logged = JSON.stringify(Object.values(config.logger).map(fn => fn.mock.calls))
		expect(logged).not.toContain('secret-detail')
	})

	test('rejected promise: relay resolves and no unhandled rejection', async () => {
		validToken()
		const unhandled = jest.fn()
		process.on('unhandledRejection', unhandled)
		config.onMessageStanza = () => Promise.reject(new Error('async secret-detail'))
		try {
			await expect(relay(makeMessagesSocket(config))).resolves.toBe('msg-1')
			await settle()
			await settle()
		} finally {
			process.removeListener('unhandledRejection', unhandled)
		}
		expect(unhandled).not.toHaveBeenCalled()
		expect(sendNode).toHaveBeenCalledTimes(1)
		const logged = JSON.stringify(Object.values(config.logger).map(fn => fn.mock.calls))
		expect(logged).not.toContain('secret-detail')
	})

	test('a never-settling observer promise does not hold the relay', async () => {
		validToken()
		config.onMessageStanza = () => new Promise(() => undefined)
		await expect(relay(makeMessagesSocket(config))).resolves.toBe('msg-1')
		expect(sendNode).toHaveBeenCalledTimes(1)
	})

	test('without the option the relay is unchanged', async () => {
		validToken()
		delete config.onMessageStanza
		await expect(relay(makeMessagesSocket(config))).resolves.toBe('msg-1')
		expect(sentTcTokens(0)).toHaveLength(1)
		expect(observed).toEqual([])
	})
})

describe('hasNonEmptyTcToken (direct children of the final stanza)', () => {
	const stanza = content => ({ tag: 'message', attrs: { id: 'x' }, content })
	test.each([
		['non-empty bytes', [{ tag: 'tctoken', attrs: {}, content: Buffer.from('a') }], true],
		['Uint8Array bytes', [{ tag: 'tctoken', attrs: {}, content: new Uint8Array([1]) }], true],
		['empty bytes', [{ tag: 'tctoken', attrs: {}, content: Buffer.alloc(0) }], false],
		['no content', [{ tag: 'tctoken', attrs: {} }], false],
		['string content', [{ tag: 'tctoken', attrs: {}, content: 'abc' }], false],
		['only cstoken', [{ tag: 'cstoken', attrs: {}, content: Buffer.from('a') }], false],
		['nested, not a direct child', [{ tag: 'biz', attrs: {}, content: [{ tag: 'tctoken', attrs: {}, content: Buffer.from('a') }] }], false],
		['content not a list', Buffer.from('a'), false],
		['undefined content', undefined, false]
	])('%s → %s', (_name, content, expected) => {
		expect(hasNonEmptyTcToken(stanza(content))).toBe(expected)
	})

	test('a malformed stanza never throws from the observer wrapper', () => {
		const observe = makeMessageStanzaObserver(jest.fn(), config.logger)
		expect(() => observe(undefined)).not.toThrow()
		expect(() => observe({ tag: 'message' })).not.toThrow()
	})
})
