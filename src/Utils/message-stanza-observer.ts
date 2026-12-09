import type { MessageStanzaInfo, SocketConfig } from '../Types'
import type { BinaryNode } from '../WABinary'
import type { ILogger } from './logger'

// attempts are counted per message id for the life of the socket; the oldest ids are forgotten past this size
const MAX_TRACKED_IDS = 1000

/**
 * True only when the stanza has a DIRECT `tctoken` child whose content is non-empty bytes — the element the server
 * reads. Decided from the stanza itself, never from the stored token or from the send eligibility.
 */
export const hasNonEmptyTcToken = (stanza: BinaryNode): boolean =>
	Array.isArray(stanza?.content) &&
	stanza.content.some(
		node => node?.tag === 'tctoken' && ArrayBuffer.isView(node.content) && node.content.byteLength > 0
	)

/**
 * Wraps `config.onMessageStanza`. The returned function must be called with the final stanza right before it is
 * handed to `sendNode`. It computes the summary synchronously (cheap, never throws) and calls the observer in a
 * microtask, so the observer runs only after `sendNode` was called and cannot delay or block the send. Observer
 * throws and rejections are swallowed with a fixed message (the error itself is never logged).
 */
export const makeMessageStanzaObserver = (observer: SocketConfig['onMessageStanza'], logger: ILogger) => {
	if (typeof observer !== 'function') {
		return undefined
	}

	const attempts = new Map<string, number>()
	const swallow = () => {
		logger.debug('message stanza observer failed')
	}

	return (stanza: BinaryNode) => {
		let info: MessageStanzaInfo
		try {
			const id = String(stanza.attrs.id)
			const attempt = (attempts.get(id) || 0) + 1
			attempts.delete(id)
			attempts.set(id, attempt)
			if (attempts.size > MAX_TRACKED_IDS) {
				const oldest = attempts.keys().next()
				if (!oldest.done) {
					attempts.delete(oldest.value)
				}
			}

			info = { id, attempt, tctoken: hasNonEmptyTcToken(stanza) }
		} catch {
			return
		}

		queueMicrotask(() => {
			try {
				const result = observer(info)
				if (result && typeof result.then === 'function') {
					result.then(undefined, swallow)
				}
			} catch {
				swallow()
			}
		})
	}
}
