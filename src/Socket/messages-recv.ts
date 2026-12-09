import NodeCache from '@cacheable/node-cache'
import { Boom } from '@hapi/boom'
import { randomBytes } from 'crypto'
import Long = require('long')
import { proto } from '../../WAProto'
import { DEFAULT_CACHE_TTLS, KEY_BUNDLE_TYPE, MIN_PREKEY_COUNT } from '../Defaults'
import {
	MessageReceiptType,
	MessageRelayOptions,
	MessageUserReceipt,
	SocketConfig,
	WACallEvent,
	WAMessageKey,
	WAMessageStatus,
	WAMessageStubType,
	WAPatchName,
	PresenceData,
	WAPresence,
	WAMessage
} from '../Types'
import {
	aesDecryptCTR,
	aesEncryptGCM,
	cleanMessage,
	Curve,
	decodeMediaRetryNode,
	decodeMessageNode,
	decryptMessageNode,
	delay,
	isKeyStoreError,
	derivePairingCodeKey,
	encodeBigEndian,
	encodeSignedDeviceIdentity,
	extractE2ESessionFromRetryReceipt,
	getCallStatusFromNode,
	getHistoryMsg,
	getNextPreKeys,
	getStatusFromReceiptType,
	hkdf,
	MISSING_KEYS_ERROR_TEXT,
	NACK_REASONS,
	NO_MESSAGE_FOUND_ERROR_TEXT,
	unixTimestampSeconds,
	xmppPreKey,
	xmppSignedPreKey,
	SERVER_ERROR_CODES,
	generateMessageIDV2,
	ACCOUNT_RESTRICTED_TEXT
} from '../Utils'
import { makeMutex } from '../Utils/make-mutex'
import {
	areJidsSameUser,
	BinaryNode,
	getAllBinaryNodeChildren,
	getBinaryNodeChild,
	getBinaryNodeChildBuffer,
	getBinaryNodeChildren,
	getBinaryNodeChildString,
	isJidGroup,
	isJidStatusBroadcast,
	isJidUser,
	isLidUser,
	jidDecode,
	jidNormalizedUser,
	S_WHATSAPP_NET
} from '../WABinary'
import { extractGroupMetadata } from './groups'
import { makeMessagesSocket } from './messages-send'
import caches from '../Utils/cache-utils'
import { storeTcTokensFromIqResult } from '../Utils/tc-token-utils'

export const makeMessagesRecvSocket = (config: SocketConfig) => {
	const { logger, retryRequestDelayMs, maxMsgRetryCount, getMessage, shouldIgnoreJid } = config
	const sock = makeMessagesSocket(config)
	const {
		ev,
		authState,
		ws,
		processingMutex,
		signalRepository,
		query,
		upsertMessage,
		resyncAppState,
		onUnexpectedError,
		assertSessions,
		sendNode,
		relayMessage,
		sendReceipt,
		uploadPreKeys,
		sendPeerDataOperationMessage,
		cacheControl,
		getLid,
		devicesCache,
		fetchAccountReachoutTimelock,
		fetchNewChatMessageCap
	} = sock

	/** this mutex ensures that each retryRequest will wait for the previous one to finish */
	const retryMutex = makeMutex()

	// Inspired by renatoiub/Hineken 2afbf7e, but scoped to this socket and exact
	// Signal peer/device. Refresh via SessionBuilder, which archives old sessions;
	// never delete the record before a network request (late messages still need it).
	const sessionRepairCooldown = new Map<string, number>()
	const sessionRepairsInFlight = new Set<string>()
	let sessionRepairClosed = false
	const repairSessions = async (peers: string[]) => {
		for (const peer of peers) {
			if (sessionRepairClosed || !ws.isOpen) return
			if (!isJidUser(peer) && !isLidUser(peer)) continue
			const now = Date.now()
			if (sessionRepairsInFlight.has(peer) || (sessionRepairCooldown.get(peer) || 0) > now) continue
			for (const [key, expires] of sessionRepairCooldown) {
				if (expires <= now) sessionRepairCooldown.delete(key)
			}
			// Do not evict a live cooldown: a flood of distinct peers must not let
			// an earlier peer immediately rotate again. No timer or global cache.
			if (sessionRepairCooldown.size >= 5000) continue
			sessionRepairCooldown.set(peer, now + 60_000)
			sessionRepairsInFlight.add(peer)
			try {
				// The decoder already chose the PN/LID and device used by Signal.
				// Re-resolving getLid here could repair a different record.
				await assertSessions([peer], true, undefined, 5_000)
				logger.debug('session repair: fresh peer session requested')
			} catch (error) {
				if (isKeyStoreError(error)) {
					// Existing bounded key-store retry must persist before ACK.
					// Do not suppress that retry with a successful-repair cooldown.
					sessionRepairCooldown.delete(peer)
					throw error
				}
				// Retain the existing ACK/stub/retry policy on query failure.
				// No exception content or peer identifier goes into this log.
				logger.warn('session repair: refresh failed; keeping the existing session and retry policy')
			} finally {
				sessionRepairsInFlight.delete(peer)
			}
		}
	}

	// TCTOKEN-PERSIST-1 (WorkZap): mensagem (decriptação) ou notificação (ex.: privacy_token, o próprio tctoken) que
	// esbarrou no store de chaves antes de qualquer confirmação. Fica SEM ack (o servidor continua responsável por ela) e
	// é reprocessada aqui com espera crescente enquanto o socket estiver aberto. Se as tentativas acabarem, segue sem ack:
	// o servidor reentrega na próxima conexão.
	const KEY_STORE_RETRY_DELAYS_MS = [2_000, 4_000, 8_000, 16_000, 30_000, 60_000]
	const KEY_STORE_MAX_ATTEMPTS = 10
	const keyStoreRetries = new Map<string, { attempt: number; timer?: ReturnType<typeof setTimeout> }>()
	const keyStoreRetryKey = ({ tag, attrs }: BinaryNode) => `${tag}|${attrs.from}|${attrs.participant || ''}|${attrs.id}`

	// reentrega do servidor (ou a própria nova tentativa) substitui a tentativa agendada do mesmo nó
	const cancelPendingKeyStoreRetry = (node: BinaryNode) => {
		const pending = keyStoreRetries.get(keyStoreRetryKey(node))
		if (pending?.timer) {
			clearTimeout(pending.timer)
			pending.timer = undefined
		}
	}

	const scheduleKeyStoreRetry = (
		node: BinaryNode,
		error: unknown,
		exec: (node: BinaryNode) => Promise<void>,
		identifier: string
	) => {
		const key = keyStoreRetryKey(node)
		const entry = keyStoreRetries.get(key) || { attempt: 0 }
		entry.attempt += 1
		if (entry.attempt > KEY_STORE_MAX_ATTEMPTS || !ws.isOpen) {
			keyStoreRetries.delete(key)
			logger.error(
				{ tag: node.tag, id: node.attrs.id, attempts: entry.attempt - 1, op: (error as any)?.op },
				'key store unavailable; node left unacked for server redelivery'
			)
			return
		}

		const delayMs = KEY_STORE_RETRY_DELAYS_MS[Math.min(entry.attempt, KEY_STORE_RETRY_DELAYS_MS.length) - 1]
		logger.warn(
			{ tag: node.tag, id: node.attrs.id, attempt: entry.attempt, delayMs, op: (error as any)?.op },
			'key store failed before ack; node left unacked, retrying'
		)
		entry.timer = setTimeout(() => {
			entry.timer = undefined
			if (!ws.isOpen) {
				keyStoreRetries.delete(key)
				return
			}

			processNodeWithBuffer(node, identifier, exec)
		}, delayMs)
		keyStoreRetries.set(key, entry)
	}

	const clearKeyStoreRetries = () => {
		for (const { timer } of keyStoreRetries.values()) {
			if (timer) clearTimeout(timer)
		}

		keyStoreRetries.clear()
	}

	const msgRetryCache = caches.msgRetryCache
	const callOfferCache = config.callOfferCache || caches.callOfferCache
	const placeholderResendCache = config.placeholderResendCache || caches.callOfferCache

	const pendingPhoneRequests = new Map<string, ReturnType<typeof setTimeout>>()

	const cancelPendingPhoneRequest = (id?: string | null) => {
		if (!id) return
		const timer = pendingPhoneRequests.get(id)
		if (!timer) return
		clearTimeout(timer)
		pendingPhoneRequests.delete(id)
	}

	let sendActiveReceipts = false

	const sendMessageAck = async ({ tag, attrs, content }: BinaryNode, errorCode?: number) => {
		const stanza: BinaryNode = {
			tag: 'ack',
			attrs: {
				id: attrs.id,
				to: attrs.from,
				class: tag
			}
		}

		if (errorCode) {
			stanza.attrs.error = errorCode.toString()
		}

		if (attrs.participant) {
			stanza.attrs.participant = attrs.participant
		}

		if (attrs.recipient) {
			stanza.attrs.recipient = attrs.recipient
		}

		if (
			!!attrs.type &&
			(tag !== 'message' || getBinaryNodeChild({ tag, attrs, content }, 'unavailable') || errorCode !== 0)
		) {
			stanza.attrs.type = attrs.type
		}

		if (tag === 'message' && getBinaryNodeChild({ tag, attrs, content }, 'unavailable')) {
			stanza.attrs.from = authState.creds.me!.id
		}

		logger.debug({ recv: { tag, attrs }, sent: stanza.attrs }, 'sent ack')
		await sendNode(stanza)
	}

	const rejectCall = async (callId: string, callFrom: string) => {
		const stanza: BinaryNode = {
			tag: 'call',
			attrs: {
				from: authState.creds.me!.id,
				to: callFrom
			},
			content: [
				{
					tag: 'reject',
					attrs: {
						'call-id': callId,
						'call-creator': callFrom,
						count: '0'
					},
					content: undefined
				}
			]
		}
		await query(stanza)
	}

	const sendRetryRequest = async (node: BinaryNode, forceIncludeKeys = false) => {
		const { fullMessage } = decodeMessageNode(node, authState.creds.me!.id, authState.creds.me!.lid || '')
		const { key: msgKey } = fullMessage
		const msgId = msgKey.id!

		const key = `${msgId}:${msgKey?.remoteJid}`
		let retryCount: number = Number(msgRetryCache.get(key)) || 0
		if (retryCount >= maxMsgRetryCount) {
			logger.debug({ retryCount, msgId }, 'reached retry limit, clearing')
			//msgRetryCache.del(key)
			return
		}

		retryCount += 1
		msgRetryCache.set(key, retryCount)

		// Segunda tentativa: o receipt com keys já foi. Pede a mesma mensagem ao celular e para.
		if (retryCount > 1) {
			logger.info({ msgId, retryCount }, 'requesting phone resend after key retry')
			if (ws.isOpen) {
				try {
					await requestPlaceholderResend(msgKey as WAMessageKey)
				} catch (error) {
					logger.warn({ error, msgId }, 'failed to request placeholder resend')
				}
			}
			return
		}

		const { account, signedPreKey, signedIdentityKey: identityKey } = authState.creds
		const deviceIdentity = encodeSignedDeviceIdentity(account!, true)
		await authState.keys.transaction(async () => {
			const receipt: BinaryNode = {
				tag: 'receipt',
				attrs: {
					id: msgId,
					type: 'retry',
					to: node.attrs.from
				},
				content: [
					{
						tag: 'retry',
						attrs: {
							count: retryCount.toString(),
							id: node.attrs.id,
							t: node.attrs.t,
							v: '1'
						}
					},
					{
						tag: 'registration',
						attrs: {},
						content: encodeBigEndian(authState.creds.registrationId)
					}
				]
			}

			if (node.attrs.recipient) {
				receipt.attrs.recipient = node.attrs.recipient
			}

			if (node.attrs.participant) {
				receipt.attrs.participant = node.attrs.participant
			}

			if (forceIncludeKeys || retryCount >= 1) {
				const { update, preKeys } = await getNextPreKeys(authState, 1)

				const [keyId] = Object.keys(preKeys)
				const key = preKeys[+keyId]

				const content = receipt.content! as BinaryNode[]
				content.push({
					tag: 'keys',
					attrs: {},
					content: [
						{ tag: 'type', attrs: {}, content: Buffer.from(KEY_BUNDLE_TYPE) },
						{ tag: 'identity', attrs: {}, content: identityKey.public },
						xmppPreKey(key, +keyId),
						xmppSignedPreKey(signedPreKey),
						{ tag: 'device-identity', attrs: {}, content: deviceIdentity }
					]
				})

				ev.emit('creds.update', update)
			}

			await sendNode(receipt)

			logger.info({ msgAttrs: node.attrs, retryCount }, 'sent retry receipt')
		})
	}

	const handleEncryptNotification = async (node: BinaryNode) => {
		const from = node.attrs.from
		if (from === S_WHATSAPP_NET) {
			const countChild = getBinaryNodeChild(node, 'count')
			const count = +countChild!.attrs.value
			const shouldUploadMorePreKeys = count < MIN_PREKEY_COUNT

			logger.debug({ count, shouldUploadMorePreKeys }, 'recv pre-key count')
			if (shouldUploadMorePreKeys) {
				await uploadPreKeys()
			}
		} else {
			const identityNode = getBinaryNodeChild(node, 'identity')
			if (identityNode) {
				logger.info({ jid: from }, 'identity changed')
				// not handling right now
				// signal will override new identity anyway
			} else {
				logger.info({ node }, 'unknown encrypt notification')
			}
		}
	}

	const handleGroupNotification = (participant: string, child: BinaryNode, msg: Partial<proto.IWebMessageInfo>) => {
		const participantJid = getBinaryNodeChild(child, 'participant')?.attrs?.jid || participant
		switch (child?.tag) {
			case 'create':
				const metadata = extractGroupMetadata(child)

				msg.messageStubType = WAMessageStubType.GROUP_CREATE
				msg.messageStubParameters = [metadata.subject]
				msg.key = { participant: metadata.owner }

				ev.emit('chats.upsert', [
					{
						id: metadata.id,
						name: metadata.subject,
						conversationTimestamp: metadata.creation
					}
				])
				ev.emit('groups.upsert', [
					{
						...metadata,
						author: participant
					}
				])
				break
			case 'ephemeral':
			case 'not_ephemeral':
				msg.message = {
					protocolMessage: {
						type: proto.Message.ProtocolMessage.Type.EPHEMERAL_SETTING,
						ephemeralExpiration: +(child.attrs.expiration || 0)
					}
				}
				break
			case 'modify':
				const oldNumber = getBinaryNodeChildren(child, 'participant').map(p => p.attrs.jid)
				msg.messageStubParameters = oldNumber || []
				msg.messageStubType = WAMessageStubType.GROUP_PARTICIPANT_CHANGE_NUMBER
				break
			case 'promote':
			case 'demote':
			case 'remove':
			case 'add':
			case 'leave':
				const stubType = `GROUP_PARTICIPANT_${child.tag.toUpperCase()}`
				msg.messageStubType = WAMessageStubType[stubType]

				const participants = getBinaryNodeChildren(child, 'participant').map(p => p.attrs.jid)
				const participantInfo = getBinaryNodeChildren(child, 'participant').map(p => ({
					jid: p.attrs.jid,
					phone_number: p.attrs.phone_number
				}))

				msg.participantInfo = participantInfo

				if (
					participants.length === 1 &&
					// if recv. "remove" message and sender removed themselves
					// mark as left
					areJidsSameUser(participants[0], participant) &&
					child.tag === 'remove'
				) {
					msg.messageStubType = WAMessageStubType.GROUP_PARTICIPANT_LEAVE
				}

				msg.messageStubParameters = participants
				break
			case 'subject':
				msg.messageStubType = WAMessageStubType.GROUP_CHANGE_SUBJECT
				msg.messageStubParameters = [child.attrs.subject]
				break
			case 'description':
				const description = getBinaryNodeChild(child, 'body')?.content?.toString()
				msg.messageStubType = WAMessageStubType.GROUP_CHANGE_DESCRIPTION
				msg.messageStubParameters = description ? [description] : undefined
				break
			case 'announcement':
			case 'not_announcement':
				msg.messageStubType = WAMessageStubType.GROUP_CHANGE_ANNOUNCE
				msg.messageStubParameters = [child.tag === 'announcement' ? 'on' : 'off']
				break
			case 'locked':
			case 'unlocked':
				msg.messageStubType = WAMessageStubType.GROUP_CHANGE_RESTRICT
				msg.messageStubParameters = [child.tag === 'locked' ? 'on' : 'off']
				break
			case 'invite':
				msg.messageStubType = WAMessageStubType.GROUP_CHANGE_INVITE_LINK
				msg.messageStubParameters = [child.attrs.code]
				break
			case 'member_add_mode':
				const addMode = child.content
				if (addMode) {
					msg.messageStubType = WAMessageStubType.GROUP_MEMBER_ADD_MODE
					msg.messageStubParameters = [addMode.toString()]
				}

				break
			case 'membership_approval_mode':
				const approvalMode = getBinaryNodeChild(child, 'group_join')
				if (approvalMode) {
					msg.messageStubType = WAMessageStubType.GROUP_MEMBERSHIP_JOIN_APPROVAL_MODE
					msg.messageStubParameters = [approvalMode.attrs.state]
				}

				break
			case 'created_membership_requests':
				msg.messageStubType = WAMessageStubType.GROUP_MEMBERSHIP_JOIN_APPROVAL_REQUEST_NON_ADMIN_ADD
				msg.messageStubParameters = [participantJid, 'created', child.attrs.request_method]
				break
			case 'revoked_membership_requests':
				const isDenied = areJidsSameUser(participantJid, participant)
				msg.messageStubType = WAMessageStubType.GROUP_MEMBERSHIP_JOIN_APPROVAL_REQUEST_NON_ADMIN_ADD
				msg.messageStubParameters = [participantJid, isDenied ? 'revoked' : 'rejected']
				break
			case 'suspended':
				msg.messageStubType = WAMessageStubType.GROUP_DEACTIVATED
				msg.messageStubParameters = ['suspended']
				break
			case 'unsuspended':
				msg.messageStubType = WAMessageStubType.GROUP_DEACTIVATED
				msg.messageStubParameters = ['unsuspended']
				break
			case 'delete':
				msg.messageStubType = WAMessageStubType.GROUP_DELETE
				msg.messageStubParameters = child.attrs.reason ? [child.attrs.reason] : []
				break
		}
	}

	const processNotification = async (node: BinaryNode) => {
		const result: Partial<proto.IWebMessageInfo> = {}
		const [child] = getAllBinaryNodeChildren(node)
		const nodeType = node.attrs.type
		const from = jidNormalizedUser(node.attrs.from)

		switch (nodeType) {
			case 'privacy_token':
				await handlePrivacyTokenNotification(node)
				break

			case 'newsletter':
				await handleNewsletterNotification(node)
				break
			case 'mex':
				await handleMexNewsletterNotification(node)
				break
			case 'w:gp2':
				handleGroupNotification(node.attrs.participant, child, result)
				break
			case 'mediaretry':
				const event = decodeMediaRetryNode(node)
				ev.emit('messages.media-update', [event])
				break
			case 'encrypt':
				await handleEncryptNotification(node)
				break
			case 'devices':
				const devices = getBinaryNodeChildren(child, 'device')
				const action = child.tag
				///fix old sessions on encript/decript message.
				if (action == 'remove') {
					for (const device of devices) {
						for (const key of ['jid', 'lid']) {
							const value = device.attrs[key]
							if (!value) continue
							if (authState.keys.remove) {
								const addrs = [value].map(jid => signalRepository.jidToSignalProtocolAddress(jid))
								await authState.keys.remove('session', addrs)
							}
							const normalized = jidNormalizedUser(value)
							devicesCache.del(normalized)
							devicesCache.del(`group-${normalized}`)
						}
					}
				}
				if (action == 'update') {
					const normalized = jidNormalizedUser(authState.creds.me?.lid)
					let lids: string | undefined = undefined
					if (!isLidUser(normalized)) {
						lids = await getLid(normalized)
					}
					devicesCache.del(normalized)
					devicesCache.del(`group-${normalized}`)
					if (lids) {
						devicesCache.del(lids)
						devicesCache.del(`group-${lids}`)
					}
				}
				if (action == 'add') {
					for (const device of devices) {
						for (const key of ['jid', 'lid']) {
							const value = device.attrs[key]
							if (!value) continue
							const normalized = jidNormalizedUser(value)
							devicesCache.del(normalized)
							devicesCache.del(`group-${normalized}`)
						}
					}
				}

				break
			case 'server_sync':
				const update = getBinaryNodeChild(node, 'collection')
				if (update) {
					const name = update.attrs.name as WAPatchName
					await resyncAppState([name], false)
				}

				break
			case 'picture':
				const setPicture = getBinaryNodeChild(node, 'set')
				const delPicture = getBinaryNodeChild(node, 'delete')

				ev.emit('contacts.update', [
					{
						id: jidNormalizedUser(node?.attrs?.from) || (setPicture || delPicture)?.attrs?.hash || '',
						imgUrl: setPicture ? 'changed' : 'removed'
					}
				])

				if (isJidGroup(from)) {
					const node = setPicture || delPicture
					result.messageStubType = WAMessageStubType.GROUP_CHANGE_ICON

					if (setPicture) {
						result.messageStubParameters = [setPicture.attrs.id]
					}

					result.participant = node?.attrs.author
					result.key = {
						...(result.key || {}),
						participant: setPicture?.attrs.author
					}
				}

				break
			case 'account_sync':
				if (child.tag === 'disappearing_mode') {
					const newDuration = +child.attrs.duration
					const timestamp = +child.attrs.t

					logger.info({ newDuration }, 'updated account disappearing mode')

					ev.emit('creds.update', {
						accountSettings: {
							...authState.creds.accountSettings,
							defaultDisappearingMode: {
								ephemeralExpiration: newDuration,
								ephemeralSettingTimestamp: timestamp
							}
						}
					})
				} else if (child.tag === 'blocklist') {
					const blocklists = getBinaryNodeChildren(child, 'item')

					for (const { attrs } of blocklists) {
						const blocklist = [attrs.jid]
						const type = attrs.action === 'block' ? 'add' : 'remove'
						ev.emit('blocklist.update', { blocklist, type })
					}
				}

				break
			case 'link_code_companion_reg':
				const linkCodeCompanionReg = getBinaryNodeChild(node, 'link_code_companion_reg')
				const ref = toRequiredBuffer(getBinaryNodeChildBuffer(linkCodeCompanionReg, 'link_code_pairing_ref'))
				const primaryIdentityPublicKey = toRequiredBuffer(
					getBinaryNodeChildBuffer(linkCodeCompanionReg, 'primary_identity_pub')
				)
				const primaryEphemeralPublicKeyWrapped = toRequiredBuffer(
					getBinaryNodeChildBuffer(linkCodeCompanionReg, 'link_code_pairing_wrapped_primary_ephemeral_pub')
				)
				const codePairingPublicKey = await decipherLinkPublicKey(primaryEphemeralPublicKeyWrapped)
				const companionSharedKey = Curve.sharedKey(
					authState.creds.pairingEphemeralKeyPair.private,
					codePairingPublicKey
				)
				const random = randomBytes(32)
				const linkCodeSalt = randomBytes(32)
				const linkCodePairingExpanded = await hkdf(companionSharedKey, 32, {
					salt: linkCodeSalt,
					info: 'link_code_pairing_key_bundle_encryption_key'
				})
				const encryptPayload = Buffer.concat([
					Buffer.from(authState.creds.signedIdentityKey.public),
					primaryIdentityPublicKey,
					random
				])
				const encryptIv = randomBytes(12)
				const encrypted = aesEncryptGCM(encryptPayload, linkCodePairingExpanded, encryptIv, Buffer.alloc(0))
				const encryptedPayload = Buffer.concat([linkCodeSalt, encryptIv, encrypted])
				const identitySharedKey = Curve.sharedKey(authState.creds.signedIdentityKey.private, primaryIdentityPublicKey)
				const identityPayload = Buffer.concat([companionSharedKey, identitySharedKey, random])
				authState.creds.advSecretKey = (await hkdf(identityPayload, 32, { info: 'adv_secret' })).toString('base64')
				await query({
					tag: 'iq',
					attrs: {
						to: S_WHATSAPP_NET,
						type: 'set',
						id: sock.generateMessageTag(),
						xmlns: 'md'
					},
					content: [
						{
							tag: 'link_code_companion_reg',
							attrs: {
								jid: authState.creds.me!.id,
								stage: 'companion_finish'
							},
							content: [
								{
									tag: 'link_code_pairing_wrapped_key_bundle',
									attrs: {},
									content: encryptedPayload
								},
								{
									tag: 'companion_identity_public',
									attrs: {},
									content: authState.creds.signedIdentityKey.public
								},
								{
									tag: 'link_code_pairing_ref',
									attrs: {},
									content: ref
								}
							]
						}
					]
				})
				authState.creds.registered = true
				ev.emit('creds.update', authState.creds)
				break
			case 'passkey_prologue_request': {
				const optsNode = getBinaryNodeChild(node, 'passkey_request_options')
				let publicKey: Uint8Array | Record<string, unknown> | undefined
				const content = optsNode?.content
				if (content instanceof Buffer || content instanceof Uint8Array) {
					publicKey = content
				} else if (typeof content === 'string') {
					try {
						publicKey = JSON.parse(content) as Record<string, unknown>
					} catch {
						publicKey = Buffer.from(content, 'utf-8')
					}
				}
				ev.emit('pair.passkey.request', { publicKey, raw: node })
				logger.info('passkey_prologue_request — use WhatsApp Web + extensão')
				break
			}
			case 'crsc_continuation': {
				const primaryNode = getBinaryNodeChild(node, 'primary_ephemeral_identity')
				ev.emit('pair.passkey.confirmation', { raw: node })
				logger.info({ hasPrimary: !!primaryNode }, 'passkey continuation (crsc_continuation)')
				break
			}
		}

		if (Object.keys(result).length) {
			return result
		}
	}

	async function decipherLinkPublicKey(data: Uint8Array | Buffer) {
		const buffer = toRequiredBuffer(data)
		const salt = buffer.slice(0, 32)
		const secretKey = await derivePairingCodeKey(authState.creds.pairingCode!, salt)
		const iv = buffer.slice(32, 48)
		const payload = buffer.slice(48, 80)
		return aesDecryptCTR(payload, secretKey, iv)
	}

	function toRequiredBuffer(data: Uint8Array | Buffer | undefined) {
		if (data === undefined) {
			throw new Boom('Invalid buffer', { statusCode: 400 })
		}

		return data instanceof Buffer ? data : Buffer.from(data)
	}

	const willSendMessageAgain = (id: string, participant: string) => {
		const key = `${id}:${participant}`
		const retryCount: number = Number(msgRetryCache.get(key)) || 0
		return retryCount < maxMsgRetryCount
	}

	const updateSendMessageAgainCount = async (id: string, participant: string) => {
		const key = `${id}:${participant}`
		const newValue = (((await msgRetryCache.get(key)) as number) || 0) + 1
		await msgRetryCache.set(key, newValue)
	}

	const sendMessagesAgain = async (
		key: proto.IMessageKey,
		ids: string[],
		retryNode: BinaryNode,
		receiptNode: BinaryNode
	) => {
		const remoteJid = key.remoteJid!
		const participant = key.participant || remoteJid
		const retryCount = +retryNode.attrs.count || 1

		// try to get messages from cache first, then fallback to getMessage
		const msgs: (proto.IMessage | undefined)[] = []
		for (const id of ids) {
			let msg: proto.IMessage | undefined = undefined

			if (cacheControl) {
				const stored = (await caches.sendMessageCache.get(id)) as WAMessage
				msg = stored?.message ?? undefined
			}

			if (!msg) {
				msg = (await getMessage({ ...key, id })) ?? undefined
			}

			msgs.push(msg)
		}

		// if it's the primary jid sending the request
		// just re-send the message to everyone
		// prevents the first message decryption failure
		const sendToAll = !jidDecode(participant)?.device

		let injectedFromBundle = false

		// try to extract and inject the E2E session from the retry receipt key bundle
		const bundle = extractE2ESessionFromRetryReceipt(receiptNode)
		if (bundle) {
			try {
				await signalRepository.injectE2ESession({ jid: participant, session: bundle })
				injectedFromBundle = true
				logger.debug({ participant, retryCount }, 'injected session from retry receipt key bundle')
			} catch (error) {
				logger.warn({ error, participant }, 'failed to inject session from retry receipt')
			}
		}

		// if no bundle was injected, ensure we have a session with the participant
		if (!injectedFromBundle) {
			await assertSessions([participant], true)
		}

		// for groups, force a new sender key distribution key
		if (isJidGroup(remoteJid)) {
			await authState.keys.set({ 'sender-key-memory': { [remoteJid]: null } })
		}

		logger.debug({ participant, sendToAll, injectedFromBundle }, 'prepared session for retry resend')

		for (const [i, msg] of msgs.entries()) {
			if (!ids[i]) continue

			if (msg && (await willSendMessageAgain(ids[i], participant))) {
				await updateSendMessageAgainCount(ids[i], participant)

				const msgRelayOpts: MessageRelayOptions = { messageId: ids[i], isretry: true }

				if (sendToAll) {
					msgRelayOpts.useUserDevicesCache = false
				} else {
					msgRelayOpts.participant = {
						jid: participant,
						count: +retryNode.attrs.count
					}
				}

				await relayMessage(key.remoteJid!, msg, msgRelayOpts)
			} else {
				logger.debug({ jid: key.remoteJid, id: ids[i] }, 'recv retry request, but message not available')
			}
		}
	}

	const handleReceipt = async (node: BinaryNode) => {
		const { attrs, content } = node
		const isLid = attrs.from.includes('lid')
		const isNodeFromMe = areJidsSameUser(
			attrs.participant || attrs.from,
			isLid ? authState.creds.me?.lid : authState.creds.me?.id
		)
		const remoteJid = !isNodeFromMe || isJidGroup(attrs.from) ? attrs.from : attrs.recipient
		const fromMe = !attrs.recipient || ((attrs.type === 'retry' || attrs.type === 'sender') && isNodeFromMe)

		const key: proto.IMessageKey = {
			remoteJid,
			id: '',
			fromMe,
			participant: attrs.participant
		}
		const retryNode = getBinaryNodeChild(node, 'retry')

		if (remoteJid && shouldIgnoreJid(remoteJid) && remoteJid !== '@s.whatsapp.net') {
			if (!retryNode) {
				logger.debug({ remoteJid }, 'ignoring receipt from jid')
				await sendMessageAck(node)
				return
			}
		}

		const ids = [attrs.id]
		if (Array.isArray(content)) {
			const items = getBinaryNodeChildren(content[0], 'item')
			ids.push(...items.map(i => i.attrs.id))
		}

		try {
			await Promise.all([
				processingMutex.mutex(async () => {
					const status = getStatusFromReceiptType(attrs.type)
					if (
						typeof status !== 'undefined' &&
						// basically, we only want to know when a message from us has been delivered to/read by the other person
						// or another device of ours has read some messages
						(status >= proto.WebMessageInfo.Status.PENDING || !isNodeFromMe)
					) {
						if (isJidGroup(remoteJid) || isJidStatusBroadcast(remoteJid)) {
							if (attrs.participant) {
								const updateKey: keyof MessageUserReceipt =
									status === proto.WebMessageInfo.Status.DELIVERY_ACK ? 'receiptTimestamp' : 'readTimestamp'
								ev.emit(
									'message-receipt.update',
									ids.map(id => ({
										key: { ...key, id },
										receipt: {
											userJid: jidNormalizedUser(attrs.participant),
											[updateKey]: +attrs.t
										}
									}))
								)
							}
						} else {
							ev.emit(
								'messages.update',
								ids.map(id => ({
									key: { ...key, id },
									update: { status }
								}))
							)
						}
					}

					if (attrs.type === 'retry') {
						// correctly set who is asking for the retry
						key.participant = key.participant || attrs.from

						if (willSendMessageAgain(ids[0], key.participant)) {
							if (key.fromMe) {
								try {
									const { attrs, content } = node
									const isLid = attrs.from.includes('lid')
									const isNodeFromMe = areJidsSameUser(
										attrs.participant || attrs.from,
										isLid ? sock.authState.creds.me?.lid : sock.authState.creds.me?.id
									)
									const remoteJid =
										!isNodeFromMe || isJidGroup(attrs.from) || !attrs.recipient ? attrs.from : attrs.recipient
									const fromMe =
										!attrs.recipient || ((attrs.type === 'retry' || attrs.type === 'sender') && isNodeFromMe)

									const retryParticipantJid = attrs.participant || (!isJidGroup(attrs.from) ? attrs.from : undefined)

									const key: proto.IMessageKey = {
										remoteJid,
										id: attrs.id,
										fromMe,
										participant: retryParticipantJid
									}
									const ids = [attrs.id]
									if (Array.isArray(content)) {
										const items = getBinaryNodeChildren(content[0], 'item')
										ids.push(...items.map(i => i.attrs.id))
									}
									const msgRelayOpts: MessageRelayOptions = {
										messageId: key.id!,
										isretry: true
									}

									if (retryParticipantJid) {
										msgRelayOpts.participant = {
											jid: retryParticipantJid,
											count: 1
										}
									}

									// por participante: em grupo, cada device que pede retry precisa do próprio reenvio + reparo de sessão
									const cacheKey = `${key.id}:${attrs.participant || attrs.from}`
									let retryCount: number = Number(msgRetryCache.get(cacheKey)) || 0
									if (retryCount >= maxMsgRetryCount) {
										logger.debug({ retryCount, cacheKey }, 'reached retry limit, clearing')
										//msgRetryCache.del(key)
										return
									}

									retryCount += 1
									msgRetryCache.set(cacheKey, retryCount)

									if (isJidGroup(remoteJid)) {
										await authState.keys.set({ 'sender-key-memory': { [remoteJid]: null } })
									}

									let injectedFromBundle = false

									// try to extract and inject the E2E session from the retry receipt key bundle
									const bundle = extractE2ESessionFromRetryReceipt(node)
									if (bundle && retryParticipantJid) {
										try {
											await signalRepository.injectE2ESession({ jid: retryParticipantJid, session: bundle })
											injectedFromBundle = true
											logger.debug(
												{ retryParticipantJid, retryCount },
												'injected session from retry receipt key bundle'
											)
										} catch (error) {
											logger.warn({ error, retryParticipantJid }, 'failed to inject session from retry receipt')
										}
									}

									// if no bundle was injected, ensure we have a session with the participant
									/*
									if (!injectedFromBundle && retryParticipantJid) {
										let force = false
										if (caches.forceSession.get(retryParticipantJid)) {
											force = false
										} else {
											force = true
											caches.forceSession.set(retryParticipantJid, true)
										}
										const lids = await getLid(retryParticipantJid)
										await assertSessions([retryParticipantJid], force, lids)
									}
									*/

									let msg: proto.IMessage | undefined = undefined

									if (cacheControl) {
										const msgCache = caches.sendMessageCache.get(key.id!) as WAMessage
										if (msgCache) {
											//msg = msgCache.message!
										}
									}
									if (!msg) {
										msg = await getMessage(key)
									}

									if (msg) {
										delete msg.messageContextInfo
										logger.debug({ attrs }, 'Resend Message')
										await retryMutex.mutex(async () => {
											await relayMessage(key.remoteJid!, msg, msgRelayOpts)
										})
									} else {
										logger.debug({ attrs }, 'Message not found, in retry')
									}
								} catch (error) {
									msgRetryCache.flushAll();
									logger.error({ key, ids, trace: error.stack }, 'error in sending message again')
								}
							} else {
								logger.info({ attrs, key }, 'recv retry for not fromMe message')
							}
						} else {
							logger.info({ attrs, key }, 'will not send message again, as sent too many times')
						}
					}
				})
			])
		} finally {
			await sendMessageAck(node)
		}
	}

	const handleNotification = async (node: BinaryNode) => {
		const remoteJid = node.attrs.from
		/*
		if (shouldIgnoreJid(remoteJid) && remoteJid !== '@s.whatsapp.net') {
			logger.debug({ remoteJid, id: node.attrs.id }, 'ignored notification')
			await sendMessageAck(node)
			return
		}
		*/

		cancelPendingKeyStoreRetry(node)
		let keyStoreFailed = false
		try {
			await Promise.all([
				processingMutex.mutex(async () => {
					const msg = await processNotification(node)
					if (msg) {
						const fromMe = areJidsSameUser(node.attrs.participant || remoteJid, authState.creds.me!.id)
						msg.key = {
							remoteJid,
							fromMe,
							participant: node.attrs.participant,
							id: node.attrs.id,
							...(msg.key || {})
						}
						msg.participant ??= node.attrs.participant
						msg.messageTimestamp = +node.attrs.t

						const fullMsg = proto.WebMessageInfo.fromObject(msg)
						if (msg.participantInfo) {
							fullMsg.participantInfo = msg.participantInfo
						}
						await upsertMessage(fullMsg, 'append')
					}
				})
			])
		} catch (error) {
			// TCTOKEN-PERSIST-1 (WorkZap): o store falhou (ex.: gravar o token recebido) — sem ack, tenta de novo
			if (isKeyStoreError(error)) {
				keyStoreFailed = true
				scheduleKeyStoreRetry(node, error, handleNotification, 'handling notification (key store retry)')
				return
			}

			throw error
		} finally {
			if (!keyStoreFailed) {
				keyStoreRetries.delete(keyStoreRetryKey(node))
				await sendMessageAck(node)
			}
		}
	}

	const handleMessage = async (node: BinaryNode) => {
		cancelPendingKeyStoreRetry(node)

		if (shouldIgnoreJid(node.attrs.from) && node.attrs.from !== '@s.whatsapp.net') {
			logger.debug({ key: node.attrs.key }, 'ignored message')
			await sendMessageAck(node)
			return
		}

		const checkisValid = getBinaryNodeChild(node, 'unavailable')
		if (checkisValid && checkisValid.attrs.type === 'view_once') {
			logger.debug({ key: node.attrs.key }, 'ignored msmsg viewOnce message')
			const { fullMessage } = decodeMessageNode(node, authState.creds.me!.id, authState.creds.me!.lid || '')
			fullMessage.viewOnce = true
			await upsertMessage(fullMessage, 'append')
			await sendMessageAck(node)
			return
		}

		const encNode = getBinaryNodeChild(node, 'enc')

		// TODO: temporary fix for crashes and issues resulting of failed msmsg decryption
		if (encNode && encNode.attrs.type === 'msmsg') {
			logger.debug({ key: node.attrs.key }, 'ignored msmsg')
			await sendMessageAck(node)
			return
		}

		let response: string | undefined
		/*

		if (getBinaryNodeChild(node, 'unavailable') && !encNode) {
			await sendMessageAck(node)
			const { key } = decodeMessageNode(node, authState.creds.me!.id, authState.creds.me!.lid || '').fullMessage
			response = await requestPlaceholderResend(key)
			if (response === 'RESOLVED') {
				return
			}

			logger.debug('received unavailable message, acked and requested resend from phone')
		} else {
			if (placeholderResendCache.get(node.attrs.id)) {
				placeholderResendCache.del(node.attrs.id)
			}
		}

		//desabilitado por mau funcionamento.
			*/

		const {
			fullMessage: msg,
			category,
			author,
			sessionRepairPeers,
			decrypt
		} = decryptMessageNode(node, authState.creds.me!.id, authState.creds.me!.lid || '', signalRepository, logger)

		if (response && msg?.messageStubParameters?.[0] === NO_MESSAGE_FOUND_ERROR_TEXT) {
			msg.messageStubParameters = [NO_MESSAGE_FOUND_ERROR_TEXT, response]
		}

		if (
			msg.message?.protocolMessage?.type === proto.Message.ProtocolMessage.Type.SHARE_PHONE_NUMBER &&
			node.attrs.sender_pn
		) {
			ev.emit('chats.phoneNumberShare', { lid: node.attrs.from, jid: node.attrs.sender_pn })
		}

		if (msg.messageStubType === proto.WebMessageInfo.StubType.CIPHERTEXT) {
			if (
				msg?.messageStubParameters?.[0] === MISSING_KEYS_ERROR_TEXT ||
				msg.messageStubParameters?.[0] === NO_MESSAGE_FOUND_ERROR_TEXT
			) {
				//return sendMessageAck(node)
			}
		}

		let keyStoreFailedBeforeAck = false
		try {
			await Promise.all([
				processingMutex.mutex(async () => {
					try {
						await decrypt()
						await repairSessions(sessionRepairPeers)
					} catch (error) {
						keyStoreFailedBeforeAck = isKeyStoreError(error)
						throw error
					}

					keyStoreRetries.delete(keyStoreRetryKey(node))
					// message failed to decrypt
					if (msg.messageStubType === proto.WebMessageInfo.StubType.CIPHERTEXT) {
						const stub = msg.messageStubParameters?.[0]
						if (stub === NO_MESSAGE_FOUND_ERROR_TEXT) {
							// Sem ciphertext no node (fanout/ads): só PDO. Receipt retry faria o outro reenviar à toa.
							const unavailableNode = getBinaryNodeChild(node, 'unavailable')
							const unavailableType = unavailableNode?.attrs?.type
							if (
								unavailableType === 'bot_unavailable_fanout' ||
								unavailableType === 'hosted_unavailable_fanout' ||
								unavailableType === 'view_once_unavailable_fanout'
							) {
								logger.debug(
									{ msgId: msg.key.id, unavailableType },
									'skipping placeholder resend for excluded unavailable type'
								)
								await sendMessageAck(node)
							} else {
								await sendMessageAck(node)
								if (ws.isOpen) {
									try {
										await requestPlaceholderResend(msg.key)
									} catch (error) {
										logger.warn({ error, msgId: msg.key.id }, 'failed to request placeholder resend')
									}
								}
							}
						} else {
							await sendMessageAck(node)
							await retryMutex.mutex(async () => {
								if (ws.isOpen) {
									await sendRetryRequest(node)
									if (retryRequestDelayMs) {
										await delay(retryRequestDelayMs)
									}
								} else {
									logger.debug({ node }, 'connection closed, ignoring retry req')
								}
							})
						}
					} else {
						cancelPendingPhoneRequest(msg.key.id)
						// no type in the receipt => message delivered
						let type: MessageReceiptType = undefined
						let participant = msg.key.participant
						if (category === 'peer') {
							// special peer message
							type = 'peer_msg'
						} else if (msg.key.fromMe) {
							// message was sent by us from a different device
							type = 'sender'
							// need to specially handle this case
							if (isJidUser(msg.key.remoteJid!)) {
								participant = author
							}
						} else if (!sendActiveReceipts) {
							type = 'inactive'
						}

						await sendReceipt(msg.key.remoteJid!, participant!, [msg.key.id!], type)

						// send ack for history message
						const isAnyHistoryMsg = getHistoryMsg(msg.message!)
						if (isAnyHistoryMsg) {
							const jid = jidNormalizedUser(msg.key.remoteJid!)
							await sendReceipt(jid, undefined, [msg.key.id!], 'hist_sync')
						}
						const isplaceholder = caches.placeholderResendCache.get(`absentMessage-${msg.key.id}`)
						if (isplaceholder) {
							caches.placeholderResendCache.del(`absentMessage-${msg.key.id}`)

							if (authState.keys.remove) {
								const MessageAbsent = (await authState.keys.get('absentMessage', [msg.key.id!])) || {}
								const mAbsent = MessageAbsent[msg.key.id!]
								if (mAbsent) {
									await authState.keys.remove('absentMessage', [msg.key.id!])
								}
								logger.info({ msg }, 'Mensagem recuperada e removida do store')
							}
						}

						await sendMessageAck(node)
					}

					cleanMessage(msg, authState.creds.me!.id)

					await upsertMessage(msg, node.attrs.offline ? 'append' : 'notify')
				})
			])
		} catch (error) {
			if (keyStoreFailedBeforeAck) {
				// nada foi confirmado nem entregue ao app: sem ack, tenta de novo mais tarde
				scheduleKeyStoreRetry(node, error, handleMessage, 'processing message (key store retry)')
				return
			}

			await sendMessageAck(node)
			logger.error({ error, node }, 'error in handling message')
		}
	}

	const handlePrivacyTokenNotification = async (node: BinaryNode) => {
		const stored = await storeTcTokensFromIqResult({
			keys: authState.keys, result: node,
			fallbackJid: node.attrs.from,
			lid: node.attrs.sender_lid,
			getLIDForPN: getLid
		})
		for (const { jid, entry } of stored) {
			ev.emit('chats.update', [{ id: jid, tcToken: entry.token }])
			logger.debug({ jid, timestamp: entry.timestamp }, 'received trusted contact token')
		}
	}

	const fetchMessageHistory = async (
		count: number,
		oldestMsgKey: WAMessageKey,
		oldestMsgTimestamp: number | Long
	): Promise<string> => {
		if (!authState.creds.me?.id) {
			throw new Boom('Not authenticated')
		}

		const pdoMessage: proto.Message.IPeerDataOperationRequestMessage = {
			historySyncOnDemandRequest: {
				chatJid: oldestMsgKey.remoteJid,
				oldestMsgFromMe: oldestMsgKey.fromMe,
				oldestMsgId: oldestMsgKey.id,
				oldestMsgTimestampMs: oldestMsgTimestamp,
				onDemandMsgCount: count
			},
			peerDataOperationRequestType: proto.Message.PeerDataOperationRequestType.HISTORY_SYNC_ON_DEMAND
		}

		return sendPeerDataOperationMessage(pdoMessage)
	}

	const requestPlaceholderResend = async (messageKey: WAMessageKey): Promise<string | undefined> => {
		if (!authState.creds.me?.id) {
			throw new Boom('Not authenticated')
		}

		if (placeholderResendCache.get(messageKey?.id!)) {
			logger.debug({ messageKey }, 'already requested resend')
			return
		}

		placeholderResendCache.set(messageKey?.id!, true)

		const pdoMessage = {
			placeholderMessageResendRequest: [
				{
					messageKey
				}
			],
			peerDataOperationRequestType: proto.Message.PeerDataOperationRequestType.PLACEHOLDER_MESSAGE_RESEND
		}

		return sendPeerDataOperationMessage(pdoMessage)
	}

	const handleCall = async (node: BinaryNode) => {
		let status
		const { attrs } = node
		const [infoChild] = getAllBinaryNodeChildren(node)
		const callId = infoChild.attrs['call-id']
		const from = infoChild.attrs.from || infoChild.attrs['call-creator']
		status = getCallStatusFromNode(infoChild)
		if (isLidUser(from) && infoChild.tag === 'relaylatency') {
			const verify = callOfferCache.get(callId)
			if (!verify) {
				status = 'offer'
				callOfferCache.set(callId, true)
			}
		}
		const call: WACallEvent = {
			chatId: attrs.from,
			from,
			id: callId,
			callerPn: infoChild.attrs['caller_pn'],
			date: new Date(+attrs.t * 1000),
			offline: !!attrs.offline,
			status
		}

		if (status === 'offer') {
			call.isVideo = !!getBinaryNodeChild(infoChild, 'video')
			call.isGroup = infoChild.attrs.type === 'group' || !!infoChild.attrs['group-jid']
			call.groupJid = infoChild.attrs['group-jid']
			callOfferCache.set(call.id, call)
		}

		const existingCall = callOfferCache.get<WACallEvent>(call.id) as WACallEvent

		// use existing call info to populate this event
		if (existingCall) {
			call.isVideo = existingCall.isVideo
			call.isGroup = existingCall.isGroup
			call.callerPn = call.callerPn || existingCall.callerPn
		}

		// delete data once call has ended
		if (status === 'reject' || status === 'accept' || status === 'timeout' || status === 'terminate') {
			callOfferCache.del(call.id)
			if (isLidUser(from)) {
				callOfferCache.del(from)
			}
		}

		ev.emit('call', [call])

		await sendMessageAck(node)
	}
	/** tracks message IDs that have already been retried for error 463 — prevents retry loops */
	const tcTokenRetriedMsgIds = new Set<string>()

	/** tracks JIDs for which we have stored tctokens — used for periodic pruning */
	const tcTokenKnownJids = new Set<string>()

	const handleBadAck = async (node: BinaryNode, { attrs }: BinaryNode) => {
		const key: WAMessageKey = { remoteJid: attrs.from, fromMe: true, id: attrs.id }

		// WARNING: REFRAIN FROM ENABLING THIS FOR NOW. IT WILL CAUSE A LOOP
		// // current hypothesis is that if pash is sent in the ack
		// // it means -- the message hasn't reached all devices yet
		// // we'll retry sending the message here
		// if(attrs.phash) {
		// 	logger.info({ attrs }, 'received phash in ack, resending message...')
		// 	const msg = await getMessage(key)
		// 	if(msg) {
		// 		await relayMessage(key.remoteJid!, msg, { messageId: key.id!, useUserDevicesCache: false })
		// 	} else {
		// 		logger.warn({ attrs }, 'could not send message again, as it was not found')
		// 	}
		// }

		// error in acknowledgement,
		// device could not display the message
		if (attrs.error) {
			if (attrs.error === SERVER_ERROR_CODES.MissingTcToken) {
				// the restriction lookup is informative; a failure must not hide the rejected message
				await fetchAccountReachoutTimelock().catch(err =>
					logger.warn({ err, msgId: attrs.id }, 'failed to fetch reachout timelock after error 463')
				)
				ev.emit('messages.update', [
					{
						key,
						update: {
							status: WAMessageStatus.ERROR,
							messageStubParameters: [attrs.error, ACCOUNT_RESTRICTED_TEXT]
						}
					}
				])
			} else if (attrs.error === SERVER_ERROR_CODES.SmaxInvalid) {
				logger.warn(
					{ msgId: attrs.id, from: attrs.from },
					'smax-invalid (479): stanza rejected by server — likely stale device session or malformed addressing'
				)
			} else {
				logger.warn({ attrs }, 'received error in ack')
			}

			ev.emit('messages.update', [
				{
					key,
					update: {
						status: WAMessageStatus.ERROR,
						messageStubParameters: [attrs.error]
					}
				}
			])
		}
		await sendMessageAck(node)
	}

	/// processes a node with the given function
	/// and adds the task to the existing buffer if we're buffering events
	const processNodeWithBuffer = async <T>(
		node: BinaryNode,
		identifier: string,
		exec: (node: BinaryNode, offline: boolean) => Promise<T>
	) => {
		ev.buffer()
		await execTask()
		ev.flush()

		function execTask() {
			return exec(node, false).catch(err => onUnexpectedError(err, identifier))
		}
	}

	// Decode encrypted status content as well as acknowledging the stanza.
	// Adapted from renatoiub/Hineken 8f36fbd; retain this fork's key-store retry and offline queue handling.
	const handleStatus = async (node: BinaryNode) => {
		cancelPendingKeyStoreRetry(node)
		try {
			if (
				(!shouldIgnoreJid(node.attrs.from) || node.attrs.from === '@s.whatsapp.net') &&
				getBinaryNodeChild(node, 'enc')
			) {
				await processingMutex.mutex(async () => {
					const decoded = decryptMessageNode(
						node,
						authState.creds.me!.id,
						authState.creds.me!.lid || '',
						signalRepository,
						logger
					)

					await decoded.decrypt()
					await repairSessions(decoded.sessionRepairPeers)
					const msg = decoded.fullMessage
					cleanMessage(msg, authState.creds.me!.id)
					await upsertMessage(msg, node.attrs.offline ? 'append' : 'notify')
				})
			}
		} catch (error: unknown) {
			// A failed key write is not a bad ciphertext: leave it unacked and retry,
			// just like the existing message/notification handlers.
			if (isKeyStoreError(error)) {
				scheduleKeyStoreRetry(node, error, handleStatus, 'processing status stanza (key store retry)')
				return
			}

			onUnexpectedError(
				error instanceof Error ? error : new Error('Failed to process status stanza'),
				'processing status stanza'
			)
		}

		keyStoreRetries.delete(keyStoreRetryKey(node))
		// One ACK attempt, including ignored/empty/malformed statuses. A failed ACK
		// must not re-run decryption or prevent the next offline node from processing.
		try {
			await sendMessageAck(node)
		} catch (error) {
			onUnexpectedError(error, 'acking status stanza')
		}
	}

	type MessageType = 'message' | 'call' | 'receipt' | 'notification' | 'status'

	type OfflineNode = {
		type: MessageType
		node: BinaryNode
	}

	const makeOfflineNodeProcessor = () => {
		const nodeProcessorMap: Map<MessageType, (node: BinaryNode) => Promise<void>> = new Map([
			['message', handleMessage],
			['call', handleCall],
			['receipt', handleReceipt],
			['notification', handleNotification],
			['status', handleStatus]
		])
		const nodes: OfflineNode[] = []
		let isProcessing = false

		const enqueue = (type: MessageType, node: BinaryNode) => {
			nodes.push({ type, node })

			if (isProcessing) {
				return
			}

			isProcessing = true

			const drain = async () => {
				try {
					while (nodes.length && ws.isOpen) {
						const { type, node } = nodes.shift()!
						const nodeProcessor = nodeProcessorMap.get(type)

						if (!nodeProcessor) {
							onUnexpectedError(new Error(`unknown offline node type: ${type}`), 'processing offline node')
							continue
						}

						try {
							await nodeProcessor(node)
						} catch (error) {
							onUnexpectedError(error, 'processing offline nodes')
							// ACK the failed node, not the one that started the drain.
							// Keep draining even if this fallback ACK also fails.
							try {
								await sendMessageAck(node)
							} catch (ackError) {
								onUnexpectedError(ackError, 'acking failed offline node')
							}
						}
					}
				} finally {
					isProcessing = false
				}
			}

			void drain().catch(error => {
				onUnexpectedError(error, 'processing offline nodes')
			})
		}

		return { enqueue }
	}

	const offlineNodeProcessor = makeOfflineNodeProcessor()

	const processNode = (
		type: MessageType,
		node: BinaryNode,
		identifier: string,
		exec: (node: BinaryNode) => Promise<void>
	) => {
		const isOffline = !!node.attrs.offline

		if (isOffline) {
			offlineNodeProcessor.enqueue(type, node)
		} else {
			processNodeWithBuffer(node, identifier, exec)
		}
	}

	// Handles newsletter notifications
	async function handleNewsletterNotification(node: BinaryNode) {
		const from = node.attrs.from
		const [child] = getAllBinaryNodeChildren(node)
		const author = node.attrs.participant

		logger.info({ from, child }, 'got newsletter notification')

		switch (child.tag) {
			case 'reaction':
				const reactionUpdate = {
					id: from,
					server_id: child.attrs.message_id,
					reaction: {
						code: getBinaryNodeChildString(child, 'reaction'),
						count: 1
					}
				}
				ev.emit('newsletter.reaction', reactionUpdate)
				break

			case 'view':
				const viewUpdate = {
					id: from,
					server_id: child.attrs.message_id,
					count: parseInt(child.content?.toString() || '0', 10)
				}
				ev.emit('newsletter.view', viewUpdate)
				break

			case 'participant':
				const participantUpdate = {
					id: from,
					author,
					user: child.attrs.jid,
					action: child.attrs.action,
					new_role: child.attrs.role
				}
				ev.emit('newsletter-participants.update', participantUpdate)
				break

			case 'update':
				const settingsNode = getBinaryNodeChild(child, 'settings')
				if (settingsNode) {
					const update: Record<string, any> = {}
					const nameNode = getBinaryNodeChild(settingsNode, 'name')
					if (nameNode?.content) update.name = nameNode.content.toString()

					const descriptionNode = getBinaryNodeChild(settingsNode, 'description')
					if (descriptionNode?.content) update.description = descriptionNode.content.toString()

					ev.emit('newsletter-settings.update', {
						id: from,
						update
					})
				}

				break

			case 'message':
				const plaintextNode = getBinaryNodeChild(child, 'plaintext')
				if (plaintextNode?.content) {
					try {
						const contentBuf =
							typeof plaintextNode.content === 'string'
								? Buffer.from(plaintextNode.content, 'binary')
								: Buffer.from(plaintextNode.content as Uint8Array)
						const messageProto = proto.Message.decode(contentBuf)
						const fullMessage = proto.WebMessageInfo.fromObject({
							key: {
								remoteJid: from,
								id: child.attrs.message_id || child.attrs.server_id,
								fromMe: false
							},
							message: messageProto,
							messageTimestamp: +child.attrs.t
						})
						await upsertMessage(fullMessage, 'append')
						logger.info('Processed plaintext newsletter message')
					} catch (error) {
						logger.error({ error }, 'Failed to decode plaintext newsletter message')
					}
				}

				break

			default:
				logger.warn({ node }, 'Unknown newsletter notification')
				break
		}
	}

	// Handles mex newsletter notifications
	async function handleMexNewsletterNotification(node: BinaryNode) {
		const mexNode = getBinaryNodeChild(node, 'mex')
		if (!mexNode?.content) {
			logger.warn({ node }, 'Invalid mex newsletter notification')
			return
		}

		let data: any
		try {
			data = JSON.parse(mexNode.content.toString())
		} catch (error) {
			logger.error({ err: error, node }, 'Failed to parse mex newsletter notification')
			return
		}

		const operation = data?.operation
		const updates = data?.updates

		if (!updates || !operation) {
			logger.warn({ data }, 'Invalid mex newsletter notification content')
			return
		}

		logger.info({ operation, updates }, 'got mex newsletter notification')

		switch (operation) {
			case 'NotificationNewsletterUpdate':
				for (const update of updates) {
					if (update.jid && update.settings && Object.keys(update.settings).length > 0) {
						ev.emit('newsletter-settings.update', {
							id: update.jid,
							update: update.settings
						})
					}
				}

				break

			case 'NotificationNewsletterAdminPromote':
				for (const update of updates) {
					if (update.jid && update.user) {
						ev.emit('newsletter-participants.update', {
							id: update.jid,
							author: node.attrs.from,
							user: update.user,
							new_role: 'ADMIN',
							action: 'promote'
						})
					}
				}

				break

			default:
				logger.info({ operation, data }, 'Unhandled mex newsletter notification')
				break
		}
	}
	const handlePresenceUpdate = ({ tag, attrs, content }: BinaryNode) => {
		let presence: PresenceData | undefined
		const jid = attrs.from
		const participant = attrs.participant || attrs.from

		if (shouldIgnoreJid(jid)) {
			return
		}

		if (tag === 'presence') {
			presence = {
				lastKnownPresence: attrs.type === 'unavailable' ? 'unavailable' : 'available',
				lastSeen: attrs.last && attrs.last !== 'deny' ? +attrs.last : undefined
			}
		} else if (Array.isArray(content)) {
			const [firstChild] = content
			let type = firstChild.tag as WAPresence
			if (type === 'paused') {
				type = 'available'
			}

			if (firstChild.attrs?.media === 'audio') {
				type = 'recording'
			}

			presence = { lastKnownPresence: type }
		} else {
			logger.error({ tag, attrs, content }, 'recv invalid presence node')
		}

		if (presence) {
			ev.emit('presence.update', { id: jid, presences: { [participant]: presence } })
		}
	}

	ev.on('connection.update', ({ connection }) => {
		if (connection === 'close') {
			clearKeyStoreRetries()
			sessionRepairClosed = true
			sessionRepairCooldown.clear()
		}
	})

	// recv a message
	ws.on('CB:message', (node: BinaryNode) => {
		processNode('message', node, 'processing message', handleMessage)
	})

	ws.on('CB:call', async (node: BinaryNode) => {
		processNode('call', node, 'handling call', handleCall)
	})

	ws.on('CB:receipt', node => {
		processNode('receipt', node, 'handling receipt', handleReceipt)
	})

	ws.on('CB:notification', async (node: BinaryNode) => {
		processNode('notification', node, 'handling notification', handleNotification)
	})
	ws.on('CB:status', (node: BinaryNode) => {
		processNode('status', node, 'acking status stanza', handleStatus)
	})
	ws.on('CB:ack,class:message', (node: BinaryNode) => {
		handleBadAck(node, node).catch(error => onUnexpectedError(error, 'handling bad ack'))
	})
	ws.on('CB:presence', handlePresenceUpdate)
	ws.on('CB:chatstate', handlePresenceUpdate)

	ev.on('call', ([call]) => {
		// missed call + group call notification message generation
		if (call.status === 'timeout' || (call.status === 'offer' && call.isGroup)) {
			const msg: proto.IWebMessageInfo = {
				key: {
					remoteJid: call.chatId,
					id: call.id,
					fromMe: false
				},
				messageTimestamp: unixTimestampSeconds(call.date)
			}
			if (call.status === 'timeout') {
				if (call.isGroup) {
					msg.messageStubType = call.isVideo
						? WAMessageStubType.CALL_MISSED_GROUP_VIDEO
						: WAMessageStubType.CALL_MISSED_GROUP_VOICE
				} else {
					msg.messageStubType = call.isVideo ? WAMessageStubType.CALL_MISSED_VIDEO : WAMessageStubType.CALL_MISSED_VOICE
				}
			} else {
				msg.message = { call: { callKey: Buffer.from(call.id) } }
			}

			const protoMsg = proto.WebMessageInfo.fromObject(msg)
			upsertMessage(protoMsg, call.offline ? 'append' : 'notify')
		}
	})

	ev.on('connection.update', ({ isOnline }) => {
		if (typeof isOnline !== 'undefined') {
			sendActiveReceipts = isOnline
			logger.trace(`sendActiveReceipts set to "${sendActiveReceipts}"`)
		}
	})

	return {
		...sock,
		sendMessageAck,
		sendRetryRequest,
		rejectCall,
		fetchMessageHistory,
		fetchNewChatMessageCap,
		fetchAccountReachoutTimelock,
		requestPlaceholderResend
	}
}
