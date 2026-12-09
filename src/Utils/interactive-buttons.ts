import { proto } from '../../WAProto'

/**
 * Creates a CTA URL button that requests an in-app WebView.
 * Pass it to interactiveButtons or nativeFlowMessage.buttons.
 * Actual presentation depends on the receiving WhatsApp client.
 */
export const createWebviewButton = (
	displayText: string,
	url: string
): proto.Message.InteractiveMessage.NativeFlowMessage.NativeFlowButton => {
	if (typeof displayText !== 'string' || !displayText.trim()) {
		throw new Error('WebView button requires displayText')
	}
	if (typeof url !== 'string' || !url.trim()) {
		throw new Error('WebView button requires url')
	}

	return proto.Message.InteractiveMessage.NativeFlowMessage.NativeFlowButton.fromObject({
		name: 'cta_url',
		buttonParamsJson: JSON.stringify({
			display_text: displayText,
			url,
			merchant_url: url,
			webview_presentation: 'full',
			webview_interaction: true
		})
	})
}
