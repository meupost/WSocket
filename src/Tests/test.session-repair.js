const { EventEmitter } = require('events')

jest.mock('../Socket/messages-send', () => ({ makeMessagesSocket: jest.fn() }))
const { makeMessagesSocket } = require('../Socket/messages-send')
const { makeMessagesRecvSocket } = require('../Socket/messages-recv')
const { decryptMessageNode } = require('../Utils/decode-wa-message')
const { KeyStoreError } = require('../Utils/auth-utils')
const { writeRandomPadMax16 } = require('../Utils/generics')
const { proto } = require('../../WAProto')

// Real receive handlers, decoder and protobuf. Only transport and Signal boundary are mocked.
const PEER = '999000001:2@lid'
const ME = '999000002:1@s.whatsapp.net'
const LID = '999000003:1@lid'
const logger = Object.fromEntries(['trace', 'debug', 'info', 'warn', 'error'].map(k => [k, jest.fn()]))
const node = (id, tag = 'status', attrs = {}, type = 'msg') => ({
	tag, attrs: { id, from: PEER, type: 'text', t: '1794384000', ...attrs },
	content: [{ tag: 'enc', attrs: { type, v: '2' }, content: Buffer.from('synthetic') }]
})
const plaintext = () => writeRandomPadMax16(proto.Message.encode({ conversation: 'synthetic' }).finish())
const settle = async () => { for (let i = 0; i < 4; i++) await new Promise(r => setImmediate(r)) }

const connect = () => {
	const ws = new EventEmitter()
	ws.isOpen = true
	const ev = new EventEmitter()
	ev.buffer = jest.fn()
	ev.flush = jest.fn()
	const order = []
	const lower = {
		ws, ev,
		sendNode: jest.fn(async () => order.push('ack')),
		sendReceipt: jest.fn(),
		upsertMessage: jest.fn(async () => order.push('upsert')),
		onUnexpectedError: jest.fn(),
		assertSessions: jest.fn(async () => { order.push('repair'); return true }),
		getLid: jest.fn(),
		signalRepository: {
			decryptMessage: jest.fn(async () => { throw new Error('No session record') }),
			decryptGroupMessage: jest.fn(async () => { throw new Error('No session record') }),
			processSenderKeyDistributionMessage: jest.fn(),
			removeSession: jest.fn()
		},
		processingMutex: { mutex: work => work() },
		authState: { creds: { me: { id: ME, lid: LID } } }
	}
	makeMessagesSocket.mockReturnValueOnce(lower)
	makeMessagesRecvSocket({ logger, shouldIgnoreJid: () => false, maxMsgRetryCount: 0 })
	return { ...lower, order, emit: async n => { ws.emit(`CB:${n.tag}`, n); await settle() } }
}

beforeEach(() => {
	jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
	jest.clearAllMocks()
})
afterEach(() => { jest.clearAllTimers(); jest.useRealTimers() })

test.each(['message', 'status'])('%s: repairs the exact failing device before publishing the cipher stub', async tag => {
	const s = connect()
	await s.emit(node('repair', tag))
	expect(s.assertSessions).toHaveBeenCalledWith([PEER], true, undefined, 5000)
	expect(s.order.indexOf('repair')).toBeLessThan(s.order.indexOf('ack'))
	expect(s.upsertMessage).toHaveBeenCalledWith(expect.objectContaining({
		key: expect.objectContaining({ id: 'repair' }), messageStubType: proto.WebMessageInfo.StubType.CIPHERTEXT
	}), 'notify')
	expect(s.signalRepository.removeSession).not.toHaveBeenCalled()
})

test.each(['msg', 'pkmsg'])('renews a failed %s session', async type => {
	const s = connect()
	await s.emit(node('type', 'status', {}, type))
	expect(s.assertSessions).toHaveBeenCalledTimes(1)
})

test('two connections repair the same peer independently', async () => {
	const a = connect(), b = connect()
	await a.emit(node('a'))
	await b.emit(node('b'))
	expect(a.assertSessions).toHaveBeenCalledTimes(1)
	expect(b.assertSessions).toHaveBeenCalledTimes(1)
})

test('one repair per device in 60s, shared by message/status paths, not by different devices', async () => {
	const s = connect()
	await s.emit(node('one'))
	await s.emit(node('two', 'message'))
	await s.emit(node('other-device', 'status', { from: '999000001:3@lid' }))
	expect(s.assertSessions).toHaveBeenCalledTimes(2)
	jest.advanceTimersByTime(59999)
	await s.emit(node('still-cooling'))
	expect(s.assertSessions).toHaveBeenCalledTimes(2)
	jest.advanceTimersByTime(1)
	await s.emit(node('expired'))
	expect(s.assertSessions).toHaveBeenCalledTimes(3)
})

test('in-flight repairs also occupy the cooldown slot', async () => {
	const s = connect()
	let finish
	s.assertSessions.mockImplementationOnce(() => new Promise(r => { finish = r }))
	await s.emit(node('first'))
	await s.emit(node('second'))
	expect(s.assertSessions).toHaveBeenCalledTimes(1)
	jest.advanceTimersByTime(60001)
	await s.emit(node('still-in-flight'))
	expect(s.assertSessions).toHaveBeenCalledTimes(1)
	finish(true)
	await settle()
})

test.each(['Bad MAC', 'Invalid PreKey ID', 'No sessions available', 'No matching sessions found for message'])('recognizes Signal failure: %s', async message => {
	const s = connect()
	s.signalRepository.decryptMessage.mockRejectedValue(new Error(message))
	await s.emit(node('known'))
	expect(s.assertSessions).toHaveBeenCalledTimes(1)
})

test.each(['unknown failure', 'Bad MAC length', 'MessageCounterError', 'UntrustedIdentityKeyError'])('does not reset for unrelated/unsafe error %s', async message => {
	const s = connect()
	const error = new Error(message.includes('Error') ? 'Bad MAC' : message)
	if (message.includes('Error')) error.name = message
	s.signalRepository.decryptMessage.mockRejectedValue(error)
	await s.emit(node('unknown'))
	expect(s.assertSessions).not.toHaveBeenCalled()
})

test('protobuf error after successful crypto does not request session repair', async () => {
	const s = connect()
	s.signalRepository.decryptMessage.mockResolvedValue(writeRandomPadMax16(Buffer.from([0xff])))
	await s.emit(node('malformed'))
	expect(s.assertSessions).not.toHaveBeenCalled()
	expect(s.upsertMessage.mock.calls[0][0].messageStubType).toBe(proto.WebMessageInfo.StubType.CIPHERTEXT)
})

test('skmsg failure does not renew an unrelated one-to-one session', async () => {
	const s = connect()
	await s.emit(node('group', 'status', { from: '12345@g.us', participant: PEER }, 'skmsg'))
	expect(s.assertSessions).not.toHaveBeenCalled()
})

test('repairs the author device for a group envelope carrying a pairwise key message', async () => {
	const s = connect()
	await s.emit(node('pairwise-group', 'status', { from: '12345@g.us', participant: PEER }))
	expect(s.assertSessions).toHaveBeenCalledWith([PEER], true, undefined, 5000)
})

test('PN stanza with sender_lid renews the exact LID used by the decoder', async () => {
	const s = connect()
	await s.emit(node('lid', 'status', { from: '999000004:7@s.whatsapp.net', sender_lid: '999000005@lid' }))
	expect(s.assertSessions).toHaveBeenCalledWith(['999000005:7@lid'], true, undefined, 5000)
	expect(s.getLid).not.toHaveBeenCalled()
})

test.each(['message', 'status'])('%s: decrypt key-store failure is retried without repair or ACK', async tag => {
	const s = connect()
	s.signalRepository.decryptMessage.mockRejectedValueOnce(new KeyStoreError('get', new Error('No session record')))
	await s.emit(node('store', tag))
	expect(s.assertSessions).not.toHaveBeenCalled()
	expect(s.sendNode).not.toHaveBeenCalled()
	s.signalRepository.decryptMessage.mockResolvedValue(plaintext())
	jest.advanceTimersByTime(2000)
	await settle()
	expect(s.upsertMessage).toHaveBeenCalledTimes(1)
	expect(s.sendNode).toHaveBeenCalledTimes(1)
})

test.each(['message', 'status'])('%s: failed repair persistence is retried before ACK, not suppressed by cooldown', async tag => {
	const s = connect()
	s.assertSessions.mockRejectedValueOnce(new KeyStoreError('set', new Error('synthetic store failure')))
	await s.emit(node('repair-store', tag))
	expect(s.assertSessions).toHaveBeenCalledTimes(1)
	expect(s.sendNode).not.toHaveBeenCalled()
	expect(s.upsertMessage).not.toHaveBeenCalled()
	jest.advanceTimersByTime(2000)
	await settle()
	expect(s.assertSessions).toHaveBeenCalledTimes(2)
	expect(s.sendNode).toHaveBeenCalledTimes(1)
	expect(s.upsertMessage).toHaveBeenCalledTimes(1)
})

test('query failure keeps the old session and normal stub path; cooldown limits further queries', async () => {
	const s = connect()
	s.assertSessions.mockRejectedValue(new Error('synthetic query timeout'))
	await s.emit(node('timeout', 'status', { offline: '1' }))
	await s.emit(node('next', 'status', { offline: '1' }))
	expect(s.assertSessions).toHaveBeenCalledTimes(1)
	expect(s.signalRepository.removeSession).not.toHaveBeenCalled()
	expect(s.sendNode).toHaveBeenCalledTimes(2)
	expect(s.upsertMessage).toHaveBeenCalledTimes(2)
})

test('closed transport does not launch repair', async () => {
	const s = connect()
	s.ws.isOpen = false
	await s.emit(node('closed'))
	expect(s.assertSessions).not.toHaveBeenCalled()
})

test('connection close disables repair even if transport still reports open', async () => {
	const s = connect()
	s.ev.emit('connection.update', { connection: 'close' })
	await s.emit(node('closed-event'))
	expect(s.assertSessions).not.toHaveBeenCalled()
})

test('successful server redelivery keeps the same ID and does not repair again', async () => {
	const s = connect()
	await s.emit(node('redelivery'))
	s.signalRepository.decryptMessage.mockResolvedValue(plaintext())
	await s.emit(node('redelivery'))
	expect(s.assertSessions).toHaveBeenCalledTimes(1)
	expect(s.upsertMessage.mock.calls.map(([m]) => m.key.id)).toEqual(['redelivery', 'redelivery'])
	expect(s.upsertMessage.mock.calls[1][0].message.conversation).toBe('synthetic')
})

test('decoder records only the pairwise crypto failure, without mutating any session', async () => {
	const s = connect()
	const decoded = decryptMessageNode(node('decode'), ME, LID, s.signalRepository, logger)
	await decoded.decrypt()
	expect(decoded.sessionRepairPeers).toEqual([PEER])
	expect(s.assertSessions).not.toHaveBeenCalled()
	expect(s.signalRepository.removeSession).not.toHaveBeenCalled()
})
