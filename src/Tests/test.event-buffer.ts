import { proto } from '../../WAProto'
import { WAMessageStatus } from '../Types'
import { generateMessageID, makeEventBuffer } from '../Utils'
import logger from '../Utils/logger'
import { randomJid } from './utils'

// Event consolidation is disabled in this library to bound memory use:
// events are delivered as soon as they are emitted, even while buffering.
describe('Event Buffer Tests', () => {
	let ev: ReturnType<typeof makeEventBuffer>
	beforeEach(() => {
		ev = makeEventBuffer(logger.child({}))
	})

	const message = (): proto.IWebMessageInfo => ({
		key: { remoteJid: randomJid(), id: generateMessageID(), fromMe: false },
		message: { conversation: 'Test' }
	})

	it('should deliver bufferable events immediately and in order while buffering', () => {
		const chatId = randomJid()
		const received: string[] = []
		ev.on('chats.upsert', () => received.push('chats.upsert'))
		ev.on('chats.update', () => received.push('chats.update'))
		ev.on('messages.upsert', () => received.push('messages.upsert'))

		ev.buffer()
		ev.emit('chats.upsert', [{ id: chatId, conversationTimestamp: 123, unreadCount: 1 }])
		ev.emit('chats.update', [{ id: chatId, conversationTimestamp: 124, unreadCount: 1 }])
		ev.emit('messages.upsert', { messages: [proto.WebMessageInfo.fromObject(message())], type: 'notify' })

		expect(received).toEqual(['chats.upsert', 'chats.update', 'messages.upsert'])
		ev.flush()
		expect(received).toHaveLength(3)
	})

	it('should not merge repeated updates of the same message', () => {
		const { key } = message()
		const statuses: number[] = []
		ev.on('messages.update', updates => statuses.push(...updates.map(u => u.update.status!)))

		ev.buffer()
		ev.emit('messages.update', [{ key, update: { status: WAMessageStatus.DELIVERY_ACK } }])
		ev.emit('messages.update', [{ key, update: { status: WAMessageStatus.READ } }])
		ev.flush()

		expect(statuses).toEqual([WAMessageStatus.DELIVERY_ACK, WAMessageStatus.READ])
	})

	it('should only report a flush when the outermost buffer ends', () => {
		expect(ev.flush()).toBe(false)
		expect(ev.isBuffering()).toBe(false)

		ev.buffer()
		ev.buffer()
		expect(ev.isBuffering()).toBe(true)
		expect(ev.flush()).toBe(false)
		expect(ev.isBuffering()).toBe(true)
		expect(ev.flush()).toBe(true)
		expect(ev.isBuffering()).toBe(false)
	})

	it('should force a flush with buffers still open', () => {
		ev.buffer()
		ev.buffer()

		expect(ev.flush(true)).toBe(true)
	})

	it('should buffer around a function and flush even when it fails', async () => {
		const states: boolean[] = []
		const work = ev.createBufferedFunction(async (fail: boolean) => {
			states.push(ev.isBuffering())
			if (fail) {
				throw new Error('work failed')
			}

			return 'done'
		})

		await expect(work(false)).resolves.toBe('done')
		await expect(work(true)).rejects.toThrow('work failed')

		expect(states).toEqual([true, true])
		expect(ev.isBuffering()).toBe(false)
	})

	it('should hand every event to process() handlers until they unsubscribe', () => {
		const maps: object[] = []
		const unsubscribe = ev.process(map => {
			maps.push(map)
		})

		ev.emit('connection.update', { connection: 'open' })
		ev.emit('chats.delete', ['1@s.whatsapp.net'])
		unsubscribe()
		ev.emit('chats.delete', ['2@s.whatsapp.net'])

		expect(maps).toEqual([{ 'connection.update': { connection: 'open' } }, { 'chats.delete': ['1@s.whatsapp.net'] }])
	})
})
