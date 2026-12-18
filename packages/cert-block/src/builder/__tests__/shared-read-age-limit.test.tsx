/**
 * 2.1.5: the age limit on a shared server read (`CARD_SHARED_READ_MAX_AGE_MS`), on React 18 (`pnpm test`) and React
 * 19.3.1 (`vitest.react19.config.ts`, the same file).
 *
 * workerd (Oxygen) as the card meets it: a request's pending fetches AND timers never fire once its response has ended.
 * Each request below runs in its own "context"; when its response ends (or its client gives up) the context dies, and
 * with it the timers and fetches it started. React's own timers belong to the context too.
 *
 * B1 (the 2.1.4 replica, React 18): on a page that renders twice (a body Suspense whose fallback is the page), the
 * fallback copy's card starts the placement's read and shares it; the real copy paints from a read of its own, the
 * response ends, and the fallback's read never settles. Through 2.1.4 it stayed shared for the life of the isolate, and
 * once the cached card went stale every later render of the placement joined it and waited until the runtime killed the
 * request (the replica: Cloudflare 1102 after 30 s).
 */
import * as React from 'react'
import { Suspense } from 'react'
import { renderToReadableStream } from 'react-dom/server.browser'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CertReviewCard, type CertReviewCardProps } from '../cert-review-card.js'
import {
	CARD_DELIVERY_TIMEOUT_MS,
	CARD_SERVER_WAIT_MS,
	CARD_SHARED_READ_MAX_AGE_MS,
	setCardDeliveryRuntimeForTests,
} from '../delivery-runtime.js'
import { aiReadableFixture, MASKED_FACTS, readableFacts } from './ai-readable-shapes.js'
import { contractBody } from './contract-v1-shapes.js'
import { deliveryBody, ENTRY_ID, type FixtureIssuer, json, MARKER, makeIssuer } from './delivery-harness.js'
import { OPTIONS_ONLY_SHAPES } from './options-only-shapes.js'

/** The expert memo's text: it appears twice in each painted card slot. */
const PAINTED = 'I reviewed the retinol claims'
/** A request still unanswered after this is reported as hung (the replica's client gave up at 30 s; 5 s is the pass bar). */
const HUNG_MS = 5_000

interface Context {
	alive: boolean
	readonly timers: Set<ReturnType<typeof setTimeout>>
}

const realSetTimeout = globalThis.setTimeout
const realClearTimeout = globalThis.clearTimeout
let issuer: FixtureIssuer
let restore: () => void
let warn: ReturnType<typeof vi.spyOn>
let consoleError: ReturnType<typeof vi.spyOn>
/** The clock's offset from the wall clock: moves a request into a later minute without waiting for it. */
let offset = 0
let fetches = 0
/** How the next fetches answer, in order (ms, or 'never'); past the list, 100 ms. */
let answers: Array<number | 'never'> = []
/** The context in force: timers and fetches started under it die with it. */
let current: Context | null = null
/** 2.1.6: what a fetch that answers answers with (the 1.3.1 envelope by default; a contract-1 document below). */
let served: (() => unknown) | null = null

const card = (o: Partial<CertReviewCardProps> = {}) => (
	<CertReviewCard
		{...(OPTIONS_ONLY_SHAPES.todaysExport as CertReviewCardProps)}
		delivery={MARKER}
		builderContext={{ content: { id: ENTRY_ID } }}
		{...o}
	/>
)
const Article = () => (
	<main>
		<div>{card()}</div>
		<div>{card({ mode: 'sidebar' })}</div>
	</main>
)
interface Gate {
	done: boolean
	p: Promise<void>
}
function GateOpen({ gate, children }: { gate: Gate; children: React.ReactNode }) {
	if (!gate.done) throw gate.p
	return <>{children}</>
}

/** 2.1.6: the last bot response's whole page. */
let lastHtml = ''

interface Outcome {
	readonly hung: boolean
	readonly ms: number
	readonly painted: number
	readonly skipped: number
}

/**
 * One bot request (the stream's `allReady`, as a no-JS crawler gets the page) in a context of its own. `doubleRender`:
 * a headless storefront's shape: the page as the body Suspense's fallback first, then the page. `endAfterMs`: the response ends then
 * whatever it holds (a client that gave up, or a response that ended under a read it did not wait for).
 */
async function botRequest(opts: { doubleRender?: boolean; endAfterMs?: number } = {}): Promise<Outcome> {
	const ctx: Context = { alive: true, timers: new Set() }
	const started = performance.now()
	const run = async (): Promise<Omit<Outcome, 'ms' | 'hung'>> => {
		current = ctx
		let page: React.ReactElement = <Article />
		if (opts.doubleRender) {
			const gate = { done: false } as Gate
			gate.p = new Promise<void>((resolve) =>
				setTimeout(() => {
					gate.done = true
					resolve()
				}, 5),
			)
			page = (
				<Suspense fallback={<Article />}>
					<GateOpen gate={gate}>
						<Article />
					</GateOpen>
				</Suspense>
			)
		}
		const stream = await renderToReadableStream(
			<html lang="en">
				<body>{page}</body>
			</html>,
		)
		await stream.allReady
		const html = await new Response(stream).text()
		lastHtml = html
		return { painted: html.split(PAINTED).length - 1, skipped: html.split('data-certrev-skipped=').length - 1 }
	}
	const limit = opts.endAfterMs ?? HUNG_MS
	const result = await Promise.race([run(), new Promise<null>((r) => realSetTimeout(() => r(null), limit))])
	// The response ended (or its client gave up): the context dies, with its timers and its fetches.
	ctx.alive = false
	for (const t of ctx.timers) realClearTimeout(t)
	if (current === ctx) current = null
	const ms = Math.round(performance.now() - started)
	return result ? { ...result, hung: false, ms } : { painted: 0, skipped: 0, hung: opts.endAfterMs === undefined, ms }
}

beforeEach(() => {
	offset = 0
	fetches = 0
	answers = []
	warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
	consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
	issuer = makeIssuer()
	// A timer belongs to the context in force when it was set, and runs in it.
	vi.stubGlobal('setTimeout', ((fn: (...a: unknown[]) => void, ms?: number, ...args: unknown[]) => {
		const ctx = current
		const t = realSetTimeout(() => {
			ctx?.timers.delete(t)
			const previous = current
			current = ctx
			try {
				fn(...args)
			} finally {
				current = previous
			}
		}, ms)
		ctx?.timers.add(t)
		return t
	}) as typeof setTimeout)
	// A fetch answers in its context; one whose context died by then never answers.
	const fetchImpl = (async () => {
		const ctx = current
		fetches += 1
		const answer = answers.shift() ?? 100
		if (answer === 'never') return new Promise<Response>(() => {})
		await new Promise<void>((resolve) => realSetTimeout(resolve, answer))
		if (ctx && !ctx.alive) return new Promise<Response>(() => {})
		current = ctx
		return json(served ? served() : deliveryBody(issuer.envelope()))
	}) as typeof fetch
	restore = setCardDeliveryRuntimeForTests({
		resolveKid: issuer.resolveKid,
		fetchImpl: () => fetchImpl,
		now: () => Date.now() + offset,
		timeoutMs: CARD_DELIVERY_TIMEOUT_MS,
		serverWaitMs: CARD_SERVER_WAIT_MS,
	})
})

afterEach(() => {
	served = null
	restore()
	warn.mockRestore()
	consoleError.mockRestore()
	vi.unstubAllGlobals()
	current = null
})

describe(`a shared server read has an age limit (React ${React.version})`, () => {
	it('defaults to 3 s, twice the server wait', () => {
		expect(CARD_SHARED_READ_MAX_AGE_MS).toBe(3_000)
		expect(CARD_SHARED_READ_MAX_AGE_MS).toBe(2 * CARD_SERVER_WAIT_MS)
	})

	it('B1: the double-rendered page whose fallback read outlived its response; no later request hangs', async () => {
		// The fallback copy's read answers in 300 ms; the real copy's own read in 100 ms, so the response ends first.
		answers = [300]
		const log: string[] = []
		const outcomes: Outcome[] = []
		for (const at of [0, 5_000, 12_000, 45_000, 70_000, 75_000, 1_200_000]) {
			offset = at
			const r = await botRequest({ doubleRender: true })
			outcomes.push(r)
			log.push(`+${at / 1000} s: ${r.hung ? 'HUNG' : `painted=${r.painted} skipped=${r.skipped}`} in ${r.ms} ms`)
		}
		expect(log.join('\n')).not.toContain('HUNG')
		for (const r of outcomes) {
			expect(r.painted).toBe(4)
			expect(r.skipped).toBe(0)
			expect(r.ms).toBeLessThan(CARD_SERVER_WAIT_MS + 500)
		}
	}, 60_000)

	it("a render that joins another request's young read, which never settles, stops waiting at the age limit and paints from a read of its own", async () => {
		// Request A starts the placement's read (and the second card its own, 2.1.4) and its response ends 50 ms later:
		// neither read ever settles.
		answers = ['never', 'never']
		const a = await botRequest({ endAfterMs: 50 })
		expect(a.painted).toBe(0)
		const before = fetches
		// Request B, 1 s into that read's life (the age limit is 3 s), joins it; its own timer drops it at 3 s.
		offset = 1_000
		const b = await botRequest()
		expect(b.hung).toBe(false)
		expect(b.painted).toBe(4)
		expect(b.skipped).toBe(0)
		// It waited out the rest of the age limit (2 s of the fake clock, real time here) and its own read (100 ms).
		expect(b.ms).toBeGreaterThanOrEqual(CARD_SHARED_READ_MAX_AGE_MS - 1_000 - 50)
		expect(b.ms).toBeLessThan(CARD_SHARED_READ_MAX_AGE_MS + CARD_SERVER_WAIT_MS)
		expect(fetches).toBeGreaterThan(before)
	}, 20_000)

	it('a render that finds a shared read at or past the age limit drops it and reads for itself at once', async () => {
		answers = ['never', 'never']
		await botRequest({ endAfterMs: 50 })
		const before = fetches
		offset = CARD_SHARED_READ_MAX_AGE_MS
		const b = await botRequest()
		expect(b.hung).toBe(false)
		expect(b.painted).toBe(4)
		expect(b.ms).toBeLessThan(CARD_SERVER_WAIT_MS)
		expect(fetches).toBeGreaterThan(before)
	}, 20_000)

	it('CertREV not answering either: the render falls back (no card) within the age limit plus one server wait', async () => {
		answers = ['never', 'never', 'never', 'never']
		await botRequest({ endAfterMs: 50 })
		offset = 1_000
		const b = await botRequest()
		expect(b.hung).toBe(false)
		expect(b.painted).toBe(0)
		expect(b.ms).toBeLessThan(CARD_SHARED_READ_MAX_AGE_MS - 1_000 + CARD_SERVER_WAIT_MS + 500)
	}, 20_000)
})

/**
 * 2.1.6: the same bot requests on a placement CertREV serves the AI-readable card document (a sidebar design, printed
 * by both of the page's blocks, as a headless storefront places its desktop and its stacked card). Every response that
 * returns must print both cards and pass the AI-readability gate: "Reviewed by" the reviewer and the credential, the
 * memo, the certificate ID, in order, with scripts, styles and templates removed.
 */
describe(`the AI-readable card document under bot requests (React ${React.version})`, () => {
	const cardsIn = (html: string) => html.split('data-certrev-face="card"').length - 1
	const gate = (html: string) => readableFacts(html, MASKED_FACTS)

	beforeEach(() => {
		const fixture = aiReadableFixture('ai-readable', 'sidebar')
		served = () => contractBody(issuer, fixture)
	})

	it('B1 on the double-rendered page: no request hangs, and every response prints both cards and passes the gate', async () => {
		answers = [300]
		const log: string[] = []
		for (const at of [0, 5_000, 12_000, 45_000, 70_000, 75_000, 1_200_000]) {
			offset = at
			const r = await botRequest({ doubleRender: true })
			const facts = gate(lastHtml)
			log.push(
				`+${at / 1000} s: ${r.hung ? 'HUNG' : `cards=${cardsIn(lastHtml)} skipped=${r.skipped} gate=${facts.ok}`} in ${r.ms} ms`,
			)
			expect(r.hung, log.join('\n')).toBe(false)
			expect(r.skipped).toBe(0)
			expect(cardsIn(lastHtml)).toBeGreaterThanOrEqual(2)
			expect(facts.ok, facts.text).toBe(true)
			expect(r.ms).toBeLessThan(CARD_SERVER_WAIT_MS + 500)
		}
	}, 60_000)

	it('50 cold bot requests in a row: 50 print both cards and pass the gate', async () => {
		let passed = 0
		for (let i = 0; i < 50; i++) {
			// Two hours apart: past the last-good window, so each request reads cold.
			offset = i * 7_200_000
			const r = await botRequest()
			expect(r.hung).toBe(false)
			expect(r.skipped).toBe(0)
			expect(cardsIn(lastHtml)).toBeGreaterThanOrEqual(2)
			if (gate(lastHtml).ok) passed++
		}
		expect(passed).toBe(50)
	}, 120_000)
})
