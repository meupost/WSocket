import { AxiosRequestConfig } from 'axios'
import { proto } from '../../WAProto'
import {
	AuthenticationCreds,
	AuthenticationState,
	BaileysEventEmitter,
	CacheStore,
	Chat,
	GroupMetadata,
	ParticipantAction,
	RequestJoinAction,
	RequestJoinMethod,
	SignalKeyStoreWithTransaction,
	WAMessageKey,
	WAMessageStubType
} from '../Types'
import { getContentType, normalizeMessageContent } from '../Utils/messages'
import { areJidsSameUser, isJidBroadcast, isJidStatusBroadcast, jidNormalizedUser } from '../WABinary'
import { aesDecryptGCM, hmacSign } from './crypto'
import { toNumber } from './generics'
import { downloadAndProcessHistorySyncNotification } from './history'
import { ILogger } from './logger'
import caches from './cache-utils'

type ProcessMessageContext = {
	shouldProcessHistoryMsg: boolean
	placeholderResendCache?: CacheStore
	creds: AuthenticationCreds
	keyStore: SignalKeyStoreWithTransaction
	ev: BaileysEventEmitter
	logger?: ILogger
	options: AxiosRequestConfig<{}>
	getMessage: (key: proto.IMessageKey) => Promise<proto.IMessage | undefined>
}

const REAL_MSG_STUB_TYPES = new Set([
	WAMessageStubType.CALL_MISSED_GROUP_VIDEO,
	WAMessageStubType.CALL_MISSED_GROUP_VOICE,
	WAMessageStubType.CALL_MISSED_VIDEO,
	WAMessageStubType.CALL_MISSED_VOICE
])

const REAL_MSG_REQ_ME_STUB_TYPES = new Set([WAMessageStubType.GROUP_PARTICIPANT_ADD])

/** Cleans a received message to further processing */
export const cleanMessage = (message: proto.IWebMessageInfo, meId: string) => {
	// ensure remoteJid and participant doesn't have device or agent in it
	message.key.remoteJid = jidNormalizedUser(message.key.remoteJid!)
	message.key.participant = message.key.participant ? jidNormalizedUser(message.key.participant) : undefined
	const content = normalizeMessageContent(message.message)
	// if the message has a reaction, ensure fromMe & remoteJid are from our perspective
	if (content?.reactionMessage) {
		normaliseKey(content.reactionMessage.key!)
	}

	if (content?.pollUpdateMessage) {
		normaliseKey(content.pollUpdateMessage.pollCreationMessageKey!)
	}

	function normaliseKey(msgKey: proto.IMessageKey) {
		// if the reaction is from another user
		// we've to correctly map the key to this user's perspective
		if (!message.key.fromMe) {
			// if the sender believed the message being reacted to is not from them
			// we've to correct the key to be from them, or some other participant
			msgKey.fromMe = !msgKey.fromMe
				? areJidsSameUser(msgKey.participant || msgKey.remoteJid!, meId)
				: // if the message being reacted to, was from them
					// fromMe automatically becomes false
					false
			// set the remoteJid to being the same as the chat the message came from
			msgKey.remoteJid = message.key.remoteJid
			// set participant of the message
			msgKey.participant = msgKey.participant || message.key.participant
		}
	}
}

export const isRealMessage = (message: proto.IWebMessageInfo, meId: string) => {
	const normalizedContent = normalizeMessageContent(message.message)
	const hasSomeContent = !!getContentType(normalizedContent)
	return (
		(!!normalizedContent ||
			REAL_MSG_STUB_TYPES.has(message.messageStubType!) ||
			(REAL_MSG_REQ_ME_STUB_TYPES.has(message.messageStubType!) &&
				message.messageStubParameters?.some(p => areJidsSameUser(meId, p)))) &&
		hasSomeContent &&
		!normalizedContent?.protocolMessage &&
		!normalizedContent?.reactionMessage &&
		!normalizedContent?.pollUpdateMessage &&
		!normalizedContent?.secretEncryptedMessage
	)
}

export const shouldIncrementChatUnread = (message: proto.IWebMessageInfo) =>
	!message.key.fromMe && !message.messageStubType

/**
 * Get the ID of the chat from the given key.
 * Typically -- that'll be the remoteJid, but for broadcasts, it'll be the participant
 */
export const getChatId = ({ remoteJid, participant, fromMe }: proto.IMessageKey) => {
	if (isJidBroadcast(remoteJid!) && !isJidStatusBroadcast(remoteJid!) && !fromMe) {
		return participant!
	}

	return remoteJid!
}

type PollContext = {
	/** normalised jid of the person that created the poll */
	pollCreatorJid: string
	/** ID of the poll creation message */
	pollMsgId: string
	/** poll creation message enc key */
	pollEncKey: Uint8Array
	/** jid of the person that voted */
	voterJid: string
}

/**
 * Decrypt a poll vote
 * @param vote encrypted vote
 * @param ctx additional info about the poll required for decryption
 * @returns list of SHA256 options
 */
export function decryptPollVote(
	{ encPayload, encIv }: proto.Message.IPollEncValue,
	{ pollCreatorJid, pollMsgId, pollEncKey, voterJid }: PollContext
) {
	const sign = Buffer.concat([
		toBinary(pollMsgId),
		toBinary(pollCreatorJid),
		toBinary(voterJid),
		toBinary('Poll Vote'),
		new Uint8Array([1])
	])

	const key0 = hmacSign(pollEncKey, new Uint8Array(32), 'sha256')
	const decKey = hmacSign(sign, key0, 'sha256')
	const aad = toBinary(`${pollMsgId}\u0000${voterJid}`)

	const decrypted = aesDecryptGCM(encPayload!, decKey, encIv!, aad)
	return proto.Message.PollVoteMessage.decode(decrypted)

	function toBinary(txt: string) {
		return Buffer.from(txt)
	}
}

const normalizeSecretBytes = (secret: Uint8Array | string | undefined | null): Uint8Array | undefined => {
	if (!secret) {
		return undefined
	}

	if (typeof secret === 'string') {
		return new Uint8Array(Buffer.from(secret, 'base64'))
	}

	if (Buffer.isBuffer(secret)) {
		return new Uint8Array(secret)
	}

	return secret
}

type SecretEditContext = {
	/** messageSecret from the ORIGINAL message's messageContextInfo */
	messageSecret: Uint8Array
	/** ID of the original message being edited */
	originalMsgId: string
	/** chat JID used in the HKDF info (prefer LID over PN) */
	chatJid: string
}

/**
 * Decrypt a secretEncryptedMessage (MESSAGE_EDIT / EVENT_EDIT).
 *
 * HKDF info = originalMsgId + chatJid + chatJid + "Message Edit" + 0x01
 * (chatJid appears twice — WhatsApp protocol quirk).
 *
 * @returns decoded proto.Message containing protocolMessage.MESSAGE_EDIT
 */
export function decryptSecretEncryptedEdit(
	{ encPayload, encIv }: proto.Message.ISecretEncryptedMessage,
	{ messageSecret, originalMsgId, chatJid }: SecretEditContext
): proto.IMessage {
	const secretBytes = normalizeSecretBytes(messageSecret)
	if (!secretBytes) {
		throw new Error('invalid messageSecret for secretEncryptedMessage decryption')
	}

	const info = Buffer.concat([
		Buffer.from(originalMsgId),
		Buffer.from(chatJid),
		Buffer.from(chatJid),
		Buffer.from('Message Edit'),
		new Uint8Array([1])
	])

	// PRK = HMAC(key=zeros32, data=messageSecret)
	const prk = hmacSign(secretBytes, new Uint8Array(32), 'sha256')
	// key = HMAC(key=PRK, data=info)
	const key = hmacSign(info, prk, 'sha256')

	// AES-256-GCM, auth tag is the last 16 bytes of encPayload, no AAD
	const plaintext = aesDecryptGCM(encPayload!, key, encIv!, new Uint8Array(0))
	return proto.Message.decode(plaintext)
}

const processMessage = async (
	message: proto.IWebMessageInfo,
	{
		shouldProcessHistoryMsg,
		placeholderResendCache,
		ev,
		creds,
		keyStore,
		logger,
		options,
		getMessage
	}: ProcessMessageContext,
	cacheControl: boolean | undefined,
	authstate: AuthenticationState
) => {
	const meId = creds.me!.id
	const { accountSettings } = creds

	const chat: Partial<Chat> = { id: jidNormalizedUser(getChatId(message.key)) }
	const isRealMsg = isRealMessage(message, meId)

	if (isRealMsg) {
		chat.messages = [{ message }]
		chat.conversationTimestamp = toNumber(message.messageTimestamp)
		// only increment unread count if not CIPHERTEXT and from another person
		if (shouldIncrementChatUnread(message)) {
			chat.unreadCount = (chat.unreadCount || 0) + 1
		}
	}

	const content = normalizeMessageContent(message.message)

	// unarchive chat if it's a real message, or someone reacted to our message
	// and we've the unarchive chats setting on
	if ((isRealMsg || content?.reactionMessage?.key?.fromMe) && accountSettings?.unarchiveChats) {
		chat.archived = false
		chat.readOnly = false
	}

	const protocolMsg = content?.protocolMessage
	if (protocolMsg) {
		switch (protocolMsg.type) {
			case proto.Message.ProtocolMessage.Type.HISTORY_SYNC_NOTIFICATION:
				const histNotification = protocolMsg.historySyncNotification!
				const process = shouldProcessHistoryMsg
				const isLatest = !creds.processedHistoryMessages?.length

				logger?.info(
					{
						histNotification,
						process,
						id: message.key.id,
						isLatest
					},
					'got history notification'
				)

				if (process) {
					if (histNotification.syncType !== proto.HistorySync.HistorySyncType.ON_DEMAND) {
						ev.emit('creds.update', {
							processedHistoryMessages: [
								...(creds.processedHistoryMessages || []),
								{ key: message.key, messageTimestamp: message.messageTimestamp }
							]
						})
					}

					const data = await downloadAndProcessHistorySyncNotification(histNotification, options, authstate)

					ev.emit('messaging-history.set', {
						...data,
						isLatest: histNotification.syncType !== proto.HistorySync.HistorySyncType.ON_DEMAND ? isLatest : undefined,
						peerDataRequestSessionId: histNotification.peerDataRequestSessionId
					})
				}

				break
			case proto.Message.ProtocolMessage.Type.APP_STATE_SYNC_KEY_SHARE:
				const keys = protocolMsg.appStateSyncKeyShare!.keys
				if (keys?.length) {
					let newAppStateSyncKeyId = ''
					await keyStore.transaction(async () => {
						const newKeys: string[] = []
						for (const { keyData, keyId } of keys) {
							const strKeyId = Buffer.from(keyId!.keyId!).toString('base64')
							newKeys.push(strKeyId)

							await keyStore.set({ 'app-state-sync-key': { [strKeyId]: keyData! } })

							newAppStateSyncKeyId = strKeyId
						}

						logger?.info({ newAppStateSyncKeyId, newKeys }, 'injecting new app state sync keys')
					})

					ev.emit('creds.update', { myAppStateKeyId: newAppStateSyncKeyId })
				} else {
					logger?.info({ protocolMsg }, 'recv app state sync with 0 keys')
				}

				break
			case proto.Message.ProtocolMessage.Type.REVOKE:
				ev.emit('messages.update', [
					{
						key: {
							...message.key,
							id: protocolMsg.key!.id
						},
						update: { message: null, messageStubType: WAMessageStubType.REVOKE, key: message.key }
					}
				])
				break
			case proto.Message.ProtocolMessage.Type.EPHEMERAL_SETTING:
				Object.assign(chat, {
					ephemeralSettingTimestamp: toNumber(message.messageTimestamp),
					ephemeralExpiration: protocolMsg.ephemeralExpiration || null
				})
				break
			case proto.Message.ProtocolMessage.Type.PEER_DATA_OPERATION_REQUEST_RESPONSE_MESSAGE:
				const response = protocolMsg.peerDataOperationRequestResponseMessage!
				if (response) {
					placeholderResendCache?.del(response.stanzaId!)
					// TODO: IMPLEMENT HISTORY SYNC ETC (sticker uploads etc.).
					const { peerDataOperationResult } = response
					for (const result of peerDataOperationResult!) {
						const { placeholderMessageResendResponse: retryResponse } = result

						if (retryResponse) {
							const webMessageInfo = proto.WebMessageInfo.decode(retryResponse.webMessageInfoBytes!)
							// wait till another upsert event is available, don't want it to be part of the PDO response message
							setTimeout(() => {
								ev.emit('messages.upsert', {
									messages: [webMessageInfo],
									type: 'notify',
									requestId: response.stanzaId!
								})
							}, 500)
						}
					}
				}

			case proto.Message.ProtocolMessage.Type.MESSAGE_EDIT:
				ev.emit('messages.update', [
					{
						// flip the sender / fromMe properties because they're in the perspective of the sender
						key: { ...message.key, id: protocolMsg.key?.id },
						update: {
							message: {
								editedMessage: {
									message: protocolMsg.editedMessage
								}
							},
							messageTimestamp: protocolMsg.timestampMs
								? Math.floor(toNumber(protocolMsg.timestampMs) / 1000)
								: message.messageTimestamp
						}
					}
				])
				break
		}
	} else if (content?.secretEncryptedMessage) {
		const secretEnc = content.secretEncryptedMessage
		const targetKey = secretEnc.targetMessageKey
		const isMessageEdit = secretEnc.secretEncType === proto.Message.SecretEncryptedMessage.SecretEncType.MESSAGE_EDIT

		if (isMessageEdit && targetKey?.id) {
			try {
				const msgKey = message.key as WAMessageKey
				let chatJid: string = jidNormalizedUser(msgKey.sender_lid || msgKey.participant_lid || msgKey.remoteJid!)
				if (msgKey.fromMe) {
					chatJid = jidNormalizedUser(authstate.creds.me?.lid || authstate.creds.me?.jid)
				}

				// only the stored original message's secret is trusted: a secret carried by the edit
				// would let the sender encrypt an "edit" for any message id.
				// The emitted key keeps the editor's identity; consumers must check it against the original author.
				const originalMsg = await getMessage(targetKey)
				const messageSecret = originalMsg?.messageContextInfo?.messageSecret
				if (!messageSecret) {
					logger?.debug({ targetKey }, 'secretEncryptedMessage: original message secret not found, edit ignored')
				}

				if (messageSecret) {
					const decrypted = decryptSecretEncryptedEdit(secretEnc, {
						messageSecret,
						originalMsgId: targetKey.id,
						chatJid
					})

					const protocolEdit = decrypted.protocolMessage
					const editTargetId = protocolEdit?.key?.id
					if (editTargetId && editTargetId !== targetKey.id) {
						logger?.warn(
							{ targetKey, editTargetId },
							'secretEncryptedMessage: decrypted edit targets another message, ignored'
						)
					} else if (protocolEdit?.editedMessage) {
						ev.emit('messages.update', [
							{
								key: { ...message.key, id: targetKey.id },
								update: {
									message: {
										editedMessage: {
											message: protocolEdit.editedMessage
										}
									},
									messageTimestamp: protocolEdit.timestampMs
										? Math.floor(toNumber(protocolEdit.timestampMs) / 1000)
										: message.messageTimestamp
								}
							}
						])
					}
				}
			} catch (err) {
				logger?.warn({ err, targetKey }, 'failed to decrypt secretEncryptedMessage edit')
			}
		}
	} else if (content?.reactionMessage) {
		const reaction: proto.IReaction = {
			...content.reactionMessage,
			key: message.key
		}
		ev.emit('messages.reaction', [
			{
				reaction,
				key: content.reactionMessage?.key!
			}
		])
	} else if (message.messageStubType) {
		const jid = message.key?.remoteJid!
		//let actor = whatsappID (message.participant)
		let participants: {
			jid: string
			phone_number?: string
			username?: string
		}[]

		const emitParticipantsUpdate = (action: ParticipantAction) =>
			ev.emit('group-participants.update', { id: jid, author: message.participant!, participants, action })
		const emitGroupUpdate = (update: Partial<GroupMetadata>) => {
			ev.emit('groups.update', [{ id: jid, ...update, author: message.participant ?? undefined }])
		}

		const emitGroupRequestJoin = (participant: string, action: RequestJoinAction, method: RequestJoinMethod) => {
			ev.emit('group.join-request', { id: jid, author: message.participant!, participant, action, method: method! })
		}

		const participantsIncludesMe = () => participants.find(jid => areJidsSameUser(meId, participants[0].jid))
		const participantsinfo = message.participantInfo

		switch (message.messageStubType) {
			case WAMessageStubType.GROUP_PARTICIPANT_CHANGE_NUMBER:
				participants = message.participantInfo || []
				emitParticipantsUpdate('modify')
				if (cacheControl) {
					caches.groupMetaCache.del(jid)
				}
				break
			case WAMessageStubType.GROUP_PARTICIPANT_LEAVE:
			case WAMessageStubType.GROUP_PARTICIPANT_REMOVE:
				participants = message.participantInfo || []
				emitParticipantsUpdate('remove')
				// mark the chat read only if you left the group
				if (participantsIncludesMe()) {
					chat.readOnly = true
				}
				if (cacheControl) {
					const metadata = caches.groupMetaCache.get(jid) as GroupMetadata

					if (metadata) {
						for (const participant of participants) {
							const index = metadata.participants.findIndex(p => p.lid === participant.jid)

							if (index !== -1) {
								metadata.participants.splice(index, 1)
							}
						}

						metadata.size = metadata.participants.length
						caches.groupMetaCache.set(jid, metadata)
					}
				}
				break
			case WAMessageStubType.GROUP_PARTICIPANT_ADD:
			case WAMessageStubType.GROUP_PARTICIPANT_INVITE:
			case WAMessageStubType.GROUP_PARTICIPANT_ADD_REQUEST_JOIN:
				participants = message.participantInfo || []

				if (participantsIncludesMe()) {
					chat.readOnly = false
				}
				emitParticipantsUpdate('add')

				if (cacheControl) {
					const metadata = caches.groupMetaCache.get(jid) as GroupMetadata
					if (metadata) {
						for (const participant of participants) {
							const exists = metadata.participants.some(p => p.lid === participant.jid || p.id === participant.jid)

							if (!exists) {
								metadata.participants.push({
									id: participant.jid,
									lid: participant.jid,
									jid: participant.phone_number
								})
							}
						}

						metadata.size = metadata.participants.length
						caches.groupMetaCache.set(jid, metadata)
					}
				}

				break
			case WAMessageStubType.GROUP_PARTICIPANT_DEMOTE:
				participants = message.participantInfo || []
				emitParticipantsUpdate('demote')
				if (cacheControl) {
					caches.groupMetaCache.del(jid)
				}
				break
			case WAMessageStubType.GROUP_PARTICIPANT_PROMOTE:
				participants = message.participantInfo || []
				emitParticipantsUpdate('promote')
				if (cacheControl) {
					caches.groupMetaCache.del(jid)
				}
				break
			case WAMessageStubType.GROUP_CHANGE_ANNOUNCE: {
				const announceValue = message.messageStubParameters?.[0]
				const isAnnounce = announceValue === 'true' || announceValue === 'on'
				emitGroupUpdate({ announce: isAnnounce })
				if (cacheControl) {
					caches.groupMetaCache.del(jid)
				}
				break
			}

			case WAMessageStubType.GROUP_CHANGE_RESTRICT: {
				const restrictValue = message.messageStubParameters?.[0]
				const isRestrict = restrictValue === 'true' || restrictValue === 'on'

				emitGroupUpdate({ restrict: isRestrict })

				if (cacheControl) {
					caches.groupMetaCache.del(jid)
				}
				break
			}

			case WAMessageStubType.GROUP_CHANGE_SUBJECT: {
				const name = message.messageStubParameters?.[0]
				chat.name = name

				emitGroupUpdate({ subject: name })

				if (cacheControl) {
					caches.groupMetaCache.del(jid)
				}
				break
			}

			case WAMessageStubType.GROUP_CHANGE_DESCRIPTION: {
				const description = message.messageStubParameters?.[0]
				chat.description = description

				emitGroupUpdate({ desc: description })

				if (cacheControl) {
					caches.groupMetaCache.del(jid)
				}
				break
			}

			case WAMessageStubType.GROUP_CHANGE_INVITE_LINK: {
				const code = message.messageStubParameters?.[0]

				emitGroupUpdate({ inviteCode: code })

				if (cacheControl) {
					caches.groupMetaCache.del(jid)
				}
				break
			}

			case WAMessageStubType.GROUP_MEMBER_ADD_MODE: {
				const mode = message.messageStubParameters?.[0]
				const isMemberAdd = mode === 'all_member_add'

				emitGroupUpdate({ memberAddMode: isMemberAdd })

				if (cacheControl) {
					caches.groupMetaCache.del(jid)
				}
				break
			}

			case WAMessageStubType.GROUP_MEMBERSHIP_JOIN_APPROVAL_MODE: {
				const approvalMode = message.messageStubParameters?.[0]
				const isJoinApproval = approvalMode === 'on'

				emitGroupUpdate({ joinApprovalMode: isJoinApproval })

				if (cacheControl) {
					caches.groupMetaCache.del(jid)
				}
				break
			}

			case WAMessageStubType.GROUP_MEMBERSHIP_JOIN_APPROVAL_REQUEST_NON_ADMIN_ADD: {
				const participant = message.messageStubParameters?.[0] as string
				const action = message.messageStubParameters?.[1] as RequestJoinAction
				const method = message.messageStubParameters?.[2] as RequestJoinMethod
				emitGroupRequestJoin(participant, action, method)
				if (cacheControl) {
					caches.groupMetaCache.del(jid)
				}
				break
			}
			case WAMessageStubType.GROUP_DEACTIVATED: {
				const suspendAction = message.messageStubParameters?.[0]
				if (suspendAction === 'suspended') {
					emitGroupUpdate({ suspended: true })
					if (cacheControl) {
						caches.groupMetaCache.del(jid)
					}
				} else if (suspendAction === 'unsuspended') {
					emitGroupUpdate({ suspended: false })
					if (cacheControl) {
						caches.groupMetaCache.del(jid)
					}
				}
				break
			}

			case WAMessageStubType.GROUP_DELETE: {
				const reason = message.messageStubParameters?.[0]
				emitGroupUpdate({ deleted: true, deleteReason: reason })
				if (cacheControl) {
					caches.groupMetaCache.del(jid)
				}
				break
			}
		}
	} /*  else if(content?.pollUpdateMessage) {
		const creationMsgKey = content.pollUpdateMessage.pollCreationMessageKey!
		// we need to fetch the poll creation message to get the poll enc key
		// TODO: make standalone, remove getMessage reference
		// TODO: Remove entirely
		const pollMsg = await getMessage(creationMsgKey)
		if(pollMsg) {
			const meIdNormalised = jidNormalizedUser(meId)
			const pollCreatorJid = getKeyAuthor(creationMsgKey, meIdNormalised)
			const voterJid = getKeyAuthor(message.key, meIdNormalised)
			const pollEncKey = pollMsg.messageContextInfo?.messageSecret!

			try {
				const voteMsg = decryptPollVote(
					content.pollUpdateMessage.vote!,
					{
						pollEncKey,
						pollCreatorJid,
						pollMsgId: creationMsgKey.id!,
						voterJid,
					}
				)
				ev.emit('messages.update', [
					{
						key: creationMsgKey,
						update: {
							pollUpdates: [
								{
									pollUpdateMessageKey: message.key,
									vote: voteMsg,
									senderTimestampMs: (content.pollUpdateMessage.senderTimestampMs! as Long).toNumber(),
								}
							]
						}
					}
				])
			} catch(err) {
				logger?.warn(
					{ err, creationMsgKey },
					'failed to decrypt poll vote'
				)
			}
		} else {
			logger?.warn(
				{ creationMsgKey },
				'poll creation message not found, cannot decrypt update'
			)
		}
		} */

	if (Object.keys(chat).length > 1) {
		ev.emit('chats.update', [chat])
	}
}

export default processMessage
