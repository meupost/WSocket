const { EventEmitter } = require('events')

jest.mock('../Socket/messages-send', () => ({ makeMessagesSocket: jest.fn() }))

const { makeMessagesSocket } = require('../Socket/messages-send')
const { makeMessagesRecvSocket } = require('../Socket/messages-recv')
const { writeRandomPadMax16 } = require('../Utils/generics')
const { KeyStoreError } = require('../Utils/auth-utils')
const { proto } = require('../../WAProto')

// Synthetic fixtures: exercise the real stanza decoder and protobuf parsing,
// with only the transport and Signal crypto boundary replaced.
const FROM = '999000001:2@s.whatsapp.net'
const statusNode = (attrs = {}) => ({
	tag: 'status',
	attrs: { id: 'status-content', from: FROM, type: 'text', t: '1793880000', ...attrs },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: Buffer.from('synthetic-ciphertext') }]
})
const plaintext = message => writeRandomPadMax16(proto.Message.encode(message).finish())
const settle = () => new Promise(resolve => setImmediate(resolve))

let ws, ev, sendNode, upsertMessage, onUnexpectedError, repository, shouldIgnoreJid, order
beforeEach(() => {
	jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
	ws = new EventEmitter()
	ws.isOpen = true
	ev = new EventEmitter()
	ev.buffer = jest.fn()
	ev.flush = jest.fn()
	order = []
	sendNode = jest.fn(async () => { order.push('ack') })
	upsertMessage = jest.fn(async () => { order.push('upsert') })
	onUnexpectedError = jest.fn()
	shouldIgnoreJid = jest.fn(() => false)
	repository = {
		decryptMessage: jest.fn(async () => {
			order.push('decrypt')
			return plaintext({ conversation: 'synthetic content' })
		})
	}
	makeMessagesSocket.mockReturnValue({
		ws, ev, sendNode, upsertMessage, onUnexpectedError,
		signalRepository: repository,
		processingMutex: { mutex: work => work() },
		sendReceipt: jest.fn().mockResolvedValue(undefined),
		authState: { creds: { me: { id: '999000002:1@s.whatsapp.net', lid: '999000003@lid' } } }
	})
	const logger = Object.fromEntries(['trace', 'debug', 'info', 'warn', 'error'].map(level => [level, jest.fn()]))
	makeMessagesRecvSocket({ logger, shouldIgnoreJid })
})

afterEach(() => {
	jest.clearAllTimers()
	jest.useRealTimers()
})

test.each([[undefined, 'notify'], ['1', 'append']])('decrypts status content before ACK (offline=%s)', async (offline, type) => {
	ws.emit('CB:status', statusNode({ offline }))
	await settle()
	expect(upsertMessage).toHaveBeenCalledTimes(1)
	expect(upsertMessage).toHaveBeenCalledWith(expect.objectContaining({
		key: expect.objectContaining({ id: 'status-content', remoteJid: '999000001@s.whatsapp.net', fromMe: false }),
		message: expect.objectContaining({ conversation: 'synthetic content' })
	}), type)
	expect(order).toEqual(['decrypt', 'upsert', 'ack'])
	expect(sendNode).toHaveBeenCalledWith({ tag: 'ack', attrs: {
		id: 'status-content', to: FROM, class: 'status', type: 'text'
	} })
	expect(onUnexpectedError).not.toHaveBeenCalled()
})

test('preserves broadcast identity so the application can filter stories', async () => {
	ws.emit('CB:status', statusNode({ from: 'status@broadcast', participant: FROM }))
	await settle()
	expect(upsertMessage).toHaveBeenCalledWith(expect.objectContaining({
		broadcast: true,
		key: expect.objectContaining({ remoteJid: 'status@broadcast', participant: '999000001@s.whatsapp.net' })
	}), 'notify')
	expect(sendNode).toHaveBeenCalledTimes(1)
})

test('decodes media content without downloading it', async () => {
	repository.decryptMessage.mockResolvedValue(plaintext({ imageMessage: { caption: 'synthetic image', mimetype: 'image/jpeg' } }))
	ws.emit('CB:status', statusNode({ type: 'media' }))
	await settle()
	expect(upsertMessage).toHaveBeenCalledWith(expect.objectContaining({
		message: expect.objectContaining({ imageMessage: expect.objectContaining({ caption: 'synthetic image' }) })
	}), 'notify')
	expect(sendNode).toHaveBeenCalledTimes(1)
})

test.each(['ignored', 'no enc'])('only acknowledges %s status', async reason => {
	const node = statusNode()
	if (reason === 'ignored') shouldIgnoreJid.mockReturnValue(true)
	else node.content = []
	ws.emit('CB:status', node)
	await settle()
	expect(repository.decryptMessage).not.toHaveBeenCalled()
	expect(upsertMessage).not.toHaveBeenCalled()
	expect(sendNode).toHaveBeenCalledTimes(1)
})

test('acknowledges an ordinary decryption failure and processes the next status', async () => {
	repository.decryptMessage.mockRejectedValueOnce(new Error('synthetic bad ciphertext'))
	ws.emit('CB:status', statusNode({ offline: '1' }))
	ws.emit('CB:status', statusNode({ offline: '1', id: 'next' }))
	await settle()
	expect(upsertMessage.mock.calls[0][0].messageStubType).toBe(proto.WebMessageInfo.StubType.CIPHERTEXT)
	expect(upsertMessage.mock.calls[1][0].message.conversation).toBe('synthetic content')
	expect(sendNode.mock.calls.map(([node]) => node.attrs.id)).toEqual(['status-content', 'next'])
})

test('acknowledges malformed status without blocking the offline queue', async () => {
	ws.emit('CB:status', statusNode({ from: 'invalid-address', offline: '1' }))
	ws.emit('CB:status', statusNode({ id: 'next', offline: '1' }))
	await settle()
	expect(onUnexpectedError).toHaveBeenCalledWith(expect.any(Error), 'processing status stanza')
	expect(upsertMessage).toHaveBeenCalledTimes(1)
	expect(sendNode.mock.calls.map(([node]) => node.attrs.id)).toEqual(['status-content', 'next'])
})

test.each([undefined, '1'])('reports ACK failure once and accepts next status (offline=%s)', async offline => {
	const error = new Error('synthetic ACK failure')
	sendNode.mockRejectedValueOnce(error)
	ws.emit('CB:status', statusNode({ offline }))
	ws.emit('CB:status', statusNode({ id: 'next', offline }))
	await settle()
	expect(upsertMessage).toHaveBeenCalledTimes(2)
	expect(sendNode.mock.calls.map(([node]) => node.attrs.id)).toEqual(['status-content', 'next'])
	expect(onUnexpectedError).toHaveBeenCalledWith(error, 'acking status stanza')
})

test('still acknowledges when publishing the decoded event fails', async () => {
	const error = new Error('synthetic publish failure')
	upsertMessage.mockRejectedValueOnce(error)
	ws.emit('CB:status', statusNode())
	await settle()
	expect(onUnexpectedError).toHaveBeenCalledWith(error, 'processing status stanza')
	expect(sendNode).toHaveBeenCalledTimes(1)
})

test('preserves key-store retry: no ACK until storage recovers, without stalling later offline nodes', async () => {
	repository.decryptMessage.mockRejectedValueOnce(new KeyStoreError('set', new Error('synthetic storage failure')))
	ws.emit('CB:status', statusNode({ offline: '1' }))
	await settle()
	expect(sendNode).not.toHaveBeenCalled()
	expect(upsertMessage).not.toHaveBeenCalled()
	ws.emit('CB:status', statusNode({ offline: '1', id: 'next' }))
	await settle()
	expect(sendNode.mock.calls.map(([node]) => node.attrs.id)).toEqual(['next'])
	jest.advanceTimersByTime(2000)
	await settle()
	expect(sendNode.mock.calls.map(([node]) => node.attrs.id)).toEqual(['next', 'status-content'])
	expect(upsertMessage).toHaveBeenCalledTimes(2)
	jest.advanceTimersByTime(60000)
	await settle()
	expect(sendNode).toHaveBeenCalledTimes(2)
})

test('server redelivery cancels the pending key-store retry', async () => {
	repository.decryptMessage.mockRejectedValueOnce(new KeyStoreError('get', new Error('synthetic storage failure')))
	ws.emit('CB:status', statusNode())
	await settle()
	expect(sendNode).not.toHaveBeenCalled()
	ws.emit('CB:status', statusNode())
	await settle()
	jest.advanceTimersByTime(60000)
	await settle()
	expect(repository.decryptMessage).toHaveBeenCalledTimes(2)
	expect(upsertMessage).toHaveBeenCalledTimes(1)
	expect(sendNode).toHaveBeenCalledTimes(1)
})

test('uses the same message identity on both reception paths', async () => {
	const node = statusNode()
	ws.emit('CB:message', { ...node, tag: 'message' })
	await settle()
	ws.emit('CB:status', node)
	await settle()
	expect(upsertMessage).toHaveBeenCalledTimes(2)
	expect(upsertMessage.mock.calls[0][0].key).toEqual(upsertMessage.mock.calls[1][0].key)
	// Cross-event application deduplication is unchanged; no fresh message ID is invented.
	expect(sendNode.mock.calls.map(([node]) => node.attrs.class)).toEqual(['message', 'status'])
})
