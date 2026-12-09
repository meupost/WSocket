const { EventEmitter } = require('events')
jest.mock('../Socket/newsletter', () => ({ makeNewsletterSocket: jest.fn() }))
const { makeNewsletterSocket } = require('../Socket/newsletter')
const { makeMessagesSocket } = require('../Socket/messages-send')
const { Browsers, generateLoginNode, generateRegistrationNode, getPairingPlatformId, initAuthCreds, generateWAMessageContent, normalizeMessageContent } = require('../Utils')
const { proto } = require('../../WAProto')

test.each([false, true])('group status survives serialization with mentions (viewOnce=%s)', async viewOnce => {
	const mentions = ['123@s.whatsapp.net']
	const input = { text: 'hello', groupStatus: true, viewOnce, mentions }
	const message = await generateWAMessageContent(input, {})
	const decoded = proto.Message.decode(proto.Message.encode(message).finish())
	expect(decoded.groupStatusMessageV2).toBeTruthy()
	expect(normalizeMessageContent(decoded).extendedTextMessage.contextInfo).toMatchObject({
		isGroupStatus: true, mentionedJid: mentions
	})
	expect(input.groupStatus).toBe(true)
})

test('selects the Android login profile only for an Android browser', () => {
	const platform = browser => generateLoginNode('123:1@s.whatsapp.net', {
		browser, version: [2, 0, 0], countryCode: 'BR'
	}).userAgent.platform
	expect(platform(Browsers.android())).toBe(proto.ClientPayload.UserAgent.Platform.ANDROID)
	expect(platform(Browsers.ubuntu('Chrome'))).toBe(proto.ClientPayload.UserAgent.Platform.WEB)
})

test('registers and reconnects with the iOS companion identity', () => {
	const browser = Browsers.iOS('18.4')
	const config = { browser, version: [2, 0, 0], countryCode: 'BR' }
	const registration = generateRegistrationNode(initAuthCreds(), config)
	const login = generateLoginNode('123:1@s.whatsapp.net', config)
	const props = proto.DeviceProps.decode(registration.devicePairingData.deviceProps)
	expect(props).toMatchObject({ os: 'iOS', platformType: proto.DeviceProps.PlatformType.IOS_PHONE })
	for (const payload of [registration, login]) {
		expect(payload.userAgent).toMatchObject({
			platform: proto.ClientPayload.UserAgent.Platform.IOS, osVersion: '18.4', device: 'iPhone'
		})
	}
})

test('uses the web pairing code platform for phone profiles and preserves desktop profiles', () => {
	expect(getPairingPlatformId(Browsers.iOS())).toBe('1')
	expect(getPairingPlatformId(Browsers.android())).toBe('1')
	expect(getPairingPlatformId(Browsers.macOS('Safari'))).toBe('5')
})

test('shares a media query and only falls back while authorization is valid', async () => {
	const ev = new EventEmitter()
	const query = jest.fn().mockResolvedValueOnce({ tag: 'iq', attrs: {}, content: [
		{ tag: 'media_conn', attrs: { ttl: '1', auth_ttl: '10', auth: 'ticket' } }
	] }).mockRejectedValue(new Error('timeout'))
	makeNewsletterSocket.mockReturnValueOnce({ ev, query })
	const { refreshMediaConn } = makeMessagesSocket({ logger: { debug: jest.fn(), warn: jest.fn() } })
	try {
		const [first, second] = await Promise.all([refreshMediaConn(), refreshMediaConn()])
		expect(second).toBe(first)
		expect(query).toHaveBeenCalledTimes(1)
		expect(query.mock.calls[0][1]).toBe(5000)
		const now = jest.spyOn(Date, 'now').mockReturnValue(first.fetchDate.getTime() + 2000)
		expect(await refreshMediaConn()).toBe(first)
		expect(query).toHaveBeenCalledTimes(1)
		expect(await refreshMediaConn(true)).toBe(first)
		now.mockReturnValue(first.fetchDate.getTime() + 10001)
		await expect(refreshMediaConn()).rejects.toThrow('timeout')
	} finally {
		jest.restoreAllMocks()
		ev.emit('connection.update', { connection: 'close' })
	}
})
