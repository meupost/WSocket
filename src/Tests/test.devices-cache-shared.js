// MSG-ABSENT-119-1 — cache de aparelhos POR CONEXÃO. Antes: `caches.devicesCache` era um só para o processo
// (Utils/cache-utils.ts, TTL 1000 s, chave = só o usuário). Ao enviar, a conexão consulta o PRÓPRIO usuário
// (Socket/messages-send.ts: `getUSyncDevices([jid, meId])` por número, `[jid, meLid]` por LID) e grava a lista dele já
// SEM o próprio aparelho (`extractDeviceJids`, Utils/signal.ts:151-152). Outra conexão do mesmo processo que enviasse
// para esse usuário dentro do TTL lia essa entrada e não cifrava para o aparelho dele → "Message absent from node".
// Cada caso olha os destinatários (`to`) do objeto que o sendNode de cada conexão recebeu. Dados sintéticos.
const { EventEmitter } = require('events')
jest.mock('../Socket/newsletter', () => ({ makeNewsletterSocket: jest.fn() }))
const { makeNewsletterSocket } = require('../Socket/newsletter')
const { makeMessagesSocket } = require('../Socket/messages-send')
const { makeMessagesRecvSocket } = require('../Socket/messages-recv')
const caches = require('../Utils/cache-utils').default

// A = "119" (aparelho 5 é o WorkZap da A); B = "pessoal" (aparelho 3 é o WorkZap da B). Sintéticos.
const A = { name: 'A', pn: '5500000000119', lid: '900000000119', dev: 5 }
const B = { name: 'B', pn: '5500000000001', lid: '900000000001', dev: 3 }
const FORMS = {
	número: { to: x => `${x.pn}@s.whatsapp.net`, user: x => x.pn },
	LID: { to: x => `${x.lid}@lid`, user: x => x.lid }
}
// o que o servidor responde na consulta de aparelhos: aparelho 0 (o celular) e o aparelho do WorkZap
const DEVICE_LISTS = { [A.pn]: [0, A.dev], [A.lid]: [0, A.dev], [B.pn]: [0, B.dev], [B.lid]: [0, B.dev] }
const NOW = Date.UTC(2026, 10, 5, 12, 0, 0)
let sent, now

const lowerFor = owner => {
	const ev = new EventEmitter()
	ev.buffer = jest.fn()
	ev.flush = jest.fn()
	const ws = new EventEmitter()
	ws.isOpen = true
	const deviceQueries = []
	return {
		deviceQueries,
		ev,
		ws,
		sendNode: jest.fn(async node => {
			sent.push({ from: owner.name, node })
		}),
		query: jest.fn(async () => ({ tag: 'iq', attrs: { type: 'result' } })),
		authState: {
			keys: {
				get: jest.fn(async (type, ids) => (type === 'session' ? Object.fromEntries(ids.map(id => [id, { established: true }])) : {})),
				set: jest.fn(async () => undefined),
				transaction: async work => work()
			},
			creds: { me: { id: `${owner.pn}:${owner.dev}@s.whatsapp.net`, lid: `${owner.lid}:${owner.dev}@lid` } }
		},
		signalRepository: {
			jidToSignalProtocolAddress: jid => jid,
			encryptMessage: jest.fn(async () => ({ type: 'msg', ciphertext: Buffer.from('encrypted') }))
		},
		processingMutex: { mutex: work => work() },
		executeUSyncQuery: jest.fn(async query => {
			if (query.users.some(u => u.phone)) return { list: [] } // consulta de LID: sem mapeamento
			for (const u of query.users) deviceQueries.push(u.id.split('@')[0])
			return {
				list: query.users.map(u => ({
					id: u.id,
					devices: { deviceList: (DEVICE_LISTS[u.id.split('@')[0]] || [0]).map(d => (d === 0 ? { id: 0 } : { id: d, keyIndex: 1 })) }
				}))
			}
		}),
		onUnexpectedError: jest.fn(),
		upsertMessage: jest.fn()
	}
}
const config = () => ({
	logger: Object.fromEntries(['trace', 'debug', 'info', 'warn', 'error'].map(k => [k, jest.fn()])),
	patchMessageBeforeSending: async m => m,
	shouldIgnoreJid: () => false
})
const connect = (owner, make = makeMessagesSocket) => {
	const lower = lowerFor(owner)
	makeNewsletterSocket.mockReturnValueOnce(lower)
	return { sock: make(config()), lower }
}
const send = (from, to, form, id) => from.sock.relayMessage(FORMS[form].to(to), { conversation: 'sintético' }, { messageId: id })
// destinatários (usuário:aparelho) do último objeto que `owner` entregou ao sendNode
const recipients = owner => {
	const { node } = sent.filter(s => s.from === owner.name).pop()
	return node.content.find(n => n.tag === 'participants').content.map(n => n.attrs.jid.replace(/@.*$/, ''))
}
const dev = (x, form, d) => (d === 0 ? FORMS[form].user(x) : `${FORMS[form].user(x)}:${d}`)

describe('direct-message pre-key addressing', () => {
	const pn = FORMS.número.to(A)
	const lid = FORMS.LID.to(A)
	const ownLid = FORMS.LID.to(B)
	const device = (jid, id) => jid.replace('@', `:${id}@`)
	const leaf = (tag, size) => ({ tag, attrs: {}, content: Buffer.alloc(size, 1) })

	test.each([
		['known mapping', pn, lid, lid, false],
		['already LID', lid, undefined, lid, false],
		['unmapped phone', pn, undefined, pn, false],
		['invalid mapping', pn, '@lid', pn, false],
		['sender without LID', pn, lid, lid, true]
	])('%s: query, install and encrypt for the same devices', async (_, to, mapping, expected, noOwnLid) => {
		const b = connect(B)
		if (noOwnLid) delete b.lower.authState.creds.me.lid
		if (mapping) caches.lidCache.set(pn, mapping)
		const sessions = new Set()
		const expectedAddresses = [expected, device(expected, A.dev), noOwnLid ? FORMS.número.to(B) : ownLid]
		const repo = b.lower.signalRepository
		b.lower.authState.keys.get.mockImplementation(async (type, ids) =>
			type === 'session' ? Object.fromEntries(ids.filter(id => sessions.has(id)).map(id => [id, {}])) : {})
		repo.injectE2ESession = jest.fn(async ({ jid }) => { sessions.add(jid) })
		repo.encryptMessage.mockImplementation(async ({ jid }) => {
			expect(sessions.has(jid)).toBe(true)
			return { type: 'msg', ciphertext: Buffer.from('fixture') }
		})
		b.lower.query.mockImplementation(async iq => {
			if (iq.attrs.xmlns !== 'encrypt') return { tag: 'iq', attrs: { type: 'result' } }
			const users = iq.content[0].content.map(n => n.attrs.jid)
			expect([...users].sort()).toEqual([...expectedAddresses].sort())
			const content = users.map(jid => ({ tag: 'user', attrs: { jid }, content: [
				leaf('registration', 4), leaf('identity', 32),
				{ tag: 'skey', attrs: {}, content: [leaf('id', 3), leaf('value', 32), leaf('signature', 64)] }
			] }))
			return { tag: 'iq', attrs: {}, content: [{ tag: 'list', attrs: {}, content }] }
		})
		await b.sock.relayMessage(to, { conversation: 'teste' }, { messageId: 'first' })
		await b.sock.relayMessage(to, { imageMessage: { mimetype: 'image/jpeg' } }, { messageId: 'next' })
		expect(b.lower.query.mock.calls.filter(([iq]) => iq.attrs.xmlns === 'encrypt')).toHaveLength(1)
		expect(repo.injectE2ESession).toHaveBeenCalledTimes(expectedAddresses.length)
		expect(b.lower.sendNode).toHaveBeenCalledTimes(2)
		expect(sent.map(s => s.node.attrs.to)).toEqual([to, to])
		if (mapping === '@lid') expect(sent[0].node.attrs.peer_recipient_lid).toBeUndefined()
	})

	test('does not borrow another device’s LID', () => {
		const { convertlidDevice } = require('../Utils/messages')
		const ownPn = FORMS.número.to(B)
		const other = '5500000000333:2@s.whatsapp.net'
		expect(convertlidDevice(other, lid, ownPn, ownLid, pn)).toBe(other)
		expect(convertlidDevice(device(ownLid, 2), lid, ownPn, ownLid, pn)).toBe(device(ownLid, 2))
		expect(convertlidDevice(ownPn, lid, ownPn, undefined, pn)).toBe(ownPn)
	})

	test('resolves a new mapping once and reuses an established session without fetching keys', async () => {
		const b = connect(B)
		const discover = b.lower.executeUSyncQuery.getMockImplementation()
		b.lower.executeUSyncQuery.mockImplementation(async query =>
			query.users.some(u => u.phone === A.pn)
				? { list: [{ id: pn, lid }] }
				: discover(query))
		await send(b, A, 'número', 'first')
		await send(b, A, 'número', 'second')
		const contactQueries = b.lower.executeUSyncQuery.mock.calls.filter(([q]) => q.users.some(u => u.phone === A.pn))
		expect(contactQueries).toHaveLength(1)
		expect(b.lower.query.mock.calls.filter(([q]) => q.attrs.xmlns === 'encrypt')).toHaveLength(0)
		expect(b.lower.signalRepository.encryptMessage).toHaveBeenCalledWith(expect.objectContaining({ jid: device(lid, A.dev) }))
		expect(b.lower.sendNode).toHaveBeenCalledTimes(2)
	})

	test('a slow key query on one socket does not block another; a timeout does not resend', async () => {
		const a = connect(A)
		const b = connect(B)
		caches.lidCache.set(pn, lid)
		b.lower.authState.keys.get.mockResolvedValue({})
		let started, failQuery
		const inQuery = new Promise(resolve => { started = resolve })
		const pending = new Promise((_, reject) => { failQuery = reject })
		b.lower.query.mockImplementation(async () => { started(); return pending })
		const blocked = send(b, A, 'número', 'delayed')
		await inQuery
		await send(a, B, 'número', 'independent')
		expect(a.lower.sendNode).toHaveBeenCalledTimes(1)
		failQuery(new Error('Timed Out'))
		await expect(blocked).rejects.toThrow('Timed Out')
		expect(b.lower.query).toHaveBeenCalledTimes(1)
		expect(b.lower.sendNode).not.toHaveBeenCalled()
		b.lower.authState.keys.get.mockImplementation(async (type, ids) =>
			type === 'session' ? Object.fromEntries(ids.map(id => [id, {}])) : {})
		await send(b, A, 'número', 'after-timeout')
		expect(b.lower.sendNode).toHaveBeenCalledTimes(1)
	})
})

describe.each(Object.keys(FORMS))('renovação após rejeição das chaves (%s)', form => {
	const target = FORMS[form].to(A)
	const stale = { jid: target, user: FORMS[form].user(A), device: 9 }
	const setup = () => {
		const b = connect(B)
		b.sock.devicesCache.set(target, [stale])
		return b
	}
	const rejected = () => new (require('@hapi/boom').Boom)('bad-request', { data: 400 })
	const missStale = (type, ids) => type === 'session'
		? Object.fromEntries(ids.filter(id => !id.includes(':9')).map(id => [id, {}]))
		: {}

	test('cache desativado consulta aparelhos mesmo com entrada existente', async () => {
		const b = setup()
		await b.sock.relayMessage(target, { conversation: 'teste' }, { messageId: 'bypass', useUserDevicesCache: false })
		expect(recipients(B)).toContain(dev(A, form, A.dev))
		expect(recipients(B)).not.toContain(dev(A, form, 9))
	})

	test('uma consulta rejeitada renova a lista antes do único envio', async () => {
		const b = setup()
		b.lower.authState.keys.get.mockImplementation(missStale)
		b.lower.query.mockRejectedValueOnce(rejected())
		await send(b, A, form, 'refresh')
		expect(b.lower.deviceQueries.filter(user => user === stale.user)).toHaveLength(1)
		expect(b.lower.sendNode).toHaveBeenCalledTimes(1)
		expect(recipients(B)).toContain(dev(A, form, A.dev))
		expect(recipients(B)).not.toContain(dev(A, form, 9))
	})

	test('segunda rejeição termina sem enviar', async () => {
		const b = setup()
		b.lower.authState.keys.get.mockResolvedValue({})
		b.lower.query.mockRejectedValue(rejected())
		await expect(send(b, A, form, 'reject')).rejects.toThrow('bad-request')
		expect(b.lower.query).toHaveBeenCalledTimes(2)
		expect(b.lower.sendNode).not.toHaveBeenCalled()
	})

	test('lista renovada sem destinatário não envia apenas ao remetente', async () => {
		const b = setup()
		b.lower.authState.keys.get.mockImplementation(missStale)
		b.lower.query.mockRejectedValueOnce(rejected())
		b.lower.executeUSyncQuery.mockResolvedValue({ list: [] })
		await expect(send(b, A, form, 'empty')).rejects.toThrow('No recipient devices')
		expect(b.lower.sendNode).not.toHaveBeenCalled()
	})

	test('falha ao transmitir não repete o envio', async () => {
		const b = setup()
		b.lower.sendNode.mockRejectedValueOnce(rejected())
		await expect(send(b, A, form, 'transmit')).rejects.toThrow('bad-request')
		expect(b.lower.sendNode).toHaveBeenCalledTimes(1)
		expect(b.lower.deviceQueries).not.toContain(stale.user)
	})
})

beforeEach(() => {
	caches.lidCache.flushAll()
	sent = []
	now = NOW
	jest.spyOn(Date, 'now').mockImplementation(() => now)
})
afterEach(() => jest.restoreAllMocks())

describe.each(['número', 'LID'])('isolamento por conexão no mesmo processo — endereçamento por %s', form => {
	test('controle: sem envio prévio, B cifra para os 2 aparelhos de A e não para o próprio', async () => {
		const b = connect(B)
		await send(b, A, form, 'B-1')
		expect(recipients(B)).toEqual(expect.arrayContaining([dev(A, form, 0), dev(A, form, A.dev)]))
		expect(recipients(B)).not.toContain(dev(B, form, B.dev))
	})

	test('A → B e depois B → A: B cifra para o aparelho do WorkZap de A e não para o próprio', async () => {
		const a = connect(A)
		const b = connect(B)
		await send(a, B, form, 'A-1')
		expect(recipients(A)).toEqual(expect.arrayContaining([dev(B, form, 0), dev(B, form, B.dev)]))
		expect(recipients(A)).not.toContain(dev(A, form, A.dev))
		await send(b, A, form, 'B-1')
		expect(recipients(B)).toEqual(expect.arrayContaining([dev(A, form, 0), dev(A, form, A.dev)]))
		expect(recipients(B)).not.toContain(dev(B, form, B.dev))
	})

	test('B → A e depois A → B: A cifra para o aparelho do WorkZap de B e não para o próprio', async () => {
		const a = connect(A)
		const b = connect(B)
		await send(b, A, form, 'B-1')
		await send(a, B, form, 'A-1')
		expect(recipients(A)).toEqual(expect.arrayContaining([dev(B, form, 0), dev(B, form, B.dev)]))
		expect(recipients(A)).not.toContain(dev(A, form, A.dev))
	})

	test('o próprio celular do remetente continua recebendo a cópia (aparelho 0 do próprio usuário)', async () => {
		const a = connect(A)
		await send(a, B, form, 'A-1')
		expect(recipients(A)).toContain(dev(A, form, 0))
	})
})

describe('validade e independência do cache', () => {
	test('a mesma conexão reaproveita a lista dentro de 1000 s e consulta de novo depois', async () => {
		const b = connect(B)
		await send(b, A, 'número', 'B-1')
		now = NOW + 999 * 1000
		await send(b, A, 'número', 'B-2')
		expect(b.lower.deviceQueries.filter(u => u === A.pn)).toHaveLength(1)
		now = NOW + 1001 * 1000
		await send(b, A, 'número', 'B-3')
		expect(b.lower.deviceQueries.filter(u => u === A.pn)).toHaveLength(2)
	})

	test('uma conexão consulta a lista mesmo que a outra já a tenha (caches independentes)', async () => {
		const a = connect(A)
		const b = connect(B)
		await send(a, B, 'número', 'A-1') // A consultou A (o próprio) e B
		await send(b, A, 'número', 'B-1')
		expect(b.lower.deviceQueries).toEqual(expect.arrayContaining([A.pn, B.pn])) // B consultou por conta própria
		await send(a, B, 'número', 'A-2')
		expect(a.lower.deviceQueries.filter(u => u === B.pn)).toHaveLength(1) // o envio de B não mexeu no cache de A
	})

	test("notificação 'devices' (add) apaga a entrada só no cache da conexão que a recebeu", async () => {
		const a = connect(A)
		const b = connect(B, makeMessagesRecvSocket)
		await send(a, B, 'número', 'A-1')
		await send(b, A, 'número', 'B-1')
		b.lower.ws.emit('CB:notification', {
			tag: 'notification',
			attrs: { id: 'n1', from: `${A.pn}@s.whatsapp.net`, type: 'devices', t: String(Math.floor(NOW / 1000)) },
			content: [{ tag: 'add', attrs: {}, content: [{ tag: 'device', attrs: { jid: `${A.pn}:7@s.whatsapp.net` } }] }]
		})
		await new Promise(resolve => setImmediate(resolve))
		await send(b, A, 'número', 'B-2')
		expect(b.lower.deviceQueries.filter(u => u === A.pn)).toHaveLength(2) // B consultou de novo
		await send(a, B, 'número', 'A-2')
		expect(a.lower.deviceQueries.filter(u => u === A.pn)).toHaveLength(1) // o cache de A não foi tocado
	})

	test('fechar a conexão fecha o cache dela', () => {
		const a = connect(A)
		expect(typeof (a.sock.devicesCache && a.sock.devicesCache.close)).toBe('function')
		const close = jest.spyOn(a.sock.devicesCache, 'close')
		a.lower.ev.emit('connection.update', { connection: 'close' })
		expect(close).toHaveBeenCalledTimes(1)
	})
})
