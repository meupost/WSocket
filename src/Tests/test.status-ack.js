const { EventEmitter } = require('events')

jest.mock('../Socket/messages-send', () => ({ makeMessagesSocket: jest.fn() }))

const { makeMessagesSocket } = require('../Socket/messages-send')
const { makeMessagesRecvSocket } = require('../Socket/messages-recv')

const settle = () => new Promise(resolve => setImmediate(resolve))
const statusNode = (attrs = {}) => ({
	tag: 'status',
	attrs: { id: 'status-1', from: '123@s.whatsapp.net', type: 'media', ...attrs }
})
const callNode = id => ({
	tag: 'call',
	attrs: { id, from: '123@s.whatsapp.net', offline: '1', t: '1' },
	content: [{ tag: 'accept', attrs: { 'call-id': id, 'call-creator': '123@s.whatsapp.net' } }]
})

let ws, ev, sendNode, onUnexpectedError, upsertMessage
beforeEach(() => {
	ws = new EventEmitter()
	ws.isOpen = true
	ev = new EventEmitter()
	ev.buffer = jest.fn()
	ev.flush = jest.fn()
	sendNode = jest.fn().mockResolvedValue(undefined)
	onUnexpectedError = jest.fn()
	upsertMessage = jest.fn()
	makeMessagesSocket.mockReturnValue({ ws, ev, sendNode, onUnexpectedError, upsertMessage, authState: { creds: {} } })
	const logger = Object.fromEntries(['trace', 'debug', 'info', 'warn', 'error'].map(level => [level, jest.fn()]))
	makeMessagesRecvSocket({ logger, shouldIgnoreJid: () => true })
})

describe('status stanza acknowledgements', () => {
	test.each([
		['online media', {}],
		['online text', { type: 'text' }],
		['offline media', { offline: '12' }],
		['offline text', { offline: '6', type: 'text' }],
		['newsletter', { from: '123@newsletter' }],
		['LID sender', { from: '123@lid' }],
		['optional routing attributes', { participant: '456@lid', recipient: '789@s.whatsapp.net' }],
		['no type', { type: undefined }]
	])('writes exactly one successful ACK for %s', async (_name, attrs) => {
		const node = statusNode(attrs)
		ws.emit('CB:status', node)
		await settle()
		const expected = { id: node.attrs.id, to: node.attrs.from, class: 'status' }
		for (const key of ['type', 'participant', 'recipient']) {
			if (node.attrs[key]) expected[key] = node.attrs[key]
		}
		expect(sendNode.mock.calls).toEqual([[{ tag: 'ack', attrs: expected }]])
		expect(onUnexpectedError).not.toHaveBeenCalled()
		expect(upsertMessage).not.toHaveBeenCalled()
	})

	test('keeps offline status ACKs behind earlier nodes', async () => {
		let release
		sendNode.mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
		ws.emit('CB:call', callNode('first'))
		ws.emit('CB:status', statusNode({ offline: '2' }))
		expect(sendNode.mock.calls.map(([node]) => node.attrs.id)).toEqual(['first'])
		release()
		await settle()
		expect(sendNode.mock.calls.map(([node]) => node.attrs.id)).toEqual(['first', 'status-1'])
	})

	test.each([undefined, '1'])('reports ACK write failure (offline=%s) and accepts the next status', async offline => {
		const failure = new Error('write failed')
		sendNode.mockRejectedValueOnce(failure)
		ws.emit('CB:status', statusNode({ offline }))
		ws.emit('CB:status', statusNode({ offline, id: 'next' }))
		await settle()
		expect(onUnexpectedError).toHaveBeenCalledWith(failure, 'acking status stanza')
		expect(sendNode.mock.calls.map(([node]) => node.attrs.id)).toEqual(['status-1', 'next'])
	})
})

describe('offline queue recovery', () => {
	test.each([false, true])('drains queued nodes after processor failure, even if fallback ACK fails (%s)', async failAck => {
		let release
		sendNode.mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
		if (failAck) sendNode.mockRejectedValueOnce(new Error('fallback ACK failed'))
		ws.emit('CB:call', callNode('first'))
		// A malformed call throws before sending an ACK. The failure must refer to
		// this node, not the earlier node that started draining the queue.
		ws.emit('CB:call', { ...callNode('broken'), content: [] })
		ws.emit('CB:call', callNode('queued'))
		release()
		await settle()
		expect(sendNode.mock.calls.map(([node]) => node.attrs.id)).toEqual(['first', 'broken', 'queued'])
		expect(onUnexpectedError).toHaveBeenCalledWith(expect.any(Error), 'processing offline nodes')
		if (failAck) expect(onUnexpectedError).toHaveBeenCalledWith(expect.any(Error), 'acking failed offline node')
		ws.emit('CB:call', callNode('later'))
		await settle()
		expect(sendNode.mock.calls.map(([node]) => node.attrs.id)).toEqual(['first', 'broken', 'queued', 'later'])
	})
})
