import { readFileSync, unlinkSync } from 'fs'
import { createServer, Server } from 'http'
import { AddressInfo } from 'net'
import { MediaType } from '../Types'
import {
	downloadContentFromMessage,
	downloadEncryptedContent,
	encryptedStream,
	getMediaKeys,
	getUrlFromDirectPath
} from '../Utils'

jest.setTimeout(20_000)

type TestVector = {
	type: MediaType
	plaintext: Buffer
	mediaKey: Buffer
	ciphertext: Buffer
}

// serves the encrypted files the way the WhatsApp CDN does, honouring Range requests
const serveCiphertexts = (files: Buffer[]) =>
	new Promise<{ server: Server; urlFor: (index: number) => string }>(resolve => {
		const server = createServer((req, res) => {
			const file = files[Number(req.url!.slice(1))]
			if (!file) {
				res.writeHead(404).end()
				return
			}

			const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '')
			if (!range) {
				res.writeHead(200, { 'Content-Length': file.length }).end(file)
				return
			}

			const start = Number(range[1])
			const end = range[2] ? Math.min(Number(range[2]), file.length - 1) : file.length - 1
			res
				.writeHead(206, {
					'Content-Range': `bytes ${start}-${end}/${file.length}`,
					'Content-Length': end - start + 1
				})
				.end(file.subarray(start, end + 1))
		})
		server.listen(0, '127.0.0.1', () => {
			const { port } = server.address() as AddressInfo
			resolve({ server, urlFor: index => `http://127.0.0.1:${port}/${index}` })
		})
	})

const readAll = async (stream: AsyncIterable<Buffer>) => {
	let buffer = Buffer.alloc(0)
	for await (const read of stream) {
		buffer = Buffer.concat([buffer, read])
	}

	return buffer
}

describe('Media Download Tests', () => {
	const vectors: TestVector[] = []
	let server: Server
	let urlFor: (index: number) => string

	beforeAll(async () => {
		for (const [type, path] of [
			['image', './Media/cat.jpeg'],
			['image', './Media/icon.png']
		] as const) {
			const plaintext = readFileSync(path)
			const { mediaKey, encFilePath } = await encryptedStream(plaintext, type)
			vectors.push({ type, plaintext, mediaKey, ciphertext: readFileSync(encFilePath) })
			unlinkSync(encFilePath)
		}

		;({ server, urlFor } = await serveCiphertexts(vectors.map(v => v.ciphertext)))
	})

	afterAll(() => new Promise(resolve => server.close(resolve)))

	it('should download a full encrypted media correctly', async () => {
		for (const [index, { type, mediaKey, plaintext }] of vectors.entries()) {
			const keys = await getMediaKeys(mediaKey, type)
			const buffer = await readAll(await downloadEncryptedContent(urlFor(index), keys))

			expect(buffer.length).toBe(plaintext.length)
			expect(buffer.equals(plaintext)).toBe(true)
		}
	})

	it('should download an encrypted media correctly piece', async () => {
		for (const [index, { type, mediaKey, plaintext }] of vectors.entries()) {
			const keys = await getMediaKeys(mediaKey, type)
			// check all edge cases
			const ranges = [
				{ startByte: 51, endByte: plaintext.length - 100 }, // random numbers
				{ startByte: 1024, endByte: 2038 }, // larger random multiples of 16
				{ startByte: 1, endByte: plaintext.length - 1 } // borders
			]
			for (const range of ranges) {
				const buffer = await readAll(await downloadEncryptedContent(urlFor(index), keys, range))

				expect(buffer.toString('hex')).toBe(plaintext.subarray(range.startByte, range.endByte).toString('hex'))
			}
		}
	})

	it('should refuse a message without a WhatsApp media url or direct path', async () => {
		const { mediaKey } = vectors[0]

		await expect(
			downloadContentFromMessage({ mediaKey, url: 'https://example.com/file.enc' }, 'image')
		).rejects.toThrow('No valid media URL or directPath present in message')
	})

	it('should only build media urls on the WhatsApp host', () => {
		expect(getUrlFromDirectPath('/v/t62.7118-24/file.enc?ccb=11-4')).toBe(
			'https://mmg.whatsapp.net/v/t62.7118-24/file.enc?ccb=11-4'
		)
		for (const directPath of ['@attacker.example/file.enc', '.attacker.example/file.enc', ':443@attacker.example/x']) {
			expect(() => getUrlFromDirectPath(directPath)).toThrow('Invalid media directPath')
		}
	})
})
