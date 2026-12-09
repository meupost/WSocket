import { BufferedEventData, Chat, ChatMutation, ChatUpdate, Contact, InitialAppStateSyncOptions } from '../Types'
import { unixTimestampSeconds } from '../Utils'
import { processSyncAction } from '../Utils/chat-utils'
import logger from '../Utils/logger'
import { randomJid } from './utils'

type EmittedEvent = [string, unknown]

const archiveMutation = (jid: string, archived: boolean, lastMessageTimestamp: number): ChatMutation => ({
	index: ['archive', jid],
	syncAction: {
		value: {
			archiveChatAction: { archived, messageRange: { lastMessageTimestamp } }
		}
	}
})

const markReadMutation = (jid: string, read: boolean): ChatMutation => ({
	index: ['markChatAsRead', jid],
	syncAction: { value: { markChatAsReadAction: { read, messageRange: {} } } }
})

const process = (mutations: ChatMutation[], me: Contact, initialSync?: InitialAppStateSyncOptions) => {
	const emitted: EmittedEvent[] = []
	const ev = { emit: (event: string, data: unknown) => emitted.push([event, data]) }
	for (const mutation of mutations) {
		processSyncAction(mutation, ev as never, me, initialSync, logger)
	}

	return emitted.filter(([event]) => event === 'chats.update').map(([, data]) => (data as ChatUpdate[])[0])
}

// buffered data seen by a conditional update while the initial sync is buffered
const bufferedWithChat = (chat: Chat) =>
	({ historySets: { chats: { [chat.id]: chat } }, chatUpserts: {} }) as unknown as BufferedEventData

describe('App State Sync Tests', () => {
	const me: Contact = { id: randomJid() }

	// case when initial sync is off
	it('should emit the latest archive state without conditions', () => {
		const jid = randomJid()
		const now = unixTimestampSeconds()

		const updates = process([archiveMutation(jid, true, now), archiveMutation(jid, false, now + 1)], me)

		expect(updates).toHaveLength(2)
		expect(updates.map(u => u.archived)).toEqual([true, false])
		expect(updates.every(u => u.id === jid && u.conditional === undefined)).toBe(true)
	})

	// case when initial sync is on and unarchiveChats = true
	it('should apply an archive only if no newer message arrived in the chat', () => {
		const jid = randomJid()
		const now = unixTimestampSeconds()
		const chat: Chat = { id: jid, lastMessageRecvTimestamp: now }
		const initialSync: InitialAppStateSyncOptions = { accountSettings: { unarchiveChats: true } }

		const [stale] = process([archiveMutation(jid, true, now - 1)], me, initialSync)
		const [current] = process([archiveMutation(jid, true, now + 10)], me, initialSync)

		expect(stale.archived).toBe(true)
		expect(stale.conditional!(bufferedWithChat(chat))).toBe(false)
		expect(current.conditional!(bufferedWithChat(chat))).toBe(true)
	})

	// case when initial sync is on and unarchiveChats = false
	it('should keep the archive regardless of newer messages when unarchiveChats is off', () => {
		const jid = randomJid()
		const now = unixTimestampSeconds()
		const chat: Chat = { id: jid, lastMessageRecvTimestamp: now }

		const [update] = process([archiveMutation(jid, true, now - 10)], me, { accountSettings: { unarchiveChats: false } })

		expect(update.archived).toBe(true)
		expect(update.conditional!(bufferedWithChat(chat))).toBe(true)
	})

	it('should wait for the chat before deciding a conditional update', () => {
		const jid = randomJid()
		const [update] = process([archiveMutation(jid, true, unixTimestampSeconds())], me, {
			accountSettings: { unarchiveChats: true }
		})

		expect(update.conditional!(bufferedWithChat({ id: randomJid() }))).toBeUndefined()
	})

	it('should map read marks to unread counters', () => {
		const jid = randomJid()

		const [read, unread] = process([markReadMutation(jid, true), markReadMutation(jid, false)], me)
		const [initialRead] = process([markReadMutation(jid, true)], me, { accountSettings: { unarchiveChats: false } })

		expect(read.unreadCount).toBe(0)
		expect(unread.unreadCount).toBe(-1)
		// during the initial sync a chat is read by default, so a read mark changes nothing
		expect(initialRead.unreadCount).toBeNull()
	})

	it('should emit mute and unmute updates', () => {
		const jid = randomJid()
		const muteEndTimestamp = unixTimestampSeconds() + 3600
		const mute = (muted: boolean): ChatMutation => ({
			index: ['mute', jid],
			syncAction: { value: { muteAction: { muted, muteEndTimestamp } } }
		})

		const [muted, unmuted] = process([mute(true), mute(false)], me)

		expect(muted.muteEndTime).toBe(muteEndTimestamp)
		expect(unmuted.muteEndTime).toBeNull()
	})
})
