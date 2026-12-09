const { EventEmitter } = require('events')
jest.mock('../Socket/newsletter', () => ({ makeNewsletterSocket: jest.fn() }))
const { makeNewsletterSocket } = require('../Socket/newsletter')
const { makeMessagesRecvSocket } = require('../Socket/messages-recv')
const { makeLibSignalRepository } = require('../Signal/libsignal')
const { initAuthCreds, makeCacheableSignalKeyStore } = require('../Utils/auth-utils')
const { Curve, generateSignalPubKey } = require('../Utils/crypto')
const { encodeBigEndian, writeRandomPadMax16 } = require('../Utils/generics')
const { proto } = require('../../WAProto')

const logger = Object.fromEntries(['trace', 'debug', 'info', 'warn', 'error'].map(k => [k, jest.fn()]))
logger.child = () => logger
const settle = async () => { for (let i = 0; i < 4; i++) await new Promise(r => setImmediate(r)) }
const makeUser = (jid, lid) => {
	const data = {}
	const raw = {
		get: jest.fn(async (type, ids) => Object.fromEntries(ids.filter(id => data[type]?.[id] != null).map(id => [id, data[type][id]]))),
		set: jest.fn(async patch => { for (const type of Object.keys(patch)) Object.assign(data[type] ||= {}, patch[type]) })
	}
	const keys = makeCacheableSignalKeyStore(raw, logger)
	keys.transaction = work => work()
	const creds = { ...initAuthCreds(), me: { id: jid, lid } }
	const authState = { creds, keys }
	return { jid, data, raw, authState, repository: makeLibSignalRepository(authState) }
}
const bundleFor = async (user, id = 2) => {
	const key = Curve.generateKeyPair()
	await user.authState.keys.set({ 'pre-key': { [id]: key } })
	const { creds } = user.authState
	return {
		registrationId: creds.registrationId,
		identityKey: generateSignalPubKey(creds.signedIdentityKey.public),
		signedPreKey: { keyId: creds.signedPreKey.keyId, publicKey: generateSignalPubKey(creds.signedPreKey.keyPair.public), signature: creds.signedPreKey.signature },
		preKey: { keyId: id, publicKey: generateSignalPubKey(key.public) }
	}
}
const queryResult = (jid, b) => ({ tag: 'iq', attrs: { type: 'result' }, content: [{
	tag: 'list', attrs: {}, content: [{ tag: 'user', attrs: { jid }, content: [
		{ tag: 'registration', attrs: {}, content: encodeBigEndian(b.registrationId) },
		{ tag: 'identity', attrs: {}, content: b.identityKey.slice(1) },
		...['skey', 'key'].map(tag => {
			const k = tag === 'skey' ? b.signedPreKey : b.preKey
			return { tag, attrs: {}, content: [
				{ tag: 'id', attrs: {}, content: encodeBigEndian(k.keyId, 3) },
				{ tag: 'value', attrs: {}, content: k.publicKey.slice(1) },
				...(k.signature ? [{ tag: 'signature', attrs: {}, content: k.signature }] : [])
			] }
		})
	] }]
}] })

let a, b, lower, socket
beforeEach(async () => {
	jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
	jest.spyOn(console, 'warn').mockImplementation(() => {}) // libsignal's expected session rotation notice
	jest.spyOn(console, 'info').mockImplementation(() => {}) // do not print synthetic session key material
	a = makeUser('999000001:1@lid', '999000001:1@lid')
	b = makeUser('999000002:2@lid', '999000002:2@lid')
	const ev = new EventEmitter(), ws = new EventEmitter()
	ev.buffer = jest.fn(); ev.flush = jest.fn(); ws.isOpen = true
	lower = {
		ev, ws, authState: a.authState, signalRepository: a.repository,
		query: jest.fn().mockResolvedValue(queryResult(b.jid, await bundleFor(b))),
		sendNode: jest.fn(), upsertMessage: jest.fn(), onUnexpectedError: jest.fn(),
		processingMutex: { mutex: work => work() }
	}
	makeNewsletterSocket.mockReturnValueOnce(lower)
	socket = makeMessagesRecvSocket({ logger, shouldIgnoreJid: () => false, maxMsgRetryCount: 0 })
})
afterEach(() => {
	lower.ev.emit('connection.update', { connection: 'close' })
	jest.clearAllTimers(); jest.useRealTimers(); jest.restoreAllMocks()
})

test('repair query forwards its 5s limit and stores a usable session for the exact device', async () => {
	await socket.assertSessions([b.jid], true, undefined, 5000)
	expect(lower.query).toHaveBeenCalledWith(expect.objectContaining({ attrs: expect.objectContaining({ xmlns: 'encrypt' }) }), 5000)
	expect(lower.query.mock.calls[0][0].content[0].content[0].attrs.jid).toBe(b.jid)
	const encrypted = await a.repository.encryptMessage({ jid: b.jid, data: Buffer.from('synthetic reply') })
	expect(encrypted.type).toBe('pkmsg')
	await expect(b.repository.decryptMessage({ jid: a.jid, type: encrypted.type, ciphertext: encrypted.ciphertext })).resolves.toEqual(Buffer.from('synthetic reply'))
})

test('ordinary assertSessions retains its default timeout and reuses an existing session', async () => {
	await socket.assertSessions([b.jid], true)
	expect(lower.query.mock.calls[0][1]).toBeUndefined()
	await socket.assertSessions([b.jid], false)
	expect(lower.query).toHaveBeenCalledTimes(1)
})

test('forced refresh keeps the earlier receiving session usable for a delayed message', async () => {
	await b.repository.injectE2ESession({ jid: a.jid, session: await bundleFor(a) })
	const first = await b.repository.encryptMessage({ jid: a.jid, data: Buffer.from('first') })
	await a.repository.decryptMessage({ jid: b.jid, type: first.type, ciphertext: first.ciphertext })
	const delayed = await b.repository.encryptMessage({ jid: a.jid, data: writeRandomPadMax16(proto.Message.encode({ conversation: 'delayed synthetic message' }).finish()) })
	// Force one recognized failure at the crypto boundary, then allow real decryption.
	const decrypt = jest.spyOn(a.repository, 'decryptMessage').mockRejectedValueOnce(new Error('No matching sessions found for message'))
	const stanza = { tag: 'status', attrs: { from: b.jid, id: 'delayed', t: '1794384000' }, content: [
		{ tag: 'enc', attrs: { type: delayed.type }, content: delayed.ciphertext }
	] }
	lower.ws.emit('CB:status', stanza)
	await settle()
	expect(lower.query).toHaveBeenCalledTimes(1)
	expect(lower.upsertMessage.mock.calls[0][0].messageStubType).toBe(proto.WebMessageInfo.StubType.CIPHERTEXT)
	lower.ws.emit('CB:status', stanza)
	await settle()
	expect(decrypt).toHaveBeenCalledTimes(2)
	expect(lower.upsertMessage.mock.calls[1][0].message.conversation).toBe('delayed synthetic message')
	expect(lower.query).toHaveBeenCalledTimes(1)
	expect(a.raw.set.mock.calls.flatMap(([p]) => Object.values(p.session || {}))).not.toContain(null)
})

test('real session persistence failure stays a KeyStoreError and cannot acknowledge the status', async () => {
	a.raw.set.mockRejectedValueOnce(new Error('synthetic disk failure'))
	jest.spyOn(a.repository, 'decryptMessage').mockRejectedValue(new Error('No session record'))
	lower.ws.emit('CB:status', { tag: 'status', attrs: { from: b.jid, id: 'persist', t: '1794384000' }, content: [
		{ tag: 'enc', attrs: { type: 'msg' }, content: Buffer.from('synthetic') }
	] })
	await settle()
	expect(lower.query).toHaveBeenCalledTimes(1)
	expect(lower.sendNode).not.toHaveBeenCalled()
	expect(lower.upsertMessage).not.toHaveBeenCalled()
	jest.advanceTimersByTime(2000)
	await settle()
	expect(lower.query).toHaveBeenCalledTimes(2)
	expect(lower.sendNode).toHaveBeenCalledTimes(1)
	expect(lower.upsertMessage).toHaveBeenCalledTimes(1)
})
