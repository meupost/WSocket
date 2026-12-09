const { createHmac } = require('crypto')
const tokens = require('../Utils/tc-token-utils')
const { processHistoryMessage } = require('../Utils/history')
const { proto } = require('../../WAProto')
const caches = require('../Utils/cache-utils').default

const PN = '551100000001@s.whatsapp.net'
const LID = '999000001@lid'
const NOW = 2000 * 604800 + 100
const tick = () => new Promise(resolve => setImmediate(resolve))
const makeStore = (initial = {}) => {
	const data = structuredClone(initial)
	return {
		data,
		get: jest.fn(async (type, ids) => Object.fromEntries(ids.filter(id => data[id]).map(id => [id, { ...data[id] }]))),
		set: jest.fn(async values => {
			for (const [id, value] of Object.entries(values['contacts-tc-token'] || {})) {
				if (value === null) delete data[id]
				else data[id] = { ...value }
			}
		})
	}
}
const notification = (timestamp = NOW, value = 'peer', extraAttrs = {}) => ({
	tag: 'notification',
	attrs: { from: PN, sender_lid: LID, type: 'privacy_token' },
	content: [
		{
			tag: 'tokens',
			attrs: {},
			content: [
				{
					tag: 'token',
					attrs: { type: 'trusted_contact', t: String(timestamp), ...extraAttrs },
					content: Buffer.from(value)
				}
			]
		}
	]
})
beforeEach(() => {
	jest.spyOn(Date, 'now').mockReturnValue(NOW * 1000)
	caches.lidCache.flushAll()
})
afterEach(() => jest.restoreAllMocks())

test('notification uses sender identity, not token child jid, and preserves issuance time', async () => {
	const keys = makeStore({
		[LID]: { token: Buffer.from('previous'), timestamp: String(NOW - 1), senderTimestamp: NOW - 10 }
	})
	await tokens.storeTcTokensFromIqResult({
		keys,
		result: notification(NOW, 'peer', { jid: '777:2@s.whatsapp.net' }),
		fallbackJid: PN,
		lid: LID
	})
	expect(Buffer.from(keys.data[LID].token).toString()).toBe('peer')
	expect(keys.data[LID].senderTimestamp).toBe(NOW - 10)
	expect(keys.data['777@s.whatsapp.net']).toBeUndefined()
})

test('history cannot replace newer received token or sender timestamp', async () => {
	const keys = makeStore({ [LID]: { token: Buffer.from('new'), timestamp: String(NOW), senderTimestamp: NOW } })
	processHistoryMessage(
		{
			syncType: proto.HistorySync.HistorySyncType.RECENT,
			conversations: [
				{
					id: PN,
					lidJid: LID,
					tcToken: Buffer.from('old'),
					tcTokenTimestamp: NOW - 100,
					tcTokenSenderTimestamp: NOW - 100,
					messages: []
				}
			]
		},
		{ keys }
	)
	await tick()
	expect(Buffer.from(keys.data[LID].token).toString()).toBe('new')
	expect(keys.data[LID].senderTimestamp).toBe(NOW)
})

test('expired token cleanup preserves issuance without requiring remove()', async () => {
	const keys = makeStore({
		[LID]: { token: Buffer.from('old'), timestamp: String(NOW - 40 * 86400), senderTimestamp: NOW }
	})
	expect(await tokens.buildTcTokenFromJid({ authState: { keys }, jid: LID })).toBeUndefined()
	expect(keys.data[LID]).toEqual({ token: Buffer.alloc(0), senderTimestamp: NOW })
})

test('uses and migrates legacy PN token when a LID mapping becomes available', async () => {
	const keys = makeStore({ [PN]: { token: Buffer.from('peer'), timestamp: String(NOW), senderTimestamp: NOW - 10 } })
	caches.lidCache.set(PN, LID)
	const nodes = await tokens.buildTcTokenFromJid({ authState: { keys }, jid: PN })
	expect(Buffer.from(nodes[0].content).toString()).toBe('peer')
	expect(keys.data[LID].senderTimestamp).toBe(NOW - 10)
	expect(keys.data[PN]).toBeUndefined()
	expect(await tokens.buildTcTokenFromJid({ authState: { keys }, jid: LID })).toEqual(nodes)
})

test.each(['', 'garbage', '123junk', 'Infinity', '-1', '0'])('rejects invalid incoming timestamp %s', async t => {
	const keys = makeStore()
	await tokens.storeTcTokensFromIqResult({ keys, result: notification(t), fallbackJid: PN })
	expect(keys.data).toEqual({})
})

test('concurrent received token and issuance updates preserve both fields', async () => {
	const keys = makeStore()
	await Promise.all([
		tokens.mergeTcToken({ keys, jid: LID, token: Buffer.from('new'), timestamp: NOW }),
		tokens.mergeTcToken({ keys, jid: LID, senderTimestamp: NOW }),
		tokens.mergeTcToken({ keys, jid: LID, token: Buffer.from('old'), timestamp: NOW - 10 })
	])
	expect(keys.data[LID]).toEqual({ token: Buffer.from('new'), timestamp: String(NOW), senderTimestamp: NOW })
})

test('first issuance persists even with no received token; concurrent and later sends deduplicate', async () => {
	const keys = makeStore()
	const issue = jest.fn(async () => {
		await tick()
		return { tag: 'iq', attrs: { type: 'result' } }
	})
	await Promise.all(Array.from({ length: 3 }, () => tokens.issueTcTokenIfNeeded({ keys, jid: LID, issue })))
	expect(issue).toHaveBeenCalledTimes(1)
	expect(keys.data[LID]).toEqual({ token: Buffer.alloc(0), senderTimestamp: NOW })
	await tokens.issueTcTokenIfNeeded({ keys, jid: LID, issue })
	expect(issue).toHaveBeenCalledTimes(1)
})

test('failed issuance is not recorded and can be tried after another send', async () => {
	const keys = makeStore()
	const issue = jest.fn().mockRejectedValueOnce(new Error('network')).mockResolvedValue({ tag: 'iq', attrs: {} })
	await expect(tokens.issueTcTokenIfNeeded({ keys, jid: LID, issue })).rejects.toThrow('network')
	expect(keys.data[LID]).toBeUndefined()
	await tokens.issueTcTokenIfNeeded({ keys, jid: LID, issue })
	expect(issue).toHaveBeenCalledTimes(2)
})

test('receiver timestamp never suppresses due sender issuance, and IQ echo does not replace peer token', async () => {
	const keys = makeStore({
		[LID]: { token: Buffer.from('peer'), timestamp: String(NOW), senderTimestamp: NOW - 604800 }
	})
	const issue = jest.fn(async () => notification(NOW + 1, 'echo'))
	await tokens.issueTcTokenIfNeeded({ keys, jid: LID, issue })
	expect(issue).toHaveBeenCalledTimes(1)
	expect(Buffer.from(keys.data[LID].token).toString()).toBe('peer')
	expect(keys.data[LID].senderTimestamp).toBe(NOW)
})

test('account stores do not share issuance suppression', async () => {
	const issue = jest.fn(async () => undefined)
	await Promise.all([makeStore(), makeStore()].map(keys => tokens.issueTcTokenIfNeeded({ keys, jid: LID, issue })))
	expect(issue).toHaveBeenCalledTimes(2)
})

test('PN and LID issuance share one in-flight request when mapping is known', async () => {
	const keys = makeStore()
	caches.lidCache.set(PN, LID)
	const issue = jest.fn(async () => {
		await tick()
	})
	await Promise.all([PN, LID].map(jid => tokens.issueTcTokenIfNeeded({ keys, jid, issue })))
	expect(issue).toHaveBeenCalledTimes(1)
	expect(Object.keys(keys.data)).toEqual([LID])
})

test('notification received while issuance IQ is pending survives its completion', async () => {
	const keys = makeStore()
	let release
	const pending = tokens.issueTcTokenIfNeeded({
		keys,
		jid: LID,
		issue: () =>
			new Promise(resolve => {
				release = resolve
			})
	})
	await tick()
	await tokens.mergeTcToken({ keys, jid: LID, token: Buffer.from('arrived-during-iq'), timestamp: NOW })
	release()
	await pending
	expect(keys.data[LID]).toEqual({
		token: Buffer.from('arrived-during-iq'),
		timestamp: String(NOW),
		senderTimestamp: NOW
	})
})

test('cstoken requires a real recipient LID and normalizes its device suffix', () => {
	const salt = Buffer.from('test-salt')
	expect(() => tokens.computeCsToken(salt, PN)).toThrow()
	const expected = createHmac('sha256', salt).update(LID).digest()
	expect(Buffer.from(tokens.computeCsToken(salt, '999000001:4@lid'))).toEqual(expected)
})

test('expiration and issuance retain the bucket boundary semantics', () => {
	const cutoff = 1997 * 604800
	expect(tokens.isTcTokenExpired(cutoff)).toBe(false)
	expect(tokens.isTcTokenExpired(cutoff - 1)).toBe(true)
	expect(tokens.shouldSendNewTcToken(NOW)).toBe(false)
	expect(tokens.shouldSendNewTcToken(NOW - 604800)).toBe(true)
})
