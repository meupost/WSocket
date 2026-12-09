/**
 * Exemplo completo: conexão + comandos + payloads para copiar.
 * Setup: npm run example:setup | Iniciar: npm run example
 * Ajuda sem conectar: npm run example -- --help
 * No WhatsApp conectado, envie !help. Não há disparos ao iniciar.
 */
import { Boom } from '@hapi/boom'
import { randomBytes } from 'crypto'
import fs from 'fs'
import path from 'path'
import readline from 'readline'
import P from 'pino'
import makeWASocket, {
	AnyMessageContent, BufferJSON, createWebviewButton, delay, DisconnectReason,
	fetchLatestWaWebVersion, generateWAMessageFromContent, generateMessageIDV2,
	getAggregateVotesInPollMessage, isJidGroup, isJidNewsletter, jidNormalizedUser,
	makeCacheableSignalKeyStore, normalizeMessageContent, prepareWAMessageMedia,
	proto, useSQLiteAuthState, WAMessage, WAMessageContent, WAMessageKey, WASocket
} from '../src'

const ROOT = path.resolve(__dirname, '..')
type CommandContext = { jid: string; message: WAMessage; args: string[] }
type Command = { group: string; description: string; run: (context: CommandContext) => Promise<void> }
type ExampleOptions = {
	remember?: (message: WAMessage) => void
	mediaDir?: string
	pdfPath?: string
	testPhone?: string
	wait?: (ms: number) => Promise<void>
}

/** Decodifica as quatro famílias de resposta; não confunde resposta com comando. */
export function readButtonResponse(message?: WAMessageContent | null) {
	const content = normalizeMessageContent(message)
	if (content?.buttonsResponseMessage) return {
		type: 'buttons', id: content.buttonsResponseMessage.selectedButtonId,
		text: content.buttonsResponseMessage.selectedDisplayText
	}
	if (content?.listResponseMessage) return {
		type: 'list', id: content.listResponseMessage.singleSelectReply?.selectedRowId,
		text: content.listResponseMessage.title
	}
	if (content?.templateButtonReplyMessage) return {
		type: 'template', id: content.templateButtonReplyMessage.selectedId,
		text: content.templateButtonReplyMessage.selectedDisplayText
	}
	const native = content?.interactiveResponseMessage?.nativeFlowResponseMessage
	if (native) {
		let params: unknown
		try { params = JSON.parse(native.paramsJson || '{}') } catch { params = native.paramsJson }
		return { type: 'interactive', name: native.name, params }
	}
	return undefined
}

/** Cada comando abaixo contém seu payload. Helpers apenas evitam repetir o envio. */
export function createExampleCommands(sock: WASocket, options: ExampleOptions = {}) {
	const commands = new Map<string, Command>()
	const remember = options.remember || (() => {})
	const wait = options.wait || delay
	const mediaDir = options.mediaDir || path.join(ROOT, 'Media')
	const pdfPath = options.pdfPath || path.join(__dirname, 'assets', 'Boleto_demo.pdf')
	const phone = (options.testPhone || '5511999999999').replace(/\D/g, '')
	const media = (file: string) => fs.readFileSync(path.join(mediaDir, file))
	const image = () => media('cat.jpeg')
	const video = () => media('ma_gif.mp4')
	const thumbnail = () => image().toString('base64')
	const document = () => Buffer.from('Documento de demonstração da Hineken.\n', 'utf8')
	const native = (name: string, params: Record<string, unknown>) =>
		proto.Message.InteractiveMessage.NativeFlowMessage.NativeFlowButton.fromObject({
			name, buttonParamsJson: JSON.stringify(params)
		})
	const quick = (id: string, text: string) => native('quick_reply', { display_text: text, id })
	const copy = () => native('cta_copy', { display_text: 'Copiar código', copy_code: 'HINEKEN-DEMO-123' })
	const url = () => native('cta_url', { display_text: 'Abrir site', url: 'https://example.com' })
	const call = () => native('cta_call', { display_text: 'Ligar', phone_number: `+${phone}` })
	const legacy = (prefix: string) => [1, 2, 3].map(i => ({
		buttonId: `${prefix}_${i}`, buttonText: { displayText: `Opção ${i}` }, type: 1
	}))
	const add = (name: string, group: string, description: string, run: Command['run']) => {
		commands.set(name, { group, description, run })
	}
	const alias = (name: string, original: string) => commands.set(name, {
		...commands.get(original)!, description: `Alias de ${original}`
	})
	const send = async (jid: string, content: AnyMessageContent, extra = {}) => {
		const sent = await sock.sendMessage(jid, content, { messageId: generateMessageIDV2(sock.user?.id), ...extra })
		if (sent) remember(sent)
		return sent
	}
	const relay = async (jid: string, interactiveMessage: proto.Message.IInteractiveMessage) => {
		if (!sock.user?.id) throw new Error('WhatsApp ainda não está conectado')
		const m = generateWAMessageFromContent(jid, { interactiveMessage }, { userJid: sock.user.id })
		remember(m) // Guardar antes do relay permite responder a retries imediatos.
		await sock.relayMessage(jid, m.message!, { messageId: m.key.id! })
		return m
	}

	// TEXTO E MÍDIAS: buffers locais tornam o exemplo independente de URLs temporárias.
	add('!text', 'Texto', 'Texto simples', async ({ jid }) => {
		await send(jid, { text: 'Esta é uma mensagem de texto simples!' })
	})
	add('!format', 'Texto', 'Negrito, itálico, riscado, código e citação', async ({ jid }) => {
		await send(jid, { text: '*Negrito*\n_Itálico_\n~Riscado~\n```Monoespaçado```\n> Citação' })
	})
	add('!mention', 'Texto', 'Mencionar quem enviou o comando', async ({ jid, message }) => {
		const target = jidNormalizedUser(message.key.participant || message.key.remoteJid!)
		await send(jid, { text: `Olá @${target.split('@')[0]}!`, mentions: [target] })
	})
	add('!image', 'Mídia', 'Imagem com legenda', async ({ jid }) => {
		await send(jid, { image: image(), caption: 'Imagem de exemplo', jpegThumbnail: thumbnail() })
	})
	add('!video', 'Mídia', 'Vídeo com legenda', async ({ jid }) => {
		await send(jid, { video: video(), caption: 'Vídeo de exemplo', jpegThumbnail: thumbnail() })
	})
	add('!audio', 'Mídia', 'Áudio como arquivo', async ({ jid }) => {
		await send(jid, { audio: media('sonata.mp3'), mimetype: 'audio/mpeg' })
	})
	add('!voice', 'Mídia', 'Nota de voz (usa o MP3 de demonstração)', async ({ jid }) => {
		await send(jid, { audio: media('sonata.mp3'), mimetype: 'audio/mpeg', ptt: true })
	})
	add('!document', 'Mídia', 'Documento TXT', async ({ jid }) => {
		await send(jid, { document: document(), fileName: 'exemplo.txt', mimetype: 'text/plain', caption: 'Documento de exemplo' })
	})
	add('!pdf', 'Mídia', 'PDF demonstrativo', async ({ jid }) => {
		await send(jid, { document: fs.readFileSync(pdfPath), fileName: 'Boleto_demo.pdf', mimetype: 'application/pdf' })
	})
	add('!sticker', 'Mídia', 'Figurinha WebP', async ({ jid }) => {
		await send(jid, { sticker: media('octopus.webp') })
	})
	add('!viewonce', 'Mídia', 'Imagem de visualização única', async ({ jid }) => {
		await send(jid, { image: image(), caption: 'Visualização única', viewOnce: true })
	})
	add('!location', 'Básicos', 'Localização estática', async ({ jid }) => {
		await send(jid, { location: { degreesLatitude: -23.55052, degreesLongitude: -46.633308, name: 'São Paulo', address: 'São Paulo, SP' } })
	})
	add('!contact', 'Básicos', 'Contato em vCard', async ({ jid }) => {
		await send(jid, { contacts: { displayName: 'Contato de exemplo', contacts: [{
			displayName: 'Contato de exemplo',
			vcard: `BEGIN:VCARD\nVERSION:3.0\nFN:Contato de exemplo\nTEL;TYPE=CELL:+${phone}\nEND:VCARD`
		}] } })
	})
	add('!react', 'Básicos', 'Reagir ao comando', async ({ jid, message }) => {
		await send(jid, { react: { text: '👍', key: message.key } })
	})
	add('!poll', 'Básicos', 'Enquete de uma escolha', async ({ jid }) => {
		await send(jid, { poll: { name: 'Qual sua cor favorita?', values: ['Vermelho', 'Azul', 'Verde'], selectableCount: 1 } })
	})
	add('!polladvanced', 'Básicos', 'Enquete de até duas escolhas', async ({ jid }) => {
		await send(jid, { poll: { name: 'Escolha até duas opções', values: ['Opção 1', 'Opção 2', 'Opção 3', 'Opção 4'], selectableCount: 2, messageSecret: randomBytes(32) } })
	})

	// BOTÕES ANTIGOS (buttonsMessage): wrapper aplicado automaticamente por sendMessage.
	add('!buttonstext', 'Botões antigos', 'Texto com 3 botões', async ({ jid }) => {
		await send(jid, { text: 'Escolha uma opção:', footer: 'buttonsMessage', buttons: legacy('texto') })
	})
	add('!buttonsimage', 'Botões antigos', 'Imagem com 3 botões', async ({ jid }) => {
		await send(jid, { image: image(), caption: 'Imagem com três botões', jpegThumbnail: thumbnail(), footer: 'buttonsMessage', buttons: legacy('imagem') })
	})
	add('!buttonsvideo', 'Botões antigos', 'Vídeo com 3 botões', async ({ jid }) => {
		await send(jid, { video: video(), caption: 'Vídeo com três botões', jpegThumbnail: thumbnail(), footer: 'buttonsMessage', buttons: legacy('video') })
	})
	add('!buttonsdocument', 'Botões antigos', 'Documento com 3 botões', async ({ jid }) => {
		await send(jid, { document: document(), mimetype: 'text/plain', fileName: 'botoes.txt', caption: 'Documento com três botões', buttons: legacy('documento') })
	})
	add('!list', 'Botões antigos', 'Lista com duas seções', async ({ jid }) => {
		await send(jid, {
			text: 'Escolha um produto ou atendimento', buttonText: 'Ver opções', footer: 'Lista de exemplo',
			sections: [
				{ title: 'Produtos', rows: [{ title: 'Produto A', rowId: 'produto_a', description: 'Primeiro produto' }, { title: 'Produto B', rowId: 'produto_b' }] },
				{ title: 'Suporte', rows: [{ title: 'Atendente', rowId: 'suporte' }, { title: 'Perguntas frequentes', rowId: 'faq' }] }
			]
		})
	})

	// INTERACTIVE MESSAGE: payload nativo, sem documentWithCaptionMessage.
	add('!buttons', 'Interativos', '3 respostas rápidas por relayMessage', async ({ jid }) => {
		await relay(jid, { body: { text: 'Escolha uma opção:' }, nativeFlowMessage: { buttons: [quick('btn1', 'Opção 1'), quick('btn2', 'Opção 2'), quick('btn3', 'Opção 3')] } })
	})
	add('!buttonsfooter', 'Interativos', 'Respostas rápidas com rodapé', async ({ jid }) => {
		await relay(jid, { body: { text: 'Confirme sua escolha' }, footer: { text: 'Rodapé da mensagem' }, nativeFlowMessage: { buttons: [quick('confirmar', 'Confirmar'), quick('cancelar', 'Cancelar'), quick('info', 'Mais informações')] } })
	})
	add('!buttonsheader', 'Interativos', 'Cabeçalho, subtítulo e rodapé', async ({ jid }) => {
		await relay(jid, { header: { title: 'Título do cabeçalho', subtitle: 'Subtítulo', hasMediaAttachment: false }, body: { text: 'Você confirma?' }, footer: { text: 'Rodapé' }, nativeFlowMessage: { buttons: [quick('sim', 'Sim'), quick('nao', 'Não')] } })
	})
	add('!interactive', 'Interativos', '3 respostas usando sendMessage', async ({ jid }) => {
		await send(jid, { text: 'Avalie o atendimento', title: 'Avaliação', footer: 'interactiveButtons', interactiveButtons: [quick('excelente', 'Excelente'), quick('regular', 'Regular'), quick('ruim', 'Ruim')] })
	})
	add('!buttoncopy', 'CTA', 'Copiar código', async ({ jid }) => {
		await relay(jid, { body: { text: 'Copie o código:' }, nativeFlowMessage: { buttons: [copy()] } })
	})
	add('!buttonurl', 'CTA', 'Abrir URL normal', async ({ jid }) => {
		await relay(jid, { body: { text: 'Abra o site:' }, nativeFlowMessage: { buttons: [url()] } })
	})
	add('!buttonphone', 'CTA', 'Botão de ligação', async ({ jid }) => {
		await relay(jid, { body: { text: 'Telefone de demonstração:' }, nativeFlowMessage: { buttons: [call()] } })
	})
	add('!buttonscta', 'CTA', '3 CTAs: copiar, URL e telefone', async ({ jid }) => {
		await relay(jid, { body: { text: 'Escolha uma ação:' }, nativeFlowMessage: { buttons: [copy(), url(), call()] } })
	})
	add('!buttoncopyimage', 'CTA com mídia', 'Imagem + copiar por relayMessage', async ({ jid }) => {
		const prepared = await prepareWAMessageMedia({ image: image(), jpegThumbnail: thumbnail() }, { upload: sock.waUploadToServer })
		await relay(jid, { header: { imageMessage: prepared.imageMessage, hasMediaAttachment: true }, body: { text: 'Imagem com botão copiar' }, nativeFlowMessage: { buttons: [copy()] } })
	})
	add('!interactiveimage', 'CTA com mídia', 'Imagem + copiar por sendMessage', async ({ jid }) => {
		await send(jid, { image: image(), caption: 'Imagem interativa', jpegThumbnail: thumbnail(), interactiveButtons: [copy()] })
	})
	add('!interactivevideo', 'CTA com mídia', 'Vídeo + copiar', async ({ jid }) => {
		await send(jid, { video: video(), caption: 'Vídeo interativo', jpegThumbnail: thumbnail(), interactiveButtons: [copy()] })
	})
	add('!interactivedocument', 'CTA com mídia', 'Documento + copiar', async ({ jid }) => {
		await send(jid, { document: document(), mimetype: 'text/plain', fileName: 'interativo.txt', caption: 'Documento interativo', interactiveButtons: [copy()] })
	})

	// WEBVIEW: o nome nativo continua sendo cta_url, não "webview".
	add('!buttonwebview', 'WebView', 'WebView com helper por sendMessage', async ({ jid }) => {
		await send(jid, { text: 'Abra o site dentro do WhatsApp:', interactiveButtons: [createWebviewButton('Abrir WebView', 'https://example.com')] })
	})
	add('!webviewrelay', 'WebView', 'WebView com payload explícito por relayMessage', async ({ jid }) => {
		await relay(jid, {
			body: { text: 'WebView com parâmetros completos:' },
			nativeFlowMessage: { messageVersion: 1, buttons: [native('cta_url', {
				display_text: 'Abrir WebView', url: 'https://example.com', merchant_url: 'https://example.com',
				webview_presentation: 'full', webview_interaction: true
			})] }
		})
	})
	alias('!webview', '!buttonwebview')
	add('!carousel', 'Carrossel', '2 cartões com imagens', async ({ jid }) => {
		await send(jid, { text: 'Catálogo de demonstração', cards: [
			{ body: 'Produto A', header: { title: 'Primeiro cartão', image: image() }, footer: 'Deslize para ver mais', nativeFlowButtons: [url()] },
			{ body: 'Produto B', header: { title: 'Segundo cartão', image: image() }, footer: 'Segundo cartão', nativeFlowButtons: [copy()] }
		] })
	})
	alias('!carrossel', '!carousel')

	// PAGAMENTOS: dados demonstrativos. Não emite boleto em instituição financeira.
	const paymentParams = (includePix: boolean, includeBoleto: boolean, status: string) => ({
		currency: 'BRL', additional_note: 'Mensalidade de novembro - DEMONSTRAÇÃO',
		payment_settings: [
			...(includePix ? [{ type: 'pix_static_code', pix_static_code: { merchant_name: 'DEMONSTRACAO', key: 'teste@example.invalid', key_type: 'EMAIL' } }] : []),
			...(includeBoleto ? [{ type: 'boleto', boleto: { digitable_line: '23793381286000000000300000000400192340000015000', enabled: true } }] : [])
		],
		type: 'physical-goods',
		order: {
			status, items: [{ name: 'Mensalidade Plano Pro - DEMONSTRAÇÃO', quantity: 1, retailer_id: 'demo-plano-pro', amount: { offset: 100, value: 15000 } }],
			order_type: 'ORDER', subtotal: { offset: 100, value: 15000 }
		},
		total_amount: { offset: 100, value: 15000 }, reference_id: `DEMO-${Date.now()}`
	})
	add('!buttonpix', 'Pagamentos', 'PIX demonstrativo com payment_info', async ({ jid }) => {
		await relay(jid, { body: { text: 'PIX DEMONSTRATIVO - NÃO PAGAR' }, nativeFlowMessage: { buttons: [native('payment_info', paymentParams(true, false, 'pending'))] } })
	})
	add('!reviewpay', 'Pagamentos', 'PIX com review_and_pay', async ({ jid }) => {
		await relay(jid, { body: { text: 'Cobrança DEMONSTRATIVA - NÃO PAGAR' }, nativeFlowMessage: { buttons: [native('review_and_pay', paymentParams(true, false, 'payment_requested'))] } })
	})
	const sendPaymentPdf = async (jid: string, includePix: boolean) => {
		// PDF real enviado como documento no header; não usar title para duplicá-lo.
		const prepared = await prepareWAMessageMedia({ document: fs.readFileSync(pdfPath), mimetype: 'application/pdf', fileName: 'Boleto_demo.pdf' }, { upload: sock.waUploadToServer })
		await relay(jid, {
			header: { documentMessage: prepared.documentMessage, hasMediaAttachment: true },
			body: { text: 'Mensalidade de novembro\nDEMONSTRAÇÃO - NÃO PAGAR' },
			footer: { text: includePix ? 'PIX + boleto + PDF' : 'Somente boleto + PDF' },
			nativeFlowMessage: { buttons: [native('review_and_pay', paymentParams(includePix, true, 'payment_requested'))] }
		})
	}
	add('!pixboleto', 'Pagamentos', 'PIX + boleto + PDF', async ({ jid }) => { await sendPaymentPdf(jid, true) })
	add('!boleto', 'Pagamentos', 'Somente boleto + PDF, sem PIX', async ({ jid }) => { await sendPaymentPdf(jid, false) })
	alias('!buttonboleto', '!boleto')

	// FORMATOS COM LIMITAÇÕES: comandos disponíveis para reproduzir/comparar.
	add('!buttonsmixed', 'Compatibilidade', 'Resposta + CTA (nos testes, só apareceu no celular)', async ({ jid }) => {
		await relay(jid, { body: { text: 'Teste misto: resposta, URL e ligação' }, footer: { text: 'Compatibilidade varia por cliente' }, nativeFlowMessage: { buttons: [quick('misto_ok', 'Resposta rápida'), url(), call()] } })
	})
	add('!template', 'Compatibilidade', 'Template antigo (falhou nos testes nas duas versões)', async ({ jid }) => {
		await send(jid, { text: 'Template antigo de demonstração', footer: 'Formato experimental neste cliente', templateButtons: [
			{ index: 1, urlButton: { displayText: 'Abrir URL', url: 'https://example.com' } },
			{ index: 2, callButton: { displayText: 'Ligar', phoneNumber: `+${phone}` } },
			{ index: 3, quickReplyButton: { displayText: 'Resposta rápida', id: 'template_ok' } }
		] })
	})
	alias('!allbuttons', '!template')

	// AÇÕES: editar/apagar/fixar somente mensagens criadas pelo próprio comando.
	add('!edit', 'Ações', 'Cria e edita uma mensagem após 3 segundos', async ({ jid }) => {
		const sent = await send(jid, { text: 'Esta mensagem será editada em 3 segundos.' })
		if (sent) { await wait(3000); await send(jid, { text: 'Mensagem editada!', edit: sent.key }) }
	})
	add('!delete', 'Ações', 'Cria e apaga uma mensagem após 3 segundos', async ({ jid }) => {
		const sent = await send(jid, { text: 'Esta mensagem será apagada em 3 segundos.' })
		if (sent) { await wait(3000); await send(jid, { delete: sent.key }) }
	})
	add('!forward', 'Ações', 'Encaminha a mensagem do comando', async ({ jid, message }) => {
		await send(jid, { forward: message })
	})
	add('!ephemeral', 'Ações', 'Ativa mensagens temporárias de 24h no chat', async ({ jid }) => {
		await send(jid, { disappearingMessagesInChat: 86400 })
		await send(jid, { text: 'Mensagens temporárias de 24 horas ativadas.' }, { ephemeralExpiration: 86400 })
	})
	add('!ephemeraloff', 'Ações', 'Desativa mensagens temporárias no chat', async ({ jid }) => {
		await send(jid, { disappearingMessagesInChat: false })
	})
	add('!pin', 'Ações', 'Cria e fixa uma mensagem por 24h', async ({ jid }) => {
		const sent = await send(jid, { text: 'Mensagem de teste para fixar.' })
		if (sent) await send(jid, { pin: sent.key, type: proto.PinInChat.Type.PIN_FOR_ALL, time: 86400 })
	})
	add('!keep', 'Ações', 'Cria mensagem temporária e solicita mantê-la', async ({ jid }) => {
		const sent = await send(jid, { text: 'Mensagem temporária para testar Manter.' }, { ephemeralExpiration: 86400 })
		if (sent) await send(jid, { keep: sent.key, type: proto.KeepType.KEEP_FOR_ALL })
	})
	add('!event', 'Básicos', 'Evento com início em uma hora', async ({ jid }) => {
		await send(jid, { event: { name: 'Evento de demonstração', description: 'Teste da Hineken', startTime: Math.floor(Date.now() / 1000) + 3600, isCanceled: false, messageSecret: randomBytes(32) } })
	})

	// GRUPOS, STATUS E IDENTIFICADORES.
	add('!groupinvite', 'Grupo/status', 'Convite do grupo atual (exige permissão)', async ({ jid }) => {
		if (!isJidGroup(jid)) throw new Error('Use !groupinvite dentro de um grupo')
		const code = await sock.groupInviteCode(jid)
		if (!code) throw new Error('Convite indisponível')
		const metadata = await sock.groupMetadata(jid)
		await send(jid, { groupInvite: { inviteCode: code, inviteExpiration: Math.floor(Date.now() / 1000) + 86400, text: 'Convite de demonstração', jid, subject: metadata.subject } })
	})
	add('!status', 'Grupo/status', 'Publica status somente para o solicitante e a conta conectada', async ({ jid }) => {
		if (isJidGroup(jid) || isJidNewsletter(jid)) throw new Error('Use !status em uma conversa individual')
		await send('status@broadcast', { text: 'Status de demonstração da Hineken' }, { statusJidList: [jid, jidNormalizedUser(sock.user!.id)] })
		await send(jid, { text: 'Status de teste enviado para a lista explícita de destinatários.' })
	})
	add('!newsletter', 'Grupo/status', 'Mensagem no canal atual (exige permissão)', async ({ jid }) => {
		if (!isJidNewsletter(jid)) throw new Error('Use !newsletter em um canal administrado por você')
		await send(jid, { text: 'Mensagem de demonstração no canal.' })
	})
	add('!jid', 'Sistema', 'Mostra o JID disponível no evento', async ({ jid, message }) => {
		await send(jid, { text: `JID: ${message.key.sender_pn || message.key.participant_pn || message.key.participant || jid}\nConta: ${sock.user?.id || 'indisponível'}` })
	})
	add('!lid', 'Sistema', 'Mostra o LID disponível no evento', async ({ jid, message }) => {
		await send(jid, { text: `LID: ${message.key.sender_lid || message.key.participant_lid || (jid.endsWith('@lid') ? jid : 'não informado')}\nConta: ${sock.user?.lid || 'não informado'}` })
	})
	add('!sharenumber', 'Sistema', 'Compartilha o número da conta no chat', async ({ jid }) => {
		await send(jid, { sharePhoneNumber: true })
	})
	add('!requestnumber', 'Sistema', 'Solicita o número do contato', async ({ jid }) => {
		await send(jid, { requestPhoneNumber: true })
	})
	add('!resyncapp', 'Sistema', 'Ressincroniza o estado do aplicativo', async ({ jid }) => {
		await sock.resyncAppState(['critical_block', 'critical_unblock_low', 'regular_high', 'regular_low', 'regular'], true)
		await send(jid, { text: 'Ressincronização solicitada.' })
	})

	const buttonBatch = ['!buttonstext', '!buttonsimage', '!buttonsvideo', '!buttonsdocument', '!list', '!buttons', '!buttonsfooter', '!buttonsheader', '!interactive', '!buttoncopy', '!buttonurl', '!buttonphone', '!buttonscta', '!buttoncopyimage', '!interactiveimage', '!interactivevideo', '!interactivedocument', '!buttonwebview', '!webviewrelay', '!carousel', '!buttonpix', '!reviewpay', '!pixboleto', '!boleto']
	add('!todostipos', 'Lotes', `${buttonBatch.length} exemplos de botões, com intervalo de 2s`, async context => {
		for (const [index, name] of buttonBatch.entries()) {
			await send(context.jid, { text: `[${index + 1}/${buttonBatch.length}] ${name}` })
			try { await commands.get(name)!.run(context) }
			catch (error) { await send(context.jid, { text: `${name}: ${(error as Error).message}` }) }
			await wait(2000)
		}
		await send(context.jid, { text: 'Lote concluído. !template e !buttonsmixed estão separados para testar suas limitações.' })
	})
	add('!tresformatos', 'Lotes', '3 mensagens: CTA, antigo e interativo, com 3 botões cada', async context => {
		for (const name of ['!buttonscta', '!buttonstext', '!buttons']) {
			await commands.get(name)!.run(context)
			await wait(2000)
		}
	})
	add('!help', 'Ajuda', 'Lista todos os comandos', async ({ jid }) => {
		await send(jid, { text: formatCommandHelp(commands) })
	})
	alias('!comandos', '!help')
	return commands
}

export function formatCommandHelp(commands: Map<string, Command>) {
	const groups = new Map<string, string[]>()
	for (const [name, command] of commands) {
		if (!groups.has(command.group)) groups.set(command.group, [])
		groups.get(command.group)!.push(`${name} - ${command.description}`)
	}
	return '*HINEKEN - COMANDOS DE EXEMPLO*\n\n' + [...groups].map(([group, rows]) => `*${group}*\n${rows.join('\n')}`).join('\n\n')
}

/** Store de demonstração limitado e persistido junto da sessão, incluindo payloads de retry. */
export function createExampleMessageStore(folder: string, limit = 1000) {
	fs.mkdirSync(folder, { recursive: true })
	const file = path.join(folder, 'messages.json')
	const entries = new Map<string, WAMessageContent>(fs.existsSync(file)
		? JSON.parse(fs.readFileSync(file, 'utf8'), BufferJSON.reviver) : [])
	const clone = (value: WAMessageContent) => JSON.parse(JSON.stringify(value, BufferJSON.replacer), BufferJSON.reviver) as WAMessageContent
	const keyOf = (key: proto.IMessageKey) => `${key.remoteJid || ''}:${key.id || ''}`
	const flush = () => {
		fs.writeFileSync(`${file}.tmp`, JSON.stringify([...entries], BufferJSON.replacer))
		fs.renameSync(`${file}.tmp`, file)
	}
	return {
		get: (key: proto.IMessageKey) => {
			const value = entries.get(keyOf(key))
			return value ? clone(value) : undefined // A biblioteca pode alterar a cópia durante retries.
		},
		remember: (message: WAMessage) => {
			if (!message.key.id || !message.message) return
			entries.delete(keyOf(message.key))
			entries.set(keyOf(message.key), clone(message.message))
			while (entries.size > limit) entries.delete(entries.keys().next().value!)
			flush()
		},
		flush
	}
}

const option = (name: string) => {
	const exact = process.argv.indexOf(name)
	if (exact >= 0) return process.argv[exact + 1]
	return process.argv.find(arg => arg.startsWith(`${name}=`))?.slice(name.length + 1)
}

export async function startExample() {
	if (process.argv.includes('--help')) {
		console.log('Uso: npm run example -- [--use-pairing-code] [--phone NUMERO] [--auth-dir PASTA] [--allow-jid JID] [--test-phone NUMERO] [--pdf ARQUIVO] [--full-history]\nInstale o QR local com npm run example:setup. Envie !help pelo WhatsApp. Nenhuma mensagem é enviada ao iniciar.')
		return
	}
	if (process.argv.includes('--list-commands')) {
		console.log(formatCommandHelp(createExampleCommands({} as WASocket)))
		return
	}
	const authDir = path.resolve(option('--auth-dir') || path.join(ROOT, 'baileys_auth_info_example'))
	const usePairingCode = process.argv.includes('--use-pairing-code')
	const allowedJid = option('--allow-jid')
	const logger = P({ level: process.env.LOG_LEVEL || 'warn' }, P.destination(path.join(ROOT, 'wa-logs.txt')))
	const store = createExampleMessageStore(authDir)
	const auth = await useSQLiteAuthState(authDir)
	let latest: Awaited<ReturnType<typeof fetchLatestWaWebVersion>>
	try { latest = await fetchLatestWaWebVersion({ timeout: 15000 }) }
	catch (error) { await auth.close(); throw error }
	const { version, isLatest } = latest
	console.log(`WhatsApp ${version.join('.')} | versão mais recente: ${isLatest}`)
	let socket: WASocket | undefined
	let stopped = false
	let reconnect: NodeJS.Timeout | undefined
	let saveQueue = Promise.resolve()
	let commandQueue = Promise.resolve()
	const seen = new Set<string>()
	const busyChats = new Set<string>()
	let rl: readline.Interface | undefined
	const ask = (text: string) => {
		rl ||= readline.createInterface({ input: process.stdin, output: process.stdout })
		return new Promise<string>(resolve => rl!.question(text, resolve))
	}
	const shutdown = async () => {
		if (stopped) return
		stopped = true
		clearTimeout(reconnect)
		socket?.ws.close()
		rl?.close()
		await saveQueue
		store.flush()
		await auth.close()
	}
	process.once('SIGINT', () => { void shutdown().then(() => process.exit(0)) })
	process.once('SIGTERM', () => { void shutdown().then(() => process.exit(0)) })
	const connect = () => {
		if (stopped) return
		const sock = makeWASocket({
			version, logger,
			auth: { creds: auth.state.creds, keys: makeCacheableSignalKeyStore(auth.state.keys, logger) },
			syncFullHistory: process.argv.includes('--full-history'), markOnlineOnConnect: false,
			getMessage: async key => store.get(key)
		})
		socket = sock
		const commands = createExampleCommands(sock, {
			remember: store.remember, pdfPath: option('--pdf'), testPhone: option('--test-phone'),
			wait: async ms => { await delay(ms); if (stopped || socket !== sock) throw new Error('Conexão encerrada') }
		})
		let pairingRequested = false
		sock.ev.on('creds.update', () => {
			saveQueue = saveQueue.then(auth.saveCreds).catch(error => { logger.error({ error: error.message }, 'Falha ao salvar credenciais') })
		})
		sock.ev.on('connection.update', update => {
			void (async () => {
				if (socket !== sock || stopped) return
				if (update.qr) {
					if (usePairingCode && !auth.state.creds.registered && !pairingRequested) {
						pairingRequested = true
						const phone = (option('--phone') || await ask('Número com DDI, sem +: ')).replace(/\D/g, '')
						if (!/^\d{8,15}$/.test(phone)) throw new Error('Informe um número válido com DDI')
						console.log('Código de pareamento:', await sock.requestPairingCode(phone))
					} else if (!usePairingCode) {
						// QR gerado localmente: não envia a credencial a serviços de terceiros.
						let qr: { toString: (value: string, options: object) => Promise<string>; toFile: (file: string, value: string) => Promise<void> }
						try { qr = require('qrcode') } catch { throw new Error('Execute npm run example:setup para instalar o gerador de QR Code') }
						console.log(await qr.toString(update.qr, { type: 'terminal', small: true }))
						await qr.toFile(path.join(authDir, 'qrcode.png'), update.qr)
						console.log(`QR também salvo em ${path.join(authDir, 'qrcode.png')}`)
					}
				}
				if (update.connection === 'open') console.log('Conectado. Envie !help pelo WhatsApp para ver os comandos.')
				if (update.connection === 'close') {
					const code = (update.lastDisconnect?.error as Boom | undefined)?.output?.statusCode
					if ([DisconnectReason.loggedOut, DisconnectReason.connectionReplaced, DisconnectReason.forbidden].includes(code!)) {
						console.error(`Conexão encerrada (${code}). A pasta de sessão foi preservada.`)
						await shutdown()
					} else {
						clearTimeout(reconnect)
						reconnect = setTimeout(() => {
							void saveQueue.then(connect).catch(error => { console.error(error.message); void shutdown() })
						}, 2000)
					}
				}
			})().catch(error => { console.error(error.message); void shutdown() })
		})
		sock.ev.on('messages.upsert', ({ type, messages }) => {
			for (const message of messages) store.remember(message)
			if (type !== 'notify' || stopped || socket !== sock) return
			for (const message of messages) {
				const jid = message.key.remoteJid
				if (!jid || jid === 'status@broadcast' || message.key.fromMe || !message.message) continue
				if (allowedJid && jidNormalizedUser(jid) !== jidNormalizedUser(allowedJid)) continue
				const response = readButtonResponse(message.message)
				if (response) console.log('Resposta de botão/lista:', response)
				const content = normalizeMessageContent(message.message)
				const text = content?.conversation || content?.extendedTextMessage?.text
				if (!text) continue
				const [name, ...args] = text.trim().split(/\s+/)
				const command = commands.get(name.toLowerCase())
				const messageId = `${jid}:${message.key.id}`
				if (!command || seen.has(messageId)) continue
				seen.add(messageId)
				if (seen.size > 2000) seen.delete(seen.values().next().value!)
				if (busyChats.has(jid)) { console.log(`Comando ${name} ignorado: há outro teste em andamento nesse chat.`); continue }
				busyChats.add(jid)
				commandQueue = commandQueue.then(async () => {
					try {
						if (stopped || socket !== sock) return
						if (!message.key.fromMe) await sock.readMessages([message.key])
						await command.run({ jid, message, args })
					} catch (error) {
						const detail = (error as Error).message
						console.error(`${name}: ${detail}`)
						if (!stopped && socket === sock) await sock.sendMessage(jid, { text: `Não foi possível executar ${name}: ${detail}` }).catch(() => {})
					} finally { busyChats.delete(jid) }
				})
			}
		})
		sock.ev.on('messaging-history.set', ({ messages, progress }) => {
			for (const message of messages) store.remember(message)
			console.log(`Histórico: ${messages.length} mensagens, progresso ${progress ?? '?'}%`)
		})
		sock.ev.on('messages.update', updates => {
			for (const { key, update } of updates) {
				if (update.status !== undefined) console.log('Recibo:', key.id, update.status)
				if (update.pollUpdates) {
					const message = store.get(key)
					if (message) console.log('Votos neste evento:', getAggregateVotesInPollMessage({ message, pollUpdates: update.pollUpdates }, sock.user?.id))
				}
			}
		})
	}
	try { connect() } catch (error) { await shutdown(); throw error }
}

if (require.main === module) {
	startExample().catch(error => { console.error(error.message); process.exitCode = 1 })
}
