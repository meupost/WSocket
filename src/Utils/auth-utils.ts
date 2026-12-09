import NodeCache from '@cacheable/node-cache'
import { randomBytes } from 'crypto'
import { DEFAULT_CACHE_TTLS } from '../Defaults'
import type {
	AuthenticationCreds,
	CacheStore,
	SignalDataSet,
	SignalDataTypeMap,
	SignalKeyStore,
	SignalKeyStoreWithTransaction,
	TransactionCapabilityOptions
} from '../Types'
import { Curve, signedKeyPair } from './crypto'
import { delay, generateRegistrationId } from './generics'
import { ILogger } from './logger'

/**
 * Falha do store de chaves (ler, gravar ou confirmar uma transação). Separa "o armazenamento falhou" de "a chave não
 * existe" e de erros de protocolo, para quem chama decidir sem adivinhar (ex.: não confirmar o recebimento de uma
 * mensagem cuja sessão não foi gravada). Não carrega valores de chave, só a operação e a causa.
 */
export class KeyStoreError extends Error {
	readonly isKeyStoreError = true
	readonly op: 'get' | 'set' | 'commit'
	/** erro original do store (não leva valores de chave) */
	readonly original?: unknown

	constructor(op: 'get' | 'set' | 'commit', original?: unknown, message?: string) {
		super(message || `key store ${op} failed: ${(original as Error)?.message || original}`)
		this.name = 'KeyStoreError'
		this.op = op
		this.original = original
	}
}

/**
 * Commit de transação que esgotou as tentativas. O trabalho da transação JÁ rodou (`afterWork`) e o resultado dele vem
 * junto: quando o trabalho já mandou algo para o servidor (ex.: o relayMessage envia a mensagem dentro da transação),
 * quem chama não deve tratar isso como falha do envio — só a persistência falhou.
 */
export class KeyStoreCommitError extends KeyStoreError {
	readonly afterWork = true
	readonly result: unknown
	readonly mutations: number
	readonly tries: number

	constructor(original: unknown, result: unknown, mutations: number, tries: number) {
		super('commit', original, `failed to commit ${mutations} mutations after ${tries} tries`)
		this.name = 'KeyStoreCommitError'
		this.result = result
		this.mutations = mutations
		this.tries = tries
	}
}

export const isKeyStoreError = (err: unknown): err is KeyStoreError => !!(err as KeyStoreError)?.isKeyStoreError

const asKeyStoreError = (op: 'get' | 'set', err: unknown) => (isKeyStoreError(err) ? err : new KeyStoreError(op, err))

/**
 * Adds caching capability to a SignalKeyStore
 * @param store the store to add caching to
 * @param logger to log trace events
 * @param _cache cache store to use
 */
export function makeCacheableSignalKeyStore(
	store: SignalKeyStore,
	logger?: ILogger,
	_cache?: CacheStore
): SignalKeyStore {
	const cache =
		_cache ||
		(new NodeCache({
			stdTTL: DEFAULT_CACHE_TTLS.SIGNAL_STORE, // 5 minutes
			useClones: false,
			deleteOnExpire: true
		}) as CacheStore)

	function getUniqueId(type: string, id: string) {
		return `${type}.${id}`
	}

	return {
		async get(type, ids) {
			const data: { [_: string]: SignalDataTypeMap[typeof type] } = {}
			const idsToFetch: string[] = []
			for (const id of ids) {
				const item = cache.get<SignalDataTypeMap[typeof type]>(getUniqueId(type, id))
				if (item != null) {
					data[id] = item
				} else {
					idsToFetch.push(id)
				}
			}

			if (idsToFetch.length) {
				logger?.trace({ items: idsToFetch.length }, 'loading from store')
				let fetched: { [_: string]: SignalDataTypeMap[typeof type] }
				try {
					fetched = await store.get(type, idsToFetch)
				} catch (err) {
					// falha de leitura não é "chave ausente"
					throw asKeyStoreError('get', err)
				}

				for (const id of idsToFetch) {
					const item = fetched[id]
					if (item) {
						data[id] = item
						cache.set(getUniqueId(type, id), item)
					}
				}
			}

			return data
		},
		async set(data) {
			let keys = 0
			for (const type in data) {
				for (const id in data[type]) {
					cache.set(getUniqueId(type, id), data[type][id])
					keys += 1
				}
			}

			logger?.trace({ keys }, 'updated cache')

			try {
				await store.set(data)
			} catch (err) {
				// o cache não pode ficar com o que não foi gravado: invalida e a próxima leitura vai ao store
				for (const type in data) {
					for (const id in data[type as keyof SignalDataTypeMap]) {
						cache.del(getUniqueId(type, id))
					}
				}

				logger?.warn({ keys }, 'key store write failed; cache invalidated for those keys')
				throw asKeyStoreError('set', err)
			}
		},
		async clear() {
			cache.flushAll()
			await store.clear?.()
		}
	}
}

/**
 * Adds DB like transaction capability (https://en.wikipedia.org/wiki/Database_transaction) to the SignalKeyStore,
 * this allows batch read & write operations & improves the performance of the lib
 * @param state the key store to apply this capability to
 * @param logger logger to log events
 * @returns SignalKeyStore with transaction capability
 */
export const addTransactionCapability = (
	state: SignalKeyStore,
	logger: ILogger,
	{ maxCommitRetries, delayBetweenTriesMs }: TransactionCapabilityOptions
): SignalKeyStoreWithTransaction => {
	// number of queries made to the DB during the transaction
	// only there for logging purposes
	let dbQueriesInTransaction = 0
	let transactionCache: SignalDataSet = {}
	let mutations: SignalDataSet = {}

	let transactionsInProgress = 0

	const set = (data: SignalDataSet) => {
		if (isInTransaction()) {
			logger.trace({ types: Object.keys(data) }, 'caching in transaction')
			for (const key in data) {
				transactionCache[key] = transactionCache[key] || {}
				Object.assign(transactionCache[key], data[key])

				mutations[key] = mutations[key] || {}
				Object.assign(mutations[key], data[key])
			}
		} else {
			return Promise.resolve(state.set(data)).catch(err => {
				throw asKeyStoreError('set', err)
			})
		}
	}

	return {
		get: async (type, ids) => {
			if (isInTransaction()) {
				const dict = transactionCache[type]
				const idsRequiringFetch = dict ? ids.filter(item => typeof dict[item] === 'undefined') : ids
				// only fetch if there are any items to fetch
				if (idsRequiringFetch.length) {
					dbQueriesInTransaction += 1
					const result = await Promise.resolve(state.get(type, idsRequiringFetch)).catch(err => {
						throw asKeyStoreError('get', err)
					})

					transactionCache[type] ||= {}
					Object.assign(transactionCache[type]!, result)
				}

				return ids.reduce((dict, id) => {
					const value = transactionCache[type]?.[id]
					if (value) {
						dict[id] = value
					}

					return dict
				}, {})
			} else {
				return Promise.resolve(state.get(type, ids)).catch(err => {
					throw asKeyStoreError('get', err)
				})
			}
		},
		set,
		// null is the SignalKeyStore deletion contract, so stores without remove() and open transactions still delete
		remove: async (type, ids) => {
			if (isInTransaction() || !state.remove) {
				await set({ [type]: Object.fromEntries(ids.map(id => [id, null])) })
				return
			}

			await Promise.resolve(state.remove(type, ids)).catch(err => {
				throw asKeyStoreError('set', err)
			})
		},
		isInTransaction,
		async transaction(work) {
			let result: Awaited<ReturnType<typeof work>>
			transactionsInProgress += 1
			if (transactionsInProgress === 1) {
				logger.trace('entering transaction')
			}

			try {
				result = await work()
				// commit if this is the outermost transaction
				if (transactionsInProgress === 1) {
					if (Object.keys(mutations).length) {
						logger.trace('committing transaction')
						// retry mechanism to ensure we've some recovery
						// in case a transaction fails in the first attempt
						let tries = maxCommitRetries
						let lastError: unknown
						let committed = false
						while (tries) {
							tries -= 1

							try {
								await state.set(mutations)
								logger.trace({ dbQueriesInTransaction }, 'committed transaction')
								committed = true
								break
							} catch (error) {
								lastError = error
								logger.warn(`failed to commit ${Object.keys(mutations).length} mutations, tries left=${tries}`)
								if (tries) {
									await delay(delayBetweenTriesMs)
								}
							}
						}

						// tentativas esgotadas: a falha final é reportada (antes resolvia como sucesso). O trabalho já
						// rodou: o resultado vai junto, para quem já enviou algo não tratar como falha do envio.
						if (!committed) {
							throw new KeyStoreCommitError(
								lastError,
								result,
								Object.keys(mutations).length,
								maxCommitRetries
							)
						}
					} else {
						logger.trace('no mutations in transaction')
					}
				}
			} finally {
				transactionsInProgress -= 1
				if (transactionsInProgress === 0) {
					transactionCache = {}
					mutations = {}
					dbQueriesInTransaction = 0
				}
			}

			return result
		}
	}

	function isInTransaction() {
		return transactionsInProgress > 0
	}
}

export const initAuthCreds = (): AuthenticationCreds => {
	const identityKey = Curve.generateKeyPair()
	return {
		noiseKey: Curve.generateKeyPair(),
		pairingEphemeralKeyPair: Curve.generateKeyPair(),
		signedIdentityKey: identityKey,
		signedPreKey: signedKeyPair(identityKey, 1),
		registrationId: generateRegistrationId(),
		advSecretKey: randomBytes(32).toString('base64'),
		processedHistoryMessages: [],
		nextPreKeyId: 1,
		firstUnuploadedPreKeyId: 1,
		accountSyncCounter: 0,
		accountSettings: {
			unarchiveChats: false
		},
		registered: false,
		pairingCode: undefined,
		lastPropHash: undefined,
		routingInfo: undefined,
		nctSalt: undefined
	}
}
