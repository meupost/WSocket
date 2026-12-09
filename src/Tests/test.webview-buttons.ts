import { proto } from '../../WAProto'
import { createWebviewButton } from '../Utils/interactive-buttons'
import { generateWAMessageContent, patchMessageForMdIfRequired } from '../Utils/messages'

describe('WebView CTA URL buttons', () => {
	const url = 'https://example.com/catalogo?item=1&origem=whatsapp'
	const expectedParams = {
		display_text: 'Abrir catálogo',
		url,
		merchant_url: url,
		webview_presentation: 'full',
		webview_interaction: true
	}

	it('matches the WebView native flow payload with a boolean interaction flag', () => {
		const button = createWebviewButton('Abrir catálogo', url)
		expect(button.name).toBe('cta_url')
		expect(JSON.parse(button.buttonParamsJson!)).toEqual(expectedParams)
	})

	it.each(['', '   '])('rejects an empty URL (%j)', empty => {
		expect(() => createWebviewButton('Abrir', empty)).toThrow('requires url')
	})

	it('rejects an empty button label', () => {
		expect(() => createWebviewButton(' ', url)).toThrow('requires displayText')
	})

	it('preserves WebView parameters through sendMessage generation and protobuf encoding', async () => {
		const normalUrl = proto.Message.InteractiveMessage.NativeFlowMessage.NativeFlowButton.fromObject({
			name: 'cta_url', buttonParamsJson: JSON.stringify({ display_text: 'Normal', url })
		})
		const message = await generateWAMessageContent({
			text: 'Escolha como abrir',
			interactiveButtons: [createWebviewButton('Abrir catálogo', url), normalUrl]
		}, { upload: async () => { throw new Error('Text-only WebView must not upload media') } })
		const patched = patchMessageForMdIfRequired(message)
		expect(patched.documentWithCaptionMessage).toBeFalsy()
		const decoded = proto.Message.decode(proto.Message.encode(patched).finish())
		const buttons = decoded.interactiveMessage!.nativeFlowMessage!.buttons!
		expect(JSON.parse(buttons[0].buttonParamsJson!)).toEqual(expectedParams)
		expect(buttons[1].buttonParamsJson).toBe(normalUrl.buttonParamsJson)
	})
})
