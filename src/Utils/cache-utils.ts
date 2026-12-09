import NodeCache from '@cacheable/node-cache'

const caches = {
	lidCache: new NodeCache({ stdTTL: 3600, checkperiod: 600, useClones: false }),
	sendMessageCache: new NodeCache({ stdTTL: 600, checkperiod: 120, useClones: false, maxKeys: 1000 }),
	forceSession: new NodeCache({ stdTTL: 600, checkperiod: 120, useClones: false}),
	groupMetaCache: new NodeCache({ stdTTL: 3600, checkperiod: 120, useClones: false, maxKeys: 1000 }),
	profilePicture: new NodeCache({ stdTTL: 7200, checkperiod: 240, useClones: false, maxKeys: 1000 }),
	onWhatsapp: new NodeCache({ stdTTL: 7200, checkperiod: 240, useClones: false, maxKeys: 1000 }),
	msgRetryCache: new NodeCache({ stdTTL: 86400, checkperiod: 120, useClones: false, maxKeys: 2000 }),
	callOfferCache: new NodeCache({ stdTTL: 300, checkperiod: 60, useClones: false, maxKeys: 1000 }),
	placeholderResendCache: new NodeCache({ stdTTL: 3600, checkperiod: 120, useClones: false, maxKeys: 2000 })
}

/**
 * Device-list cache for ONE socket (MSG-ABSENT-119-1). The cached list of our own user excludes this socket's
 * device (`extractDeviceJids`), so a cache shared by several sockets in the same process made another account skip
 * that device when sending to us ("Message absent from node"). Same validity as the old shared cache.
 */
export const makeDevicesCache = () => new NodeCache({ stdTTL: 1000, checkperiod: 300, useClones: false })

export default caches
