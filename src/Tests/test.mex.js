const { executeWMexQuery } = require('../Socket/mex')

const mex = content => executeWMexQuery({}, 'query-id', 'field', async () => ({
	tag: 'iq', attrs: {}, content: [{ tag: 'result', attrs: {}, content }]
}), () => 'tag')

test.each([
	Buffer.from('{"data":{"field":"ok"}}'),
	new Uint8Array(Buffer.from('{"data":{"field":"ok"}}')),
	'  {"data":{"field":"ok"}}  '
])('decodes MEX payloads from binary and text responses', async content => {
	await expect(mex(content)).resolves.toBe('ok')
})

test.each(['<html>', '{bad json'])('reports the query and field for an invalid MEX response', async content => {
	await expect(mex(content)).rejects.toMatchObject({
		data: { queryId: 'query-id', dataPath: 'field' }, output: { statusCode: 400 }
	})
})
