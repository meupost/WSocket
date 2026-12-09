import type { SignalDataSet, SignalKeyStore } from '../Types'
import { addTransactionCapability, makeCacheableSignalKeyStore } from '../Utils'
import logger from '../Utils/logger'

// TCTOKEN-PERSIST-1 (WorkZap), itens b e c — a camada de chaves não pode confirmar o que não foi persistido.
// b) makeCacheableSignalKeyStore: o `set` grava no cache ANTES de aguardar o store; se o store falhar, o cache fica com
//    um valor que não existe no store (o token "existe" até o próximo restart e some).
// c) addTransactionCapability: quando as tentativas de commit se esgotam, `transaction()` resolve como sucesso. A falha
//    final tem de ser reportada — sem confundir com o envio (o relayMessage manda o nó DENTRO da transação: a falha
//    de commit vem DEPOIS do envio e não pode virar reenvio da mensagem).
// Dados sintéticos.

logger.level = 'silent'

type Writes = { calls: number; persisted: SignalDataSet }

const makeStore = (failSets: number): SignalKeyStore & { writes: Writes } => {
	const writes: Writes = { calls: 0, persisted: {} }
	let remainingFailures = failSets
	return {
		writes,
		async get(type, ids) {
			const out: any = {}
			for (const id of ids) {
				const v = (writes.persisted as any)[type]?.[id]
				if (v !== undefined) out[id] = v
			}

			return out
		},
		async set(data) {
			writes.calls += 1
			if (remainingFailures > 0) {
				remainingFailures -= 1
				throw new Error('store indisponível (sintético)')
			}

			for (const type in data) {
				;(writes.persisted as any)[type] ||= {}
				Object.assign((writes.persisted as any)[type], (data as any)[type])
			}
		}
	}
}

const TOKEN = { 'contacts-tc-token': { '990000001@lid': { token: Buffer.from('bytes-sinteticos'), timestamp: '1793000000' } } }

describe('b) makeCacheableSignalKeyStore: o cache só confirma o que foi persistido', () => {
	it('store falha ao gravar: o set rejeita E o cache não fica com o valor não persistido', async () => {
		const store = makeStore(Infinity)
		const cached = makeCacheableSignalKeyStore(store, logger)

		await expect(cached.set(TOKEN as any)).rejects.toThrow('store indisponível')

		const got = await cached.get('contacts-tc-token' as any, ['990000001@lid'])
		expect(got['990000001@lid']).toBeUndefined()
	})

	it('controle: gravou no store, o cache serve a leitura seguinte sem ir ao store', async () => {
		const store = makeStore(0)
		const cached = makeCacheableSignalKeyStore(store, logger)
		await cached.set(TOKEN as any)
		const spy = jest.spyOn(store, 'get')

		const got = await cached.get('contacts-tc-token' as any, ['990000001@lid'])

		expect(got['990000001@lid']).toEqual(TOKEN['contacts-tc-token']['990000001@lid'])
		expect(spy).not.toHaveBeenCalled()
	})
})

describe('c) addTransactionCapability: a falha final do commit é reportada', () => {
	it('tentativas esgotadas: transaction() rejeita (hoje resolve como sucesso) e nada foi persistido', async () => {
		const store = makeStore(Infinity)
		const tx = addTransactionCapability(store, logger, { maxCommitRetries: 2, delayBetweenTriesMs: 1 })

		await expect(
			tx.transaction(async () => {
				await tx.set(TOKEN as any)
				return 'mensagem-enviada'
			})
		).rejects.toThrow()

		expect(store.writes.calls).toBe(2)
		expect(store.writes.persisted).toEqual({})
	})

	it('o erro diz que a falha foi DEPOIS do trabalho e traz o resultado dele (o envio já aconteceu: não reenviar)', async () => {
		const store = makeStore(Infinity)
		const tx = addTransactionCapability(store, logger, { maxCommitRetries: 1, delayBetweenTriesMs: 1 })

		const err: any = await tx
			.transaction(async () => {
				await tx.set(TOKEN as any)
				return 'msg-id-sintetico'
			})
			.then(
				() => null,
				e => e
			)

		expect(err).not.toBeNull()
		expect(err.afterWork).toBe(true)
		expect(err.result).toBe('msg-id-sintetico')
	})

	it('controle: falhou uma vez e gravou na segunda — resolve com o resultado e persiste', async () => {
		const store = makeStore(1)
		const tx = addTransactionCapability(store, logger, { maxCommitRetries: 3, delayBetweenTriesMs: 1 })

		const result = await tx.transaction(async () => {
			await tx.set(TOKEN as any)
			return 'ok-sintetico'
		})

		expect(result).toBe('ok-sintetico')
		expect(store.writes.calls).toBe(2)
		expect((store.writes.persisted as any)['contacts-tc-token']['990000001@lid']).toBeDefined()
	})

	it('controle: erro do próprio trabalho continua sendo o erro do trabalho (não é falha de commit)', async () => {
		const store = makeStore(0)
		const tx = addTransactionCapability(store, logger, { maxCommitRetries: 2, delayBetweenTriesMs: 1 })

		const err: any = await tx
			.transaction(async () => {
				await tx.set(TOKEN as any)
				throw new Error('falha do trabalho (sintético)')
			})
			.then(
				() => null,
				e => e
			)

		expect(err.message).toBe('falha do trabalho (sintético)')
		expect(err.afterWork).toBeUndefined()
		expect(store.writes.calls).toBe(0)
	})
})
