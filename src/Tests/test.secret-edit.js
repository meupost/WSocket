const { randomBytes } = require('crypto')
const { proto } = require('../../WAProto')
const { aesEncryptGCM, hmacSign } = require('../Utils/crypto')
const processMessage = require('../Utils/process-message').default

const ME = { id: '5500000000001@s.whatsapp.net', lid: '100000000001@lid' }
const EDITOR = '200000000002@lid'
const ORIGINAL_ID = 'ORIGINAL-MSG-1'

const encryptEdit = (messageSecret, editorJid, inner) => {
	const info = Buffer.concat([
		Buffer.from(ORIGINAL_ID),
		Buffer.from(editorJid),
		Buffer.from(editorJid),
		Buffer.from('Message Edit'),
		new Uint8Array([1])
	])
	const key = hmacSign(info, hmacSign(messageSecret, new Uint8Array(32), 'sha256'), 'sha256')
	const encIv = randomBytes(12)
	const encPayload = aesEncryptGCM(proto.Message.encode(inner).finish(), key, encIv, new Uint8Array(0))
	return { encIv, encPayload }
}

const editedText = (targetId = ORIGINAL_ID) => ({
	protocolMessage: {
		key: { id: targetId },
		type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT,
		editedMessage: { conversation: 'edited' }
	}
})

const editMessage = (secretOnEdit, encrypted) => ({
	key: { remoteJid: EDITOR, fromMe: false, id: 'EDIT-1' },
	messageTimestamp: 1,
	message: {
		messageContextInfo: secretOnEdit ? { messageSecret: secretOnEdit } : undefined,
		secretEncryptedMessage: {
			targetMessageKey: { remoteJid: EDITOR, fromMe: true, id: ORIGINAL_ID },
			secretEncType: proto.Message.SecretEncryptedMessage.SecretEncType.MESSAGE_EDIT,
			...encrypted
		}
	}
})

const run = async (message, originalSecret) => {
	const ev = { emit: jest.fn() }
	const creds = { me: ME, accountSettings: {}, processedHistoryMessages: [] }
	const getMessage = jest.fn(async () =>
		originalSecret ? { conversation: 'original', messageContextInfo: { messageSecret: originalSecret } } : undefined
	)
	await processMessage(
		message,
		{ shouldProcessHistoryMsg: false, creds, keyStore: {}, ev, options: {}, getMessage },
		false,
		{ creds, keys: {} }
	)
	return ev.emit.mock.calls.filter(([name]) => name === 'messages.update').map(([, updates]) => updates[0])
}

describe('secretEncryptedMessage edits', () => {
	it('decrypts an edit with the original message secret', async () => {
		const secret = randomBytes(32)
		const [update] = await run(editMessage(undefined, encryptEdit(secret, EDITOR, editedText())), secret)

		expect(update.key).toMatchObject({ id: ORIGINAL_ID, remoteJid: EDITOR, fromMe: false })
		expect(update.update.message.editedMessage.message.conversation).toBe('edited')
	})

	it('ignores a secret carried by the edit itself', async () => {
		const forgedSecret = randomBytes(32)
		const updates = await run(editMessage(forgedSecret, encryptEdit(forgedSecret, EDITOR, editedText())), undefined)

		expect(updates).toHaveLength(0)
	})

	it('does not decrypt with a forged secret when the original secret is known', async () => {
		const forgedSecret = randomBytes(32)
		const updates = await run(
			editMessage(forgedSecret, encryptEdit(forgedSecret, EDITOR, editedText())),
			randomBytes(32)
		)

		expect(updates).toHaveLength(0)
	})

	it('ignores a decrypted edit that targets another message', async () => {
		const secret = randomBytes(32)
		const updates = await run(editMessage(undefined, encryptEdit(secret, EDITOR, editedText('OTHER-MSG'))), secret)

		expect(updates).toHaveLength(0)
	})
})
