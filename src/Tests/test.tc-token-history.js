const { deflateSync } = require('zlib')
const { proto } = require('../../WAProto')
jest.mock('../Utils/messages-media', () => ({
	downloadContentFromMessage: jest.fn()
}))
const { downloadContentFromMessage } = require('../Utils/messages-media')
const { downloadAndProcessHistorySyncNotification } = require('../Utils/history')
const settle = () => new Promise(resolve => setImmediate(resolve))

test('history download waits for sender-only token persistence', async () => {
	const buffer = deflateSync(
		proto.HistorySync.encode({
			syncType: proto.HistorySync.HistorySyncType.RECENT,
			conversations: [{ id: '990000001@lid', tcTokenSenderTimestamp: 1800000000, messages: [] }]
		}).finish()
	)
	downloadContentFromMessage.mockResolvedValue(
		(async function* () {
			yield buffer
		})()
	)
	let release, started
	const writeStarted = new Promise(resolve => {
		started = resolve
	})
	const keys = {
		get: async () => ({}),
		set: jest.fn(() => {
			started()
			return new Promise(resolve => {
				release = resolve
			})
		})
	}
	let finished = false
	const work = downloadAndProcessHistorySyncNotification({}, {}, { keys }).then(result => {
		finished = true
		return result
	})
	await writeStarted
	await settle()
	expect(finished).toBe(false)
	expect(keys.set).toHaveBeenCalledWith({
		'contacts-tc-token': { '990000001@lid': { token: Buffer.alloc(0), senderTimestamp: 1800000000 } }
	})
	release()
	await expect(work).resolves.toHaveProperty('chats')
})
