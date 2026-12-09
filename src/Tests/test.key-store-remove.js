const { addTransactionCapability } = require('../Utils/auth-utils')

const logger = { trace: jest.fn(), debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }
const options = { maxCommitRetries: 1, delayBetweenTriesMs: 0 }

const makeStore = withRemove => {
	const data = { session: { a: 'A', b: 'B' } }
	const store = {
		data,
		get: jest.fn(async (type, ids) =>
			Object.fromEntries(ids.filter(id => data[type]?.[id]).map(id => [id, data[type][id]]))
		),
		set: jest.fn(async patch => {
			for (const type in patch) {
				for (const id in patch[type]) {
					if (patch[type][id]) data[type][id] = patch[type][id]
					else delete data[type][id]
				}
			}
		})
	}
	if (withRemove) {
		store.remove = jest.fn(async (type, ids) => ids.forEach(id => delete data[type][id]))
	}
	return store
}

describe('key store remove', () => {
	it('uses the store remove when available', async () => {
		const store = makeStore(true)
		await addTransactionCapability(store, logger, options).remove('session', ['a'])

		expect(store.remove).toHaveBeenCalledWith('session', ['a'])
		expect(store.data.session).toEqual({ b: 'B' })
	})

	it('deletes through set(null) when the store has no remove', async () => {
		const store = makeStore(false)
		await addTransactionCapability(store, logger, options).remove('session', ['a'])

		expect(store.set).toHaveBeenCalledWith({ session: { a: null } })
		expect(store.data.session).toEqual({ b: 'B' })
	})

	it('removes inside a transaction and commits the deletion', async () => {
		const store = makeStore(true)
		const keys = addTransactionCapability(store, logger, options)

		await keys.transaction(async () => {
			await keys.remove('session', ['a'])
			expect(await keys.get('session', ['a', 'b'])).toEqual({ b: 'B' })
		}, 'test')

		expect(store.remove).not.toHaveBeenCalled()
		expect(store.data.session).toEqual({ b: 'B' })
	})

	it('propagates a failed remove', async () => {
		const store = makeStore(true)
		store.remove.mockRejectedValueOnce(new Error('db down'))

		await expect(addTransactionCapability(store, logger, options).remove('session', ['a'])).rejects.toThrow('db down')
	})
})
