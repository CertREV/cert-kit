/**
 * ─────────────────────────────────────────────────────────────────────────────
 * getVerifiedDelivery — the envelope PLUS the brand's render def, from the Delivery API
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * 1.1.0. The Delivery API answers a Builder placement with the signed artifact and, beside it,
 * the brand's resolved render-def projection as a top-level `renderDef` sibling (the same shape a
 * Shopify store carries in its `render_def` metafield). The envelope's signature covers `payload`
 * only, so the sibling rides the response without touching the signed bytes, and a tombstone
 * carries none. `getVerifiedEnvelope` keeps discarding it; this reads it.
 *
 * The same fetch, deadline, kernel and fail-closed rules as `getVerifiedEnvelope` (every sourcing
 * failure reports the reason it actually is; nothing throws into the render path). Two things are
 * different, and both are the point:
 *
 *  1. WHAT IS CACHED is the cryptographically verified PAYLOAD, not the verdict. The lifecycle
 *     policy (revoked, expired) and the subject match are re-run by `renderVerdict` on EVERY call,
 *     with the caller's clock. So a payload that was valid when fetched and expires while cached
 *     stops rendering at its `expiresAt`, not at the next refetch; and a refetch after the TTL
 *     picks up a tombstone (revocation) or a changed def with no write on the brand's side.
 *  2. The CACHE KEY is the Delivery URL plus the rendering placement, so a staging and a
 *     production origin never share an entry, and neither do two placements.
 *
 * 1.2.0-canary.5: an optional design PIN (`design`, CertREV's own canary replica only) asks the Delivery
 * API for one saved design version (`?design=<v>[&designBrand=<brand>]`). The pin is part of the URL, so
 * it is part of the cache key: a pinned read never shares an entry with the unpinned one. Without a pin
 * the URL and the key are exactly what 1.1.0 built.
 *
 * `peekVerifiedDelivery` is the synchronous read of the same cache: a React component suspends on
 * `getVerifiedDelivery` once, then reads the settled value without a second promise (which is what
 * keeps a streaming SSR render from suspending forever on a fresh promise every retry).
 *
 * 1.2.0: a suppressed read that only failed to REACH CertREV (the fetch threw or hit its deadline, a 5xx or other
 * non-OK status but 404/410, a body that is not JSON or not an object) is marked `unreachable`. It says nothing
 * about the credential, so a cache with a stale window keeps a verified entry over it (stale-if-error), and the
 * card paints its options face instead of nothing. A definitive answer (404/410, a key or signature that does not
 * verify, a revoked, expired or mismatched artifact) is never `unreachable`. `readVerifiedDelivery` is the
 * synchronous read that also serves a stale entry while refreshing it.
 *
 * 1.3.0: the response may also carry a server-rendered face as a second UNSIGNED sibling, `face: { html, css }`. It is
 * read the way `renderDef` is (shape-checked, malformed is dropped, never read unless the artifact verified) and cached
 * beside it, and `settleDelivery` hands it out only on a `render` verdict. NOTHING HERE VOUCHES FOR IT: the signature
 * does not cover it. What binds it is the signed `payload.content.faceDigest` (cert-contract 0.6.0), and a caller
 * paints it only after hashing it against that digest, as the Builder card does (`src/builder/delivered-face.ts`).
 *
 * 2.0.0: the response may also carry the contract-1 CARD DOCUMENT as a third UNSIGNED sibling, `card` (CertREV's portal
 * serves it only for a brand on contract 1). It is kept exactly as served when it is a JSON object (any other value,
 * `null` included, is no card), cached beside the payload, and handed out only on a `render` verdict. Like `face`,
 * NOTHING HERE VOUCHES FOR IT: the signed `payload.content.faceDigest` binds it (`contract: 1`, `doc`), and the Builder
 * card prints it only after its shape check and digest check pass (`src/builder/card-contract.ts`). A read with no
 * card is the 1.3.1 object exactly. The read is made with `credentials: 'omit'`: it never sends a cookie.
 */

import { cardDocumentDigest } from '../builder/card-contract.js'
import type { CertChromeRenderDef } from '../builder/cert-chrome-data.js'
import { type DeliveredFaceHashes, hashDeliveredFace } from '../builder/delivered-face.js'
import type {
	CertDeliveryArtifact,
	CertPayload,
	CertSignature,
	CertSuppressReason,
	CertVerdict,
	RenderContext,
	ResolvePublicKeyByKid,
} from '../contract/kernel.js'
import { renderVerdict, verifyArtifact } from '../contract/kernel.js'
import { TtlCache } from './cache.js'
import { DEFAULT_FETCH_TIMEOUT_MS, fetchWithDeadline } from './fetch-with-deadline.js'

/**
 * 1.3.0: the server-rendered face the Delivery API may serve beside the artifact. UNSIGNED and UNVERIFIED as carried
 * here: paint it only when sha256 of each half's UTF-8 bytes equals the signed `payload.content.faceDigest`, and the
 * digest's `defVersion` is the def served with it.
 */
export interface DeliveredFace {
	readonly html: string
	readonly css: string
}

/**
 * What one Delivery read settles to, as cached: a verified payload + its def (and, from 1.2.0, the signature it
 * verified with, so a server render can hand the signed envelope to the browser), or the reason not.
 */
export type CachedDelivery =
	| {
			readonly kind: 'verified'
			readonly payload: CertPayload
			readonly renderDef: CertChromeRenderDef | null
			/** Absent only in a cache filled by hand (a test, a custom cache); a read always keeps it. */
			readonly signature?: CertSignature
			/** 1.3.0: the unsigned face sibling, when the response carried a well-formed one; else absent. */
			readonly face?: DeliveredFace
			/** 2.0.0: the unsigned card-document sibling as served, when it was a JSON object; else absent. */
			readonly card?: Readonly<Record<string, unknown>>
			/**
			 * 2.0.0: the digest of `card` (lowercase hex sha256 of its RFC 8785 bytes; null when it cannot be computed),
			 * computed once by the read that cached it; present whenever `card` is. UNVERIFIED like the card: the caller
			 * compares it with the signed binding.
			 */
			readonly cardDigest?: string | null
			/** 2.0.0: the two hashes of `face`, computed once by the read; present whenever `face` is (null: no WebCrypto). */
			readonly faceHashes?: DeliveredFaceHashes | null
	  }
	| {
			readonly kind: 'suppressed'
			readonly reason: CertSuppressReason
			/** 1.2.0: true when CertREV was not reached (no answer about the credential); see the module header. */
			readonly unreachable?: true
			/** 2.0.1: the HTTP status, when CertREV answered with a non-OK status other than 404/410. */
			readonly status?: number
	  }

/** The answer for one render: the verdict AT THIS RENDER'S CLOCK, and the def to paint it with. */
export interface VerifiedDelivery {
	readonly verdict: CertVerdict
	/** The brand's render def, or null (no def resolved, a malformed one, or a suppress verdict). */
	readonly renderDef: CertChromeRenderDef | null
	/** The verified envelope's signature, on a `render` verdict whose read kept it; else undefined. */
	readonly signature?: CertSignature
	/** 1.2.0: on a suppress verdict, true when CertREV was not reached; else undefined. */
	readonly unreachable?: true
	/** 2.0.1: with `unreachable`, the HTTP status when CertREV answered with one (a 5xx, a 429, ...); else undefined. */
	readonly status?: number
	/**
	 * 1.3.0: on a `render` verdict, the server-rendered face served beside the artifact, when the response carried a
	 * well-formed one; else undefined (never on a suppress verdict). UNVERIFIED: see `DeliveredFace`.
	 */
	readonly face?: DeliveredFace
	/**
	 * 2.0.0: on a `render` verdict, the card document served beside the artifact (a JSON object, exactly as served);
	 * else undefined. UNVERIFIED: print it only after `parseCardDocument` and the digest check of
	 * `src/builder/card-contract.ts`, against the verified payload's `faceDigest`.
	 */
	readonly card?: Readonly<Record<string, unknown>>
	/** 2.0.0: `card`'s digest as the read computed it, beside `card`; see `CachedDelivery`. */
	readonly cardDigest?: string | null
	/** 2.0.0: `face`'s hashes as the read computed them, beside `face`; see `CachedDelivery`. */
	readonly faceHashes?: DeliveredFaceHashes | null
}

export interface GetVerifiedDeliveryOptions {
	/** Base URL of the CertREV app that serves the Delivery API, e.g. 'https://portal.certrev.com'. */
	readonly baseUrl: string
	readonly platform: string
	readonly externalId: string
	/** kid → public-key resolver. Required: no verify without keys. */
	readonly resolveKid: ResolvePublicKeyByKid
	/** Render context: the platform + externalId this edge IS, and the render's clock (`now`). */
	readonly context: RenderContext
	readonly fetchImpl?: typeof fetch
	/** Cache override. Defaults to the module-level shared delivery cache. */
	readonly cache?: TtlCache<CachedDelivery>
	/** TTL in ms for a VERIFIED read (default: the cache's positive TTL, 60_000 on the shared one). */
	readonly ttlMs?: number
	/** Deadline in ms for the fetch (default `DEFAULT_FETCH_TIMEOUT_MS`, 3s; the Builder card's runtime passes 8s). */
	readonly timeoutMs?: number
	/**
	 * 1.2.0-canary.5: read one saved design version instead of the brand's live def. CertREV's own canary
	 * replica only; production brands never send it. Build it with `parseDesignPin`.
	 */
	readonly design?: DesignPin
	/**
	 * 2.1.2: a second attempt for a read that did not reach CertREV. With it, a read that fails without reaching CertREV
	 * (a network error, a 5xx, a body that is not JSON) is tried once more at once, and a read that has not answered
	 * after `retryAfterMs` gets a second request beside it (the first keeps running); the first definitive answer wins.
	 * At most two requests. Absent: one request, as before 2.1.2.
	 */
	readonly retryAfterMs?: number
}

/**
 * A design pin: the saved design `version` the Delivery API should serve the def for, and optionally the
 * brand whose saved design it is (`brand`, a brand key). The API answers a pin it cannot honour with a
 * 404 or a 503, which settle to suppressed like any other failed read.
 */
export interface DesignPin {
	readonly version: number
	readonly brand?: string
}

/** Shared per-process cache: 60s for a verified read, 5s for a suppressed one. */
const sharedDeliveryCache = new TtlCache<CachedDelivery>({ ttlMs: 60_000, negativeTtlMs: 5_000 })

function suppressed(reason: CertSuppressReason): CachedDelivery {
	return { kind: 'suppressed', reason }
}

/** A read that did not reach CertREV: the same least-wrong reason as before 1.2.0, marked `unreachable`. */
function unreachable(status?: number): CachedDelivery {
	return {
		kind: 'suppressed',
		reason: 'unsupported_contract_version',
		unreachable: true,
		...(status === undefined ? {} : { status }),
	}
}

const isUnreachable = (v: CachedDelivery): boolean => v.kind === 'suppressed' && v.unreachable === true

/** The Delivery route; a design pin adds `?design=<v>` and, with a brand, `&designBrand=<brand>`. */
export function deliveryUrl(baseUrl: string, platform: string, externalId: string, design?: DesignPin): string {
	const base = baseUrl.replace(/\/+$/, '')
	const url = `${base}/api/cert/v1/delivery/${encodeURIComponent(platform)}/${encodeURIComponent(externalId)}`
	if (!design) return url
	const brand = design.brand === undefined ? '' : `&designBrand=${encodeURIComponent(design.brand)}`
	return `${url}?design=${design.version}${brand}`
}

/** Cache key: the URL (origin and pin included) × the placement rendering it. No clock: the TTL bounds time. */
export function deliveryCacheKey(
	opts: Pick<GetVerifiedDeliveryOptions, 'baseUrl' | 'platform' | 'externalId' | 'context' | 'design'>,
): string {
	return `delivery:${deliveryUrl(opts.baseUrl, opts.platform, opts.externalId, opts.design)}|${encodeURIComponent(opts.context.platform)}:${encodeURIComponent(opts.context.externalId)}`
}

const isString = (v: unknown): v is string => typeof v === 'string'
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** The pin's two grammars, the Delivery API's own: a version 1..999999999 with no leading zero, a brand key. */
const DESIGN_VERSION = /^[1-9][0-9]{0,8}$/
const DESIGN_BRAND = /^[a-z0-9](?:[a-z0-9-]{0,98}[a-z0-9])?$/

/**
 * The pin the canary replica passes (`{ design, designBrand? }`, as `designPinFromUrl` returns it),
 * judged. `undefined` ONLY for undefined or null: no pin. A `design` (string or number) and an optional
 * `designBrand` string that both pass the API's grammars are a pin. Anything else is `'invalid'`,
 * including a `designBrand` without a valid `design`, and the card renders nothing for it: a pin that
 * cannot be read never falls back to the live design. Keys other than these two are ignored.
 */
export function parseDesignPin(raw: unknown): DesignPin | 'invalid' | undefined {
	if (raw === undefined || raw === null) return undefined
	if (!isRecord(raw)) return 'invalid'
	const { design, designBrand } = raw
	const version = typeof design === 'number' ? String(design) : design
	if (typeof version !== 'string' || !DESIGN_VERSION.test(version)) return 'invalid'
	if (designBrand !== undefined && (typeof designBrand !== 'string' || !DESIGN_BRAND.test(designBrand))) {
		return 'invalid'
	}
	return designBrand === undefined ? { version: Number(version) } : { version: Number(version), brand: designBrand }
}

/**
 * The raw pin on a page URL, for the canary replica to hand the card as Builder `context`:
 * `searchParams` `design` and `designBrand`, as strings (`design` is '' when only `designBrand` is
 * there, which `parseDesignPin` judges invalid). `undefined` when neither is present, or when `url`
 * does not parse. Never throws; a relative URL is read against a placeholder origin.
 */
export function designPinFromUrl(url: string | URL): { design: string; designBrand?: string } | undefined {
	let params: URLSearchParams
	try {
		params = new URL(url, 'http://x').searchParams
	} catch {
		return undefined
	}
	const design = params.get('design')
	const designBrand = params.get('designBrand')
	if (design === null && designBrand === null) return undefined
	return designBrand === null ? { design: design ?? '' } : { design: design ?? '', designBrand }
}

/**
 * The def sibling, shape-checked. Anything that is not the metafield shape is null, which paints
 * the preset default (the same thing an absent def paints): a def is presentation, never a claim,
 * so a malformed one degrades the styling and nothing else. The TOKEN VALUES are not judged here;
 * `resolveBlockTheme` re-validates each at paint time and drops what is not a safe value.
 */
export function parseRenderDef(value: unknown): CertChromeRenderDef | null {
	if (!isRecord(value)) return null
	const { v, preset, rung, tokens, hidden, barInkFg, accentFg, face: faceName, layout, customFace } = value
	if (typeof v !== 'number' || !Number.isFinite(v)) return null
	if (!isString(preset) || !isString(rung) || !isRecord(tokens)) return null
	if (!Array.isArray(hidden) || !hidden.every(isString)) return null
	if (layout !== undefined && !isString(layout)) return null
	let face: CertChromeRenderDef['customFace']
	if (customFace !== undefined) {
		if (!isRecord(customFace) || !Array.isArray(customFace.placedFields) || !customFace.placedFields.every(isString)) {
			return null
		}
		face = { placedFields: [...customFace.placedFields] }
	}
	const tokenOut: Record<string, string> = {}
	for (const key of ['accentColor', 'surface', 'cornerRadius', 'fontSlot', 'barInk', 'inkColor'] as const) {
		if (isString(tokens[key])) tokenOut[key] = tokens[key]
	}
	return {
		v,
		preset,
		rung,
		tokens: tokenOut,
		...(barInkFg === '#141414' || barInkFg === '#ffffff' ? { barInkFg } : {}),
		// 1.2.0: the reader face's two keys. 1.1.x dropped both; they are kept only when well-formed, so a def that
		// carries neither parses to exactly the object 1.1.1 returned for it.
		...(accentFg === '#141414' || accentFg === '#ffffff' ? { accentFg } : {}),
		...(isString(faceName) ? { face: faceName } : {}),
		hidden: [...hidden],
		...(layout !== undefined ? { layout } : {}),
		...(face ? { customFace: face } : {}),
	}
}

/**
 * 1.3.0: the face sibling, shape-checked: an object whose `html` and `css` are both strings, copied to exactly those
 * two keys. Anything else is null, and the card paints exactly what it paints with no face. The markup is NOT judged
 * here; the signed digest judges it at paint time.
 */
export function parseDeliveredFace(value: unknown): DeliveredFace | null {
	if (!isRecord(value)) return null
	const { html, css } = value
	if (!isString(html) || !isString(css)) return null
	return { html, css }
}

/** Fetch, parse and cryptographically verify one Delivery response. Never throws. */
async function loadDelivery(opts: GetVerifiedDeliveryOptions): Promise<CachedDelivery> {
	const fetchImpl = opts.fetchImpl ?? globalThis.fetch
	let res: Response
	try {
		res = await fetchWithDeadline(
			fetchImpl,
			deliveryUrl(opts.baseUrl, opts.platform, opts.externalId, opts.design),
			{ headers: { accept: 'application/json' }, credentials: 'omit' },
			opts.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS,
		)
	} catch {
		// Unreachable, DNS/TLS, or the deadline. Same least-wrong member as getVerifiedEnvelope.
		return unreachable()
	}
	// Nothing served for this placement: never certified, or withdrawn. A LIVE revocation is a 200
	// tombstone, so a 4xx here genuinely means "no credential for this subject".
	if (res.status === 404 || res.status === 410) return suppressed('subject_mismatch')
	if (!res.ok) return unreachable(res.status)
	let body: unknown
	try {
		body = await res.json()
	} catch {
		return unreachable()
	}
	if (!isRecord(body)) return unreachable()
	let verdict: CertVerdict
	try {
		// `verifyArtifact`, so a tombstone verifies as itself and reports 'revoked'. The kernel reads
		// `payload` + `signature` (or the tombstone's own fields); the `renderDef` and (1.3.0) `face`
		// siblings are not part of what is verified, and are never read unless the artifact verified.
		verdict = await verifyArtifact(body as unknown as CertDeliveryArtifact, opts.resolveKid, { ...opts.context })
	} catch {
		return suppressed('unknown_key')
	}
	if (verdict.decision !== 'render') return suppressed(verdict.reason)
	// A `render` verdict came from an envelope (a tombstone never renders), so `signature` is the one just verified.
	const signature = isRecord(body.signature) ? (body.signature as unknown as CertSignature) : undefined
	const face = parseDeliveredFace(body.face)
	const card = isRecord(body.card) ? body.card : undefined
	// 2.0.0: the digests a render compares with the signed binding, computed here, once per read, so a render that waited
	// for this read never waits a second time. Under React 19, `use` matches promises by their order in a render: a
	// second suspension (on a digest) after the first (on this read) was handed this read's result, and the card failed.
	const cardDigest = card ? await cardDocumentDigest(card) : undefined
	const faceHashes = face ? await hashDeliveredFace(face) : undefined
	return {
		kind: 'verified',
		payload: verdict.payload,
		renderDef: parseRenderDef(body.renderDef),
		...(signature ? { signature } : {}),
		...(face ? { face, faceHashes } : {}),
		...(card ? { card, cardDigest } : {}),
	}
}

/**
 * 2.1.2: `loadDelivery` with one retry (`retryAfterMs`): a second request when the first fails without reaching CertREV,
 * or when it has not answered after `retryAfterMs`. Settles to the first answer that is not `unreachable`, else (both
 * requests failed) to the last failure. Never throws.
 */
function loadDeliveryWithRetry(opts: GetVerifiedDeliveryOptions): Promise<CachedDelivery> {
	const after = opts.retryAfterMs
	if (after === undefined || !Number.isFinite(after) || after < 0) return loadDelivery(opts)
	return new Promise<CachedDelivery>((resolve) => {
		let settled = false
		let started = 0
		let running = 0
		let hedge: ReturnType<typeof setTimeout> | undefined
		const attempt = () => {
			started += 1
			running += 1
			loadDelivery(opts).then((value) => {
				running -= 1
				if (settled) return
				if (!isUnreachable(value)) {
					settled = true
					if (hedge !== undefined) clearTimeout(hedge)
					resolve(value)
					return
				}
				if (started < 2) {
					if (hedge !== undefined) clearTimeout(hedge)
					attempt()
					return
				}
				if (running === 0) {
					settled = true
					resolve(value)
				}
			})
		}
		attempt()
		hedge = setTimeout(() => {
			if (!settled && started < 2) attempt()
		}, after)
	})
}

/** Apply the render-time policy to a cached read: lifecycle + subject at THIS render's clock. */
export function settleDelivery(cached: CachedDelivery, context: RenderContext): VerifiedDelivery {
	if (cached.kind === 'suppressed') {
		return {
			verdict: { decision: 'suppress', reason: cached.reason },
			renderDef: null,
			...(cached.unreachable ? { unreachable: true as const } : {}),
			...(cached.unreachable && cached.status !== undefined ? { status: cached.status } : {}),
		}
	}
	const verdict = renderVerdict(cached.payload, context)
	if (verdict.decision !== 'render') return { verdict, renderDef: null }
	return {
		verdict,
		renderDef: cached.renderDef,
		...(cached.signature ? { signature: cached.signature } : {}),
		...(cached.face ? { face: cached.face } : {}),
		...(cached.faceHashes !== undefined ? { faceHashes: cached.faceHashes } : {}),
		...(cached.card ? { card: cached.card } : {}),
		...(cached.cardDigest !== undefined ? { cardDigest: cached.cardDigest } : {}),
	}
}

/**
 * Fetch (if needed), verify, cache, and settle one Delivery read for one placement. FAIL-CLOSED:
 * the verdict is `render` only when the artifact verified against `resolveKid` AND, at
 * `context.now`, the payload is unrevoked, unexpired and for this placement.
 */
export async function getVerifiedDelivery(opts: GetVerifiedDeliveryOptions): Promise<VerifiedDelivery> {
	const cache = opts.cache ?? sharedDeliveryCache
	const cached = await cache.getOrLoad(
		deliveryCacheKey(opts),
		() => loadDeliveryWithRetry(opts),
		(v) => v.kind === 'suppressed',
		opts.ttlMs,
		isUnreachable,
	)
	return settleDelivery(cached, opts.context)
}

/**
 * 2.1.4: a read one server render starts and owns, never joined with another render's: under workerd a render must not
 * wait on another request's I/O (2.0.2), so a render that found another read of the placement running reads for itself
 * instead of painting nothing. A settled answer that is not transient is cached, unless a fresh entry landed while it ran
 * (a later read's answer, which may be a revocation, is never overwritten). Never throws.
 */
export async function getVerifiedDeliveryOwnRead(opts: GetVerifiedDeliveryOptions): Promise<VerifiedDelivery> {
	const cache = opts.cache ?? sharedDeliveryCache
	const key = deliveryCacheKey(opts)
	// One attempt, no hedged retry: the read already running beside it is that render's second chance, and a burst of
	// renders during an outage must not double its requests.
	const value = await loadDelivery(opts)
	if (!isUnreachable(value) && cache.peek(key) === undefined) {
		const negative = value.kind === 'suppressed'
		cache.set(key, value, negative, negative ? undefined : opts.ttlMs)
	}
	return settleDelivery(value, opts.context)
}

/**
 * 1.2.0, the synchronous read a render uses: the settled answer for a fresh cached read; or, inside the cache's
 * stale window, the stale read's answer at once while ONE background refresh (the same fetch `getVerifiedDelivery`
 * makes) replaces it; else `undefined`, and the caller awaits `getVerifiedDelivery`. The verdict is still settled
 * at `context.now`, so a stale payload that has expired or been revoked in its own fields still suppresses.
 */
export function readVerifiedDelivery(opts: GetVerifiedDeliveryOptions): VerifiedDelivery | undefined {
	const cache = opts.cache ?? sharedDeliveryCache
	const cached = cache.peekOrRefresh(
		deliveryCacheKey(opts),
		() => loadDeliveryWithRetry(opts),
		(v) => v.kind === 'suppressed',
		opts.ttlMs,
		isUnreachable,
	)
	return cached === undefined ? undefined : settleDelivery(cached, opts.context)
}

/**
 * The synchronous read: the settled answer when a fresh read is cached, else `undefined` (the
 * caller then awaits `getVerifiedDelivery`). Never fetches.
 */
export function peekVerifiedDelivery(
	opts: Pick<GetVerifiedDeliveryOptions, 'baseUrl' | 'platform' | 'externalId' | 'context' | 'cache' | 'design'>,
): VerifiedDelivery | undefined {
	const cached = (opts.cache ?? sharedDeliveryCache).peek(deliveryCacheKey(opts))
	return cached === undefined ? undefined : settleDelivery(cached, opts.context)
}

/**
 * 2.0.2: the settled answer for "CertREV was not reached in time": what a server render prints when it stops waiting
 * (its deadline passed, or another request's read of the placement is in flight). Nothing, reported as
 * `delivery_unreachable`, exactly as for a read that failed.
 */
export function unreachableDelivery(): VerifiedDelivery {
	return settleDelivery(unreachable(), { platform: 'builder', externalId: '', now: new Date(0) })
}

/**
 * 2.0.2: remember that a read of one placement did not reach CertREV in time (a render stopped waiting for it), so the
 * cache answers the placement at once for its failure window. A no-op on a cache with no failure window beyond 2.0.1's
 * negative entry. Never touches a verified entry.
 */
export function rememberDeliveryUnreachable(
	opts: Pick<GetVerifiedDeliveryOptions, 'baseUrl' | 'platform' | 'externalId' | 'context' | 'cache' | 'design'>,
): void {
	;(opts.cache ?? sharedDeliveryCache).markFailed(deliveryCacheKey(opts), unreachable())
}

/** 2.0.2: whether a read of one placement is already running in `cache` (a render's, or a background refresh). */
export function deliveryLoading(
	opts: Pick<GetVerifiedDeliveryOptions, 'baseUrl' | 'platform' | 'externalId' | 'context' | 'cache' | 'design'>,
): boolean {
	return (opts.cache ?? sharedDeliveryCache).loading(deliveryCacheKey(opts))
}

/**
 * 2.1.2: the placement's last good answer, settled at `context.now`: the verified read the cache still holds (fresh,
 * stale, or past its stale window inside the cache's `lastGoodMs`), or `undefined`. A definitive no replaces it in the
 * cache, and a payload that has expired or been revoked in its own fields still settles to suppress. Starts no read.
 */
export function lastGoodDelivery(
	opts: Pick<GetVerifiedDeliveryOptions, 'baseUrl' | 'platform' | 'externalId' | 'context' | 'cache' | 'design'>,
): VerifiedDelivery | undefined {
	const cached = (opts.cache ?? sharedDeliveryCache).lastGood(deliveryCacheKey(opts))
	return cached === undefined ? undefined : settleDelivery(cached, opts.context)
}

/** 2.1.2: whether the placement's refresh backoff runs (a read of it just failed to reach CertREV). */
export function deliveryBackingOff(
	opts: Pick<GetVerifiedDeliveryOptions, 'baseUrl' | 'platform' | 'externalId' | 'context' | 'cache' | 'design'>,
): boolean {
	return (opts.cache ?? sharedDeliveryCache).backingOff(deliveryCacheKey(opts))
}

/** Drop the cached read for one placement (e.g. from a revocation webhook); with `design`, that pinned read. */
export function invalidateDelivery(
	opts: Pick<GetVerifiedDeliveryOptions, 'baseUrl' | 'platform' | 'externalId' | 'context' | 'design'>,
	cache: TtlCache<CachedDelivery> = sharedDeliveryCache,
): void {
	cache.delete(deliveryCacheKey(opts))
}

export { sharedDeliveryCache }
