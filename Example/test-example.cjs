// Teste offline: importa o exemplo sem conectar e captura os payloads dos comandos.
const assert = require('assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { createExampleCommands, createExampleMessageStore, readButtonResponse, formatCommandHelp } = require('./example')
const { proto } = require('../src')

const sent = []
const relayed = []
const remembered = []
const jid = '5511999999999@s.whatsapp.net'
let sequence = 0
const sock = {
	user: { id: '5511888888888:1@s.whatsapp.net', lid: '12345:1@lid' },
	sendMessage: async (target, payload, options) => {
		sent.push({ jid: target, payload, options })
		return {
			key: { id: `mock-${++sequence}`, remoteJid: target, fromMe: true },
			message: { conversation: payload.text || 'Exemplo' }
		}
	},
	relayMessage: async (target, message, options) => {
		relayed.push({ jid: target, message, options })
	},
	waUploadToServer: async () => ({ directPath: '/offline-test', mediaUrl: 'https://example.invalid/offline-test' }),
	groupInviteCode: async () => 'DEMO-CODE',
	groupMetadata: async () => ({ subject: 'Grupo de teste' }),
	resyncAppState: async () => {}
}
const commands = createExampleCommands(sock, { remember: m => remembered.push(m), wait: async () => {} })
const context = (target = jid) => ({
	jid: target,
	args: [],
	message: { key: { remoteJid: target, id: 'incoming', fromMe: false }, message: { conversation: '!text' } }
})
const run = async (name, target) => {
	sent.length = 0
	relayed.length = 0
	remembered.length = 0
	await commands.get(name).run(context(target))
}
const nativeButtons = () => relayed[0].message.interactiveMessage.nativeFlowMessage.buttons
const tests = []
const test = (name, fn) => tests.push({ name, fn })

test('ajuda lista todo comando registrado', () => {
	const help = formatCommandHelp(commands)
	for (const command of commands.keys()) assert.ok(help.includes(`${command} - `), command)
	for (const required of [
		'!todostipos',
		'!template',
		'!buttonwebview',
		'!pixboleto',
		'!boleto',
		'!buttonsimage',
		'!buttonsvideo',
		'!interactive'
	])
		assert.ok(commands.has(required))
})
test('tres formatos enviam tres mensagens com tres botoes cada', async () => {
	await run('!tresformatos')
	assert.equal(sent.length, 1)
	assert.equal(relayed.length, 2)
	assert.deepEqual(
		nativeButtons().map(b => b.name),
		['cta_copy', 'cta_url', 'cta_call']
	)
	assert.equal(sent[0].payload.buttons.length, 3)
	assert.deepEqual(
		relayed[1].message.interactiveMessage.nativeFlowMessage.buttons.map(b => b.name),
		['quick_reply', 'quick_reply', 'quick_reply']
	)
	assert.equal(remembered.length, 3)
	for (const item of relayed) assert.ok(item.options.messageId)
})
test('video antigo preserva midia e tres botoes', async () => {
	await run('!buttonsvideo')
	assert.ok(Buffer.isBuffer(sent[0].payload.video))
	assert.equal(sent[0].payload.buttons.length, 3)
	assert.ok(!sent[0].payload.interactiveButtons)
})
test('webview helper e payload explicito sao equivalentes', async () => {
	await run('!buttonwebview')
	const helper = JSON.parse(sent[0].payload.interactiveButtons[0].buttonParamsJson)
	await run('!webviewrelay')
	const raw = JSON.parse(nativeButtons()[0].buttonParamsJson)
	assert.deepEqual(raw, helper)
	assert.equal(raw.webview_interaction, true)
	assert.equal(raw.webview_presentation, 'full')
})
test('PIX + boleto tem PDF; somente boleto nao inclui PIX', async () => {
	await run('!pixboleto')
	const m = relayed[0].message.interactiveMessage
	assert.equal(m.header.documentMessage.mimetype, 'application/pdf')
	assert.equal(m.header.hasMediaAttachment, true)
	assert.ok(!m.header.title)
	assert.equal(nativeButtons()[0].name, 'review_and_pay')
	const payment = JSON.parse(nativeButtons()[0].buttonParamsJson)
	assert.deepEqual(
		payment.payment_settings.map(p => p.type),
		['pix_static_code', 'boleto']
	)
	assert.equal(payment.total_amount.value, 15000)
	assert.equal(payment.order.status, 'payment_requested')
	await run('!boleto')
	assert.deepEqual(
		JSON.parse(nativeButtons()[0].buttonParamsJson).payment_settings.map(p => p.type),
		['boleto']
	)
})
test('editar e apagar usam a chave da propria mensagem de teste', async () => {
	await run('!edit')
	assert.equal(sent.length, 2)
	assert.equal(sent[1].payload.edit.fromMe, true)
	assert.notEqual(sent[1].payload.edit.id, 'incoming')
	await run('!delete')
	assert.equal(sent[1].payload.delete.fromMe, true)
	assert.notEqual(sent[1].payload.delete.id, 'incoming')
})
test('parser reconhece quatro respostas e tolera JSON invalido', () => {
	assert.equal(readButtonResponse({ buttonsResponseMessage: { selectedButtonId: 'a' } }).id, 'a')
	assert.equal(readButtonResponse({ listResponseMessage: { singleSelectReply: { selectedRowId: 'b' } } }).id, 'b')
	assert.equal(readButtonResponse({ templateButtonReplyMessage: { selectedId: 'c' } }).id, 'c')
	assert.deepEqual(
		readButtonResponse({ interactiveResponseMessage: { nativeFlowResponseMessage: { paramsJson: '{"id":"d"}' } } })
			.params,
		{ id: 'd' }
	)
	assert.equal(
		readButtonResponse({ interactiveResponseMessage: { nativeFlowResponseMessage: { paramsJson: '{' } } }).params,
		'{'
	)
	assert.equal(readButtonResponse({ conversation: '!help' }), undefined)
})
test('store devolve copias, persiste buffers e limita o historico', () => {
	const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'hineken-example-test-'))
	try {
		const store = createExampleMessageStore(temp, 2)
		const key = { remoteJid: jid, id: 'one' }
		store.remember({ key, message: { imageMessage: { mediaKey: Buffer.from([1, 2, 3]) } } })
		store.get(key).imageMessage.mediaKey[0] = 99
		assert.equal(store.get(key).imageMessage.mediaKey[0], 1)
		assert.deepEqual(createExampleMessageStore(temp, 2).get(key).imageMessage.mediaKey, Buffer.from([1, 2, 3]))
		for (const id of ['two', 'three']) store.remember({ key: { remoteJid: jid, id }, message: { conversation: id } })
		assert.equal(store.get(key), undefined)
	} finally {
		if (
			path.dirname(path.resolve(temp)) !== path.resolve(os.tmpdir()) ||
			!path.basename(temp).startsWith('hineken-example-test-')
		)
			throw new Error('Diretorio temporario inesperado')
		fs.rmSync(temp, { recursive: true, force: true })
	}
})
test('todos os comandos individuais executam com socket simulado', async () => {
	const excluded = new Set(['!todostipos', '!tresformatos'])
	for (const name of commands.keys()) {
		if (excluded.has(name)) continue
		const target = name === '!groupinvite' ? '120000000@g.us' : name === '!newsletter' ? '12345@newsletter' : jid
		await run(name, target)
		assert.ok(sent.length + relayed.length > 0, name)
	}
})
test('lote completo executa os 24 formatos sem erros locais', async () => {
	await run('!todostipos')
	assert.equal(sent.filter(item => /^\[\d+\/24\]/.test(item.payload.text || '')).length, 24)
	assert.equal(sent.filter(item => /^!\w+:/.test(item.payload.text || '')).length, 0)
	assert.equal(sent.at(-1).payload.text.startsWith('Lote concluído'), true)
})

;(async () => {
	let failures = 0
	for (const { name, fn } of tests) {
		try {
			await fn()
			console.log('PASS', name)
		} catch (error) {
			failures++
			console.error('FAIL', name, error)
		}
	}
	console.log(
		JSON.stringify({ commands: commands.size, tests: tests.length, passed: tests.length - failures, failed: failures })
	)
	process.exitCode = failures ? 1 : 0
})()
