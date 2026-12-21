import { afterAll, beforeEach, expect, test } from 'bun:test'
import { createR2Client } from './r2.ts'

const OBJECTS_PATH = '/client/v4/accounts/acct/r2/buckets/assets/objects'
const PAGE_SIZE = 2

const objects = new Map<string, { body: Uint8Array; contentType: string | null }>()
const requests: string[] = []
let validToken = 'token-1'
let issuedToken = 'token-1'
let tokenFetches = 0
let failNextTokenFetch = false
let rateLimitNext = 0
let lastJurisdiction: string | null = null

const envelope = (status: number, result: unknown, errors: { code: number; message: string }[] = [], resultInfo?: unknown) =>
	Response.json({ success: errors.length === 0, errors, messages: [], result, ...(resultInfo ? { result_info: resultInfo } : {}) }, { status })

/** The slice of Cloudflare's R2 REST object API the CLI uses, with its quirks: no result_info on the last listing page, a delete of a missing key that answers 200 with success: false. */
const server = Bun.serve({
	port: 0,
	async fetch(request) {
		const url = new URL(request.url)
		requests.push(`${request.method} ${url.pathname}${url.search}`)
		lastJurisdiction = request.headers.get('cf-r2-jurisdiction')
		if (rateLimitNext > 0) {
			rateLimitNext--
			return new Response(JSON.stringify({ success: false, errors: [{ code: 971, message: 'throttled' }] }), {
				status: 429,
				headers: { 'retry-after': '0', 'content-type': 'application/json' },
			})
		}
		if (request.headers.get('authorization') !== `Bearer ${validToken}`) return envelope(400, null, [{ code: 9106, message: 'Authentication failed (status: 400)' }])
		if (url.pathname === OBJECTS_PATH) {
			const prefix = url.searchParams.get('prefix') ?? ''
			if (prefix === 'broken/') return Response.json({ success: true, errors: [], result: [], result_info: { is_truncated: true } })
			const perPage = Math.min(PAGE_SIZE, Number(url.searchParams.get('per_page')))
			const keys = [...objects.keys()].filter(key => key.startsWith(prefix)).sort()
			const start = Number(url.searchParams.get('cursor') ?? '0')
			const result = keys.slice(start, start + perPage).map(key => ({ key, size: objects.get(key)?.body.length ?? 0 }))
			const truncated = start + perPage < keys.length
			return envelope(200, result, [], truncated ? { cursor: String(start + perPage), is_truncated: true } : undefined)
		}
		const key = url.pathname.slice(`${OBJECTS_PATH}/`.length).split('/').map(decodeURIComponent).join('/')
		if (key === 'forbidden.txt') return envelope(403, null, [{ code: 10003, message: 'Access denied' }])
		if (key === 'odd.txt') return Response.json({ message: 'not an envelope' }, { status: 500 })
		if (key === 'gateway.txt') return new Response('<html>Bad gateway</html>', { status: 502, headers: { 'content-type': 'text/html' } })
		if (request.method === 'PUT') {
			objects.set(key, { body: new Uint8Array(await request.arrayBuffer()), contentType: request.headers.get('content-type') })
			return envelope(200, { key })
		}
		if (request.method === 'DELETE') {
			if (key === 'locked.txt') return envelope(200, null, [{ code: 10058, message: 'Object is locked' }])
			if (key === 'silent.txt') return Response.json({ success: false, errors: [], result: null })
			if (!objects.delete(key)) return envelope(200, null, [{ code: 10007, message: 'The specified key does not exist.' }])
			return envelope(200, { key })
		}
		return envelope(405, null, [{ code: 10000, message: 'unexpected method in the fake' }])
	},
})

const client = createR2Client({
	accountId: 'acct',
	bucket: 'assets',
	apiBaseUrl: `http://127.0.0.1:${server.port}/client/v4`,
	fetchToken,
})

async function fetchToken(): Promise<string> {
	tokenFetches++
	if (failNextTokenFetch) {
		failNextTokenFetch = false
		throw new Error('not signed in')
	}
	return issuedToken
}

beforeEach(() => {
	requests.length = 0
})

afterAll(() => {
	server.stop(true)
})

test('uploads a file with its content type, keys with reserved characters included', async () => {
	await client.put('assets/demo/Příliš 50%+.jpg', new Blob([new Uint8Array([255, 216, 255])]), 'image/jpeg')
	expect(requests.at(-1)).toBe(`PUT ${OBJECTS_PATH}/assets/demo/P%C5%99%C3%ADli%C5%A1%2050%25%2B.jpg`)
	expect(objects.get('assets/demo/Příliš 50%+.jpg')).toEqual({ body: new Uint8Array([255, 216, 255]), contentType: 'image/jpeg' })
	expect(lastJurisdiction).toBeNull()
})

test('a failed request is thrown with what the API said', async () => {
	await expect(client.put('forbidden.txt', 'x', 'text/plain')).rejects.toThrow('[10003] Access denied')
	await expect(client.put('gateway.txt', 'x', 'text/plain')).rejects.toThrow('R2 API 502: <html>Bad gateway</html>')
	await expect(client.put('odd.txt', 'x', 'text/plain')).rejects.toThrow('R2 API 500')
})

test('a key with a dot segment is refused before any request', async () => {
	await expect(client.put('assets/demo/../other/a.jpg', 'x', 'image/jpeg')).rejects.toThrow('"." or ".." segment')
	await expect(client.delete('assets/./a.jpg')).rejects.toThrow('"." or ".." segment')
	expect(requests).toHaveLength(0)
})

test('a truncated listing without a cursor fails instead of looking complete', async () => {
	await expect(client.list('broken/')).rejects.toThrow('truncated page without a cursor')
})

test('lists every object under the prefix across pages, or only the first few', async () => {
	for (const name of ['1', '2', '3', '4', '5']) await client.put(`assets/list/${name}.jpg`, 'xx', 'image/jpeg')
	requests.length = 0
	expect(await client.list('assets/list/')).toEqual(['1', '2', '3', '4', '5'].map(name => ({ key: `assets/list/${name}.jpg`, size: 2 })))
	expect(requests).toHaveLength(3)
	expect((await client.list('assets/list/', 1)).map(o => o.key)).toEqual(['assets/list/1.jpg'])
})

test('deleting a missing key succeeds; a refused delete throws despite the 200', async () => {
	await client.delete('assets/demo/never-there.jpg')
	await expect(client.delete('locked.txt')).rejects.toThrow('[10058] Object is locked')
	await expect(client.delete('silent.txt')).rejects.toThrow('R2 delete silent.txt failed')
})

test('a refused token is fetched again once, by one request for all that saw it', async () => {
	await client.put('assets/auth/1.txt', 'x', 'text/plain')
	const before = tokenFetches
	validToken = issuedToken = 'token-2'
	const listed = [{ key: 'assets/auth/1.txt', size: 1 }]
	expect(await Promise.all([client.list('assets/auth/'), client.list('assets/auth/')])).toEqual([listed, listed])
	expect(tokenFetches).toBe(before + 1)
})

test('a failed token fetch is not kept: the next request asks again', async () => {
	const other = createR2Client({ accountId: 'acct', bucket: 'assets', apiBaseUrl: `http://127.0.0.1:${server.port}/client/v4`, fetchToken })
	failNextTokenFetch = true
	await expect(other.list('assets/auth/')).rejects.toThrow('not signed in')
	expect(await other.list('assets/auth/')).toEqual([{ key: 'assets/auth/1.txt', size: 1 }])
})

test('a token still refused after a fresh one fails the request', async () => {
	validToken = 'token-3'
	await expect(client.list('assets/auth/')).rejects.toThrow('[9106] Authentication failed')
	validToken = 'token-2'
})

test('a rate-limited request waits and is sent again', async () => {
	rateLimitNext = 1
	await client.put('assets/limit/1.txt', 'x', 'text/plain')
	expect(requests.filter(request => request === `PUT ${OBJECTS_PATH}/assets/limit/1.txt`)).toHaveLength(2)
	expect(objects.has('assets/limit/1.txt')).toBe(true)
})

test('a bucket in a jurisdiction is addressed with its header', async () => {
	const eu = createR2Client({ accountId: 'acct', bucket: 'assets', jurisdiction: 'eu', apiBaseUrl: `http://127.0.0.1:${server.port}/client/v4`, fetchToken: async () => issuedToken })
	await eu.list('assets/none/')
	expect(lastJurisdiction).toBe('eu')
})
