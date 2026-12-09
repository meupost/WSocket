import { createHmac } from 'crypto'
import type { SignalDataTypeMap, SignalKeyStore } from '../Types'
import type { BinaryNode } from '../WABinary'
import { getBinaryNodeChild, getBinaryNodeChildren, isJidUser, isLidUser, jidNormalizedUser } from '../WABinary'
import caches from './cache-utils'

// See TCTOKEN.md for pinned upstream references and compatibility decisions.
const TC_TOKEN_BUCKET_DURATION = 604800
const TC_TOKEN_NUM_BUCKETS = 4
type TcTokenEntry = SignalDataTypeMap['contacts-tc-token']
type LidResolver = (jid: string) => Promise<string | null | undefined>
type TokenAddress = { jid: string; lid?: string; getLIDForPN?: LidResolver }

const validTimestamp = (value: unknown): number | undefined => {
	if (typeof value !== 'number' && typeof value !== 'string') return
	const timestamp = Number(value)
	return Number.isSafeInteger(timestamp) && timestamp > 0 ? timestamp : undefined
}

export function isTcTokenExpired(timestamp: number | string | null | undefined): boolean {
	const ts = validTimestamp(timestamp)
	if (ts === undefined) return true
	const currentBucket = Math.floor(Date.now() / 1000 / TC_TOKEN_BUCKET_DURATION)
	return ts < (currentBucket - (TC_TOKEN_NUM_BUCKETS - 1)) * TC_TOKEN_BUCKET_DURATION
}

export function shouldSendNewTcToken(senderTimestamp: number | undefined): boolean {
	const ts = validTimestamp(senderTimestamp)
	if (ts === undefined) return true
	return Math.floor(Date.now() / 1000 / TC_TOKEN_BUCKET_DURATION) > Math.floor(ts / TC_TOKEN_BUCKET_DURATION)
}

export function isTcTokenUser(jid: string): boolean {
	const normalized = jidNormalizedUser(jid)
	const user = normalized.split('@')[0]
	return (
		!!user &&
		user !== '0' &&
		!!(isJidUser(normalized) || isLidUser(normalized)) &&
		!/^1313555\d{4}$|^131655500\d{2}$/.test(user)
	)
}

// Serialize short read/merge/write operations for each auth store. Never wait
// for a network IQ under this lock. Discarded stores can be garbage-collected.
const storeStates = new WeakMap<
	SignalKeyStore,
	{
		tail: Promise<unknown>
		issuances: Map<string, Promise<void>>
	}
>()
const stateFor = (keys: SignalKeyStore) => {
	let state = storeStates.get(keys)
	if (!state) {
		state = { tail: Promise.resolve(), issuances: new Map() }
		storeStates.set(keys, state)
	}
	return state
}
const withTokenStore = <T>(keys: SignalKeyStore, work: () => Promise<T>): Promise<T> => {
	const state = stateFor(keys)
	const task = state.tail.then(work)
	state.tail = task.catch(() => undefined)
	return task
}

async function tokenAddress({ jid, lid, getLIDForPN }: TokenAddress) {
	const original = jidNormalizedUser(jid)
	if (!isTcTokenUser(original)) return { original, canonical: original }
	if (isLidUser(original)) return { original, canonical: original }
	const cached = caches.lidCache.get(original)
	let mapped =
		lid && isLidUser(jidNormalizedUser(lid))
			? lid
			: typeof cached === 'string' && isLidUser(jidNormalizedUser(cached))
				? cached
				: undefined
	if (!mapped && getLIDForPN) mapped = (await getLIDForPN(original)) || undefined
	const normalized = mapped && jidNormalizedUser(mapped)
	const canonical = normalized && isLidUser(normalized) ? normalized : original
	return { original, canonical }
}

function mergeEntries(existing: TcTokenEntry | undefined, incoming: Partial<TcTokenEntry>): TcTokenEntry {
	const merged: TcTokenEntry = { ...existing, token: Buffer.from(existing?.token || []) }
	const incomingTs = validTimestamp(incoming.timestamp)
	const existingTs = validTimestamp(existing?.timestamp)
	if (
		incoming.token?.length &&
		incomingTs !== undefined &&
		(!merged.token.length || existingTs === undefined || incomingTs >= existingTs)
	) {
		merged.token = Buffer.from(incoming.token)
		merged.timestamp = String(incomingTs)
	}
	const senderTs = validTimestamp(incoming.senderTimestamp)
	if (senderTs !== undefined && senderTs > (validTimestamp(existing?.senderTimestamp) || 0)) {
		merged.senderTimestamp = senderTs
	}
	return merged
}

async function readEntry(keys: SignalKeyStore, original: string, canonical: string) {
	const data = await keys.get('contacts-tc-token', original === canonical ? [canonical] : [canonical, original])
	let entry = data[canonical]
	// Migrate legacy PN records when their mapping is learned. Merge the two
	// timestamps independently and remove the alias to prevent stale resurrection.
	if (original !== canonical && data[original]) {
		entry = mergeEntries(entry, data[original])
		await keys.set({ 'contacts-tc-token': { [canonical]: entry, [original]: null } })
	}
	return entry
}

export async function mergeTcToken({
	keys,
	token,
	timestamp,
	senderTimestamp,
	...address
}: TokenAddress & {
	keys: SignalKeyStore
	token?: Uint8Array
	timestamp?: number | string | null
	senderTimestamp?: number | null
}) {
	const { original, canonical } = await tokenAddress(address)
	if (!isTcTokenUser(canonical)) return
	return withTokenStore(keys, async () => {
		const existing = await readEntry(keys, original, canonical)
		const incomingTs = validTimestamp(timestamp)
		const senderTs = validTimestamp(senderTimestamp)
		if ((!token?.length || incomingTs === undefined) && senderTs === undefined) return
		const entry = mergeEntries(existing, {
			token: token && Buffer.from(token),
			timestamp: incomingTs === undefined ? undefined : String(incomingTs),
			senderTimestamp: senderTs
		})
		await keys.set({ 'contacts-tc-token': { [canonical]: entry } })
		return { jid: canonical, entry }
	})
}

export async function getTcToken({ keys, ...address }: TokenAddress & { keys: SignalKeyStore }) {
	const { original, canonical } = await tokenAddress(address)
	if (!isTcTokenUser(canonical)) return
	return withTokenStore(keys, async () => {
		let entry: TcTokenEntry | undefined = await readEntry(keys, original, canonical)
		if (entry?.token?.length && isTcTokenExpired(entry.timestamp)) {
			const senderTimestamp = validTimestamp(entry.senderTimestamp)
			entry = senderTimestamp === undefined ? undefined : { token: Buffer.alloc(0), senderTimestamp }
			await keys.set({ 'contacts-tc-token': { [canonical]: entry || null } })
		}
		return { jid: canonical, entry }
	})
}

export async function buildTcTokenFromJid({
	authState,
	baseContent = [],
	...address
}: TokenAddress & {
	baseContent?: BinaryNode[]
	authState: { keys: SignalKeyStore }
}): Promise<BinaryNode[] | undefined> {
	try {
		const stored = await getTcToken({ ...address, keys: authState.keys })
		if (stored?.entry?.token.length) {
			baseContent.push({ tag: 'tctoken', attrs: {}, content: stored.entry.token })
		}
	} catch {
		// Preserve the existing optional-token helper contract.
	}
	return baseContent.length ? baseContent : undefined
}

export async function storeTcTokensFromIqResult({
	result,
	fallbackJid,
	keys,
	lid,
	getLIDForPN,
	onNewJidStored
}: {
	result: BinaryNode
	fallbackJid: string
	keys: SignalKeyStore
	lid?: string
	getLIDForPN?: LidResolver
	onNewJidStored?: (jid: string) => void
}) {
	const stored: { jid: string; entry: TcTokenEntry }[] = []
	const tokensNode = getBinaryNodeChild(result, 'tokens')
	if (!tokensNode) return stored
	for (const node of getBinaryNodeChildren(tokensNode, 'token')) {
		if (node.attrs.type !== 'trusted_contact' || !(node.content instanceof Uint8Array)) continue
		// In a notification the child's jid may be OUR device, not the peer.
		const value = await mergeTcToken({
			keys,
			jid: fallbackJid || node.attrs.jid,
			lid,
			getLIDForPN,
			token: node.content,
			timestamp: node.attrs.t
		})
		if (value) {
			stored.push(value)
			onNewJidStored?.(value.jid)
		}
	}
	return stored
}

export async function issueTcTokenIfNeeded({
	keys,
	issue,
	...address
}: TokenAddress & {
	keys: SignalKeyStore
	issue: (jid: string, timestamp: number) => Promise<unknown>
}): Promise<void> {
	const { original, canonical } = await tokenAddress(address)
	if (!isTcTokenUser(canonical)) return
	const state = stateFor(keys)
	const pending = state.issuances.get(canonical)
	if (pending) return pending
	const task = (async () => {
		const entry = await withTokenStore(keys, () => readEntry(keys, original, canonical))
		if (!shouldSendNewTcToken(entry?.senderTimestamp)) return
		const timestamp = Math.floor(Date.now() / 1000)
		await issue(original, timestamp)
		// A successful IQ need not contain bytes. Its echo is not a received
		// peer token. Keep that token untouched and record our issuance only.
		await mergeTcToken({ keys, jid: original, lid: canonical, senderTimestamp: timestamp })
	})()
	state.issuances.set(canonical, task)
	try {
		await task
	} finally {
		state.issuances.delete(canonical)
	}
}

export function computeCsToken(nctSalt: Uint8Array | Buffer, recipientLid: string): Uint8Array {
	const normalized = jidNormalizedUser(recipientLid)
	if (!isLidUser(normalized) || !normalized.split('@')[0]) throw new Error('cstoken requires a recipient LID')
	const hmac = createHmac('sha256', Buffer.from(nctSalt))
	hmac.update(normalized, 'utf8')
	return new Uint8Array(hmac.digest())
}
