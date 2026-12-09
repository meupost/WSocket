import type { BinaryNode } from '../WABinary'
import { isKeyStoreError } from './auth-utils'
import type { ILogger } from './logger'

/**
 * TCTOKEN-PERSIST-1 (WorkZap) — envio de pre-keys que não derruba a conexão quando o store de chaves falha.
 *
 * Ordem: grava as pre-keys (transação confirmada) → emite o creds.update (próximos ids) → só então envia ao servidor.
 * Antes o envio vinha antes da gravação: o servidor podia distribuir pre-keys que não existiam no store.
 *
 * Falha de GRAVAÇÃO (KeyStoreError): não envia, não emite creds e não lança — quem chama (o CB:success, antes de anunciar
 * `open`) segue em frente, sem timeout nem loop de reconexão. Tenta de novo sozinho, com espera crescente, enquanto o
 * socket estiver aberto. Falha do ENVIO segue para quem chamou, como antes.
 */
export type PreKeyUploaderDeps = {
	logger: ILogger
	isOpen: () => boolean
	generateAndPersist: (count: number) => Promise<{ node: BinaryNode; update: any }>
	upload: (node: BinaryNode) => Promise<unknown>
	onCredsUpdate: (update: any) => void
	retryDelaysMs?: number[]
}

export const DEFAULT_PRE_KEY_RETRY_DELAYS_MS = [30_000, 60_000, 120_000, 300_000]

export const makePreKeyUploader = ({
	logger,
	isOpen,
	generateAndPersist,
	upload,
	onCredsUpdate,
	retryDelaysMs = DEFAULT_PRE_KEY_RETRY_DELAYS_MS
}: PreKeyUploaderDeps) => {
	let retryTimer: ReturnType<typeof setTimeout> | undefined
	let failures = 0

	const cancel = () => {
		if (retryTimer) {
			clearTimeout(retryTimer)
			retryTimer = undefined
		}
	}

	const scheduleRetry = (count: number) => {
		cancel()
		const delayMs = retryDelaysMs[Math.min(failures, retryDelaysMs.length) - 1]
		retryTimer = setTimeout(() => {
			retryTimer = undefined
			if (!isOpen()) {
				return
			}

			uploadSafely(count).catch(error => {
				logger.warn({ error: (error as Error)?.message }, 'pre-key upload retry failed')
			})
		}, delayMs)
	}

	/** true quando gravou e enviou; false quando o store falhou (nova tentativa agendada). */
	const uploadSafely = async (count: number): Promise<boolean> => {
		let prepared: { node: BinaryNode; update: any }
		try {
			prepared = await generateAndPersist(count)
		} catch (error) {
			if (!isKeyStoreError(error)) {
				throw error
			}

			failures += 1
			logger.warn(
				{ count, failures, op: error.op },
				'could not persist pre-keys; skipping upload, will retry later'
			)
			if (isOpen()) {
				scheduleRetry(count)
			}

			return false
		}

		failures = 0
		cancel()
		onCredsUpdate(prepared.update)
		await upload(prepared.node)
		return true
	}

	return { uploadSafely, cancel }
}
