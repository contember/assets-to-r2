/**
 * R2 through Cloudflare's REST object API, authorized by the operator's `wrangler login` OAuth session —
 * no S3 key to create, store or revoke.
 *
 * Limits of this API that the CLI works within: one PUT carries at most 300 MB (there is no multipart),
 * HEAD is not supported, and the R2 gateway allows 1200 requests per 300 s per user.
 */

const CLOUDFLARE_API = 'https://api.cloudflare.com/client/v4'
export const MAX_UPLOAD_BYTES = 300 * 1024 * 1024
const LIST_PAGE_SIZE = 1000
const MAX_RATE_LIMITED_RETRIES = 10
const MAX_RETRY_DELAY_MS = 300_000
const MIN_RETRY_DELAY_MS = 1000
const NO_SUCH_KEY = 10007
/** What the API answers an expired or revoked token with. */
const AUTH_FAILURE_CODES = new Set([9106, 10000])

export class R2ApiError extends Error {
	constructor(
		readonly status: number,
		readonly codes: number[],
		message: string,
	) {
		super(message)
		this.name = 'R2ApiError'
	}
}

export interface R2ClientOptions {
	accountId: string
	bucket: string
	/** For buckets created in a jurisdiction (`eu`, `fedramp`); omit for the default one. */
	jurisdiction?: string
	apiBaseUrl?: string
	/** Called once, and again after the API refused or failed to fetch the last one. Defaults to `wrangler auth token`. */
	fetchToken?: () => Promise<string>
}

export interface R2Object {
	key: string
	size: number
}

export type R2Body = string | Uint8Array | Blob

export interface R2Client {
	put(key: string, body: R2Body, contentType: string): Promise<void>
	/** Every object under the prefix, or the first `limit` of them. */
	list(prefix: string, limit?: number): Promise<R2Object[]>
	delete(key: string): Promise<void>
}

interface ApiError {
	code: number
	message: string
}

interface Envelope {
	success: boolean
	errors: ApiError[]
	result: unknown
	resultInfo?: { cursor?: string; isTruncated?: boolean }
}

export function createR2Client(options: R2ClientOptions): R2Client {
	const apiBaseUrl = options.apiBaseUrl ?? CLOUDFLARE_API
	const fetchToken = options.fetchToken ?? readWranglerToken
	const bucketPath = `${apiBaseUrl}/accounts/${options.accountId}/r2/buckets/${options.bucket}/objects`
	let token: Promise<string> | null = null

	function currentToken(): Promise<string> {
		token ??= fetchToken().catch((error: unknown) => {
			// A failed fetch is not kept: the next request asks again.
			token = null
			throw error
		})
		return token
	}

	async function send(method: string, url: string, body?: R2Body, contentType?: string): Promise<Response> {
		let refreshed = false
		let rateLimited = 0
		while (true) {
			const used = currentToken()
			const headers = new Headers({ authorization: `Bearer ${await used}` })
			if (options.jurisdiction) headers.set('cf-r2-jurisdiction', options.jurisdiction)
			if (contentType) headers.set('content-type', contentType)
			const response = await fetch(url, { method, headers, body })
			if (response.ok) return response
			if (response.status === 429 && rateLimited < MAX_RATE_LIMITED_RETRIES) {
				rateLimited++
				await response.body?.cancel()
				await Bun.sleep(retryDelayMs(response, rateLimited))
				continue
			}
			const error = await readError(response)
			if (!refreshed && (response.status === 401 || error.codes.some(code => AUTH_FAILURE_CODES.has(code)))) {
				refreshed = true
				// Only the first request to see the refusal drops the token; the others pick up its replacement.
				if (token === used) token = null
				continue
			}
			throw error
		}
	}

	async function sendForEnvelope(method: string, url: string, body?: R2Body, contentType?: string): Promise<{ status: number; envelope: Envelope }> {
		const response = await send(method, url, body, contentType)
		return { status: response.status, envelope: parseEnvelope(await response.json()) }
	}

	return {
		async put(key, body, contentType) {
			const { status, envelope } = await sendForEnvelope('PUT', objectUrl(bucketPath, key), body, contentType)
			assertSuccess(status, envelope, `upload ${key}`)
		},

		async list(prefix, limit) {
			const objects: R2Object[] = []
			let cursor: string | undefined
			do {
				const url = new URL(bucketPath)
				url.searchParams.set('prefix', prefix)
				url.searchParams.set('per_page', String(Math.min(LIST_PAGE_SIZE, limit ?? LIST_PAGE_SIZE)))
				if (cursor !== undefined) url.searchParams.set('cursor', cursor)
				const { status, envelope } = await sendForEnvelope('GET', url.toString())
				assertSuccess(status, envelope, `list ${prefix}`)
				objects.push(...parseObjects(envelope.result))
				if (envelope.resultInfo?.isTruncated && envelope.resultInfo.cursor === undefined) {
					throw new Error(`R2 list ${prefix}: truncated page without a cursor`)
				}
				cursor = envelope.resultInfo?.isTruncated ? envelope.resultInfo.cursor : undefined
			} while (cursor !== undefined && (limit === undefined || objects.length < limit))
			return limit === undefined ? objects : objects.slice(0, limit)
		},

		async delete(key) {
			const { status, envelope } = await sendForEnvelope('DELETE', objectUrl(bucketPath, key))
			// A missing key answers 200 with success: false; deleting it is done, as with S3.
			if (envelope.errors.length > 0 && envelope.errors.every(error => error.code === NO_SUCH_KEY)) return
			assertSuccess(status, envelope, `delete ${key}`)
		},
	}
}

/** Slashes stay literal in the path, as the API requires; everything else is percent-encoded. */
function objectUrl(bucketPath: string, key: string): string {
	const segments = key.split('/')
	// fetch resolves dot segments, which would point the request at another key or outside the bucket.
	if (segments.some(segment => segment === '.' || segment === '..')) throw new Error(`R2 key with a "." or ".." segment: ${key}`)
	return `${bucketPath}/${segments.map(encodeURIComponent).join('/')}`
}

function assertSuccess(status: number, envelope: Envelope, action: string): void {
	if (envelope.success) return
	throw new R2ApiError(status, envelope.errors.map(error => error.code), `R2 ${action} failed: ${describeErrors(envelope.errors)}`)
}

async function readError(response: Response): Promise<R2ApiError> {
	const text = await response.text()
	const errors = response.headers.get('content-type')?.includes('application/json') ? errorsOf(JSON.parse(text)) : undefined
	if (errors === undefined) return new R2ApiError(response.status, [], `R2 API ${response.status}: ${text.slice(0, 200)}`)
	return new R2ApiError(response.status, errors.map(error => error.code), `R2 API ${response.status}: ${describeErrors(errors)}`)
}

function describeErrors(errors: ApiError[]): string {
	return errors.map(error => `[${error.code}] ${error.message}`).join('; ') || 'no error detail'
}

function retryDelayMs(response: Response, attempt: number): number {
	const retryAfter = /^\d+$/.exec(response.headers.get('retry-after') ?? '')?.[0]
	// `ratelimit: "<policy>";r=<remaining>;t=<seconds until the window resets>`
	const reset = /;t=(\d+)/.exec(response.headers.get('ratelimit') ?? '')?.[1]
	const seconds = Number(retryAfter ?? reset ?? 2 ** attempt)
	return Math.min(Math.max(seconds * 1000, MIN_RETRY_DELAY_MS), MAX_RETRY_DELAY_MS)
}

// ------------------------------------------------------------- parsing ---

function isRecord(value: unknown): value is { [key: string]: unknown } {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** The error list of a Cloudflare API envelope, or undefined when the value is not one. */
function errorsOf(value: unknown): ApiError[] | undefined {
	if (!isRecord(value) || !Array.isArray(value.errors)) return undefined
	return value.errors.map((error): ApiError => {
		if (!isRecord(error) || typeof error.code !== 'number') throw new Error(`unexpected Cloudflare API error: ${JSON.stringify(error)}`)
		return { code: error.code, message: typeof error.message === 'string' ? error.message : '' }
	})
}

function parseEnvelope(value: unknown): Envelope {
	const errors = errorsOf(value)
	if (!isRecord(value) || typeof value.success !== 'boolean' || errors === undefined) {
		throw new Error(`unexpected Cloudflare API response: ${JSON.stringify(value).slice(0, 200)}`)
	}
	// Absent on the last page of a listing.
	const info = value.result_info
	const resultInfo = isRecord(info)
		? {
				cursor: typeof info.cursor === 'string' ? info.cursor : undefined,
				isTruncated: info.is_truncated === true,
			}
		: undefined
	return { success: value.success, errors, result: value.result, resultInfo }
}

function parseObjects(result: unknown): R2Object[] {
	if (!Array.isArray(result)) throw new Error('unexpected R2 listing: result is not an array')
	return result.map((object): R2Object => {
		if (!isRecord(object) || typeof object.key !== 'string' || typeof object.size !== 'number') {
			throw new Error(`unexpected R2 listing entry: ${JSON.stringify(object)}`)
		}
		return { key: object.key, size: object.size }
	})
}

// --------------------------------------------------------------- token ---

/** Kept from wrangler so that it answers with the OAuth session rather than an API token or key set for another tool. */
const API_CREDENTIAL_ENV = new Set(['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_API_KEY', 'CLOUDFLARE_EMAIL', 'CF_API_TOKEN', 'CF_API_KEY', 'CF_EMAIL'])

/** The token of the operator's `wrangler login` OAuth session; wrangler refreshes an expired one itself. */
export async function readWranglerToken(): Promise<string> {
	const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !API_CREDENTIAL_ENV.has(name)))
	const proc = Bun.spawn([process.execPath, 'x', 'wrangler@4', 'auth', 'token', '--json'], { stdout: 'pipe', stderr: 'pipe', env })
	const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
	if (exitCode !== 0) throw new Error(`\`wrangler auth token\` failed (exit ${exitCode}); sign in with \`bunx wrangler login\`.\n${stderr}`)
	const parsed: unknown = JSON.parse(stdout)
	if (!isRecord(parsed) || typeof parsed.token !== 'string' || parsed.token === '') {
		throw new Error('`wrangler auth token --json` returned no token; sign in with `bunx wrangler login`.')
	}
	if (parsed.type !== 'oauth') {
		throw new Error(
			`wrangler answered with an ${String(parsed.type)}, not the OAuth session: remove the Cloudflare API credential from ${process.cwd()}/.env, which wrangler reads itself.`,
		)
	}
	return parsed.token
}
