// @vitest-environment jsdom
/**
 * 2.0.2, final review R1-2: a second card of one placement that a streamed server render reaches only after another
 * card started the placement's read (behind a Suspense boundary that resolves while the read runs) is skipped: it prints
 * a marker naming its instance and no record. Hydration keeps the first card's verified seed for the placement, hydrates
 * the skipped card as its marker (no mismatch, no recoverable error), and right after paints it from that seed, with no
 * browser read.
 *
 * 2.1.4: such a card reads for itself and paints on the server (R1-2 below). A server still prints the marker while a
 * wait on the placement ran out in the last 8 s (CertREV slow or down), and 2.0.2 to 2.1.3 servers print it, so its
 * hydration (R2-1 below) is still covered, with the marker made the 2.1.4 way.
 */

import { Writable } from 'node:stream'
import { act, type ReactElement, Suspense } from 'react'
import { hydrateRoot } from 'react-dom/client'
import { renderToPipeableStream } from 'react-dom/server'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { CertReviewCard, type CertReviewCardProps, SKIPPED_ATTRIBUTE } from '../cert-review-card.js'
import { cardDeliveryRuntime, setCardDeliveryRuntimeForTests } from '../delivery-runtime.js'
import { forgetPageSeedsForTests } from '../ssr-seed.js'
import {
	deliveryBody,
	ENTRY_ID,
	json,
	MARKER,
	makeIssuer,
	renderToHtml,
	scriptedDelivery,
	T0,
} from './delivery-harness.js'
import { OPTIONS_ONLY_SHAPES } from './options-only-shapes.js'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let restore: () => void = () => {}
let warn: ReturnType<typeof vi.spyOn>
beforeEach(() => {
	warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
	restore()
	warn.mockRestore()
	document.body.innerHTML = ''
})

const card = (extra: Partial<CertReviewCardProps> = {}) => (
	<CertReviewCard
		{...(OPTIONS_ONLY_SHAPES.todaysExport as CertReviewCardProps)}
		delivery={MARKER}
		builderContext={{ content: { id: ENTRY_ID } }}
		{...extra}
	/>
)

/** Suspends once for `ms` (on the server), then renders its children; already resolved in the browser. */
let delayed: { done: boolean; pending?: Promise<void> } = { done: false }
function Delayed({ ms, children }: { readonly ms: number; readonly children: React.ReactNode }) {
	if (!delayed.done) {
		delayed.pending ??= new Promise<void>((resolve) =>
			setTimeout(() => {
				delayed.done = true
				resolve()
			}, ms),
		)
		throw delayed.pending
	}
	return <>{children}</>
}

const page = () => (
	<div>
		{card()}
		<p>The article.</p>
		<Suspense fallback={null}>
			<Delayed ms={50}>{card({ mode: 'sidebar' })}</Delayed>
		</Suspense>
	</div>
)

it('R1-2, 2.1.4: a delayed sibling reads for itself on the server and paints; both cards hydrate in place with no browser read', async () => {
	delayed = { done: false }
	const issuer = makeIssuer()
	// The read takes 200 ms; the sibling's boundary resolves at 50 ms, while it runs.
	const server = scriptedDelivery(
		() => new Promise<Response>((resolve) => setTimeout(() => resolve(json(deliveryBody(issuer.envelope()))), 200)),
	)
	restore = setCardDeliveryRuntimeForTests({
		resolveKid: issuer.resolveKid,
		fetchImpl: () => server.fetch,
		now: () => T0,
	})
	const html = await renderToHtml(page())
	restore()
	// The first card's read, and the sibling's own (2.0.2 to 2.1.3: the sibling printed the skipped marker and read nothing).
	expect(server.calls).toHaveLength(2)
	expect(html.split('<div data-certrev-cert-chrome').length - 1).toBe(2)
	expect(html).not.toContain(`${SKIPPED_ATTRIBUTE}=`)
	expect(warn).not.toHaveBeenCalled()

	// The browser: every read refused (as a strict storefront CSP refuses it), counted.
	const calls: string[] = []
	restore = setCardDeliveryRuntimeForTests({
		resolveKid: issuer.resolveKid,
		fetchImpl: () =>
			(async (url: RequestInfo | URL) => {
				calls.push(String(url))
				throw new TypeError('Failed to fetch')
			}) as typeof fetch,
		now: () => T0,
	})
	const container = document.createElement('div')
	container.innerHTML = html
	document.body.appendChild(container)
	const [firstCard, sibling] = Array.from(container.querySelectorAll('[data-certrev-cert-chrome]'))
	const recoverable: unknown[] = []
	const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
	try {
		await act(async () => {
			hydrateRoot(container, page(), { onRecoverableError: (e) => recoverable.push(e) })
		})
		for (let i = 0; i < 20; i++) {
			await act(async () => {
				await new Promise((r) => setTimeout(r, 5))
			})
		}
		expect(consoleError).not.toHaveBeenCalled()
	} finally {
		consoleError.mockRestore()
	}
	expect(recoverable).toEqual([])
	// Both cards hydrated in place (the same elements the server printed); nothing was read.
	expect(Array.from(container.querySelectorAll('[data-certrev-cert-chrome]'))).toEqual([firstCard, sibling])
	expect(container.querySelector(`[${SKIPPED_ATTRIBUTE}]`)).toBeNull()
	expect(calls).toEqual([])
})

/** A streaming server render: the shell as it is first flushed, then everything after it, once the stream ends. */
function streamed(element: ReactElement): Promise<{ shell: string; rest: string }> {
	return new Promise((resolve, reject) => {
		let html = ''
		let shell: string | undefined
		const sink = new Writable({
			write(chunk, _enc, done) {
				html += chunk.toString()
				done()
			},
		})
		sink.on('finish', () => resolve({ shell: shell ?? html, rest: html.slice((shell ?? html).length) }))
		const stream = renderToPipeableStream(element, {
			onShellReady() {
				stream.pipe(sink)
				shell = html
			},
			onShellError: reject,
		})
	})
}

it("R2-1: a skipped block that hydrates before the first block's seed streams in paints when the seed arrives, with no read", async () => {
	forgetPageSeedsForTests()
	let readyState: DocumentReadyState = 'loading'
	Object.defineProperty(document, 'readyState', { configurable: true, get: () => readyState })
	try {
		const issuer = makeIssuer()
		const server = scriptedDelivery(
			() => new Promise<Response>((resolve) => setTimeout(() => resolve(json(deliveryBody(issuer.envelope()))), 200)),
		)
		// The header block's card streams (its own boundary); the memo block, rendered while that read runs, is skipped
		// and goes out in the shell. 2.1.4 skips it only while a wait on the placement ran out in the last 8 s, so a first
		// render's wait (1,500 ms) runs out on a slow CertREV (a 503 after 1,600 ms, and its retry sent at 700 ms) first.
		const page2 = () => (
			<div>
				<Suspense fallback={null}>{card({ part: 'header' })}</Suspense>
				<p>The article.</p>
				{card({ part: 'memo' })}
			</div>
		)
		const slow = scriptedDelivery(
			() => new Promise<Response>((resolve) => setTimeout(() => resolve(json({ error: 'unavailable' }, 503)), 1_600)),
		)
		let fetchImpl = slow.fetch
		// A clock that moves (from T0), so the timed-out render's answer, handed to its own re-render, expires as in production.
		const started = Date.now()
		restore = setCardDeliveryRuntimeForTests({
			resolveKid: issuer.resolveKid,
			fetchImpl: () => fetchImpl,
			now: () => T0 + (Date.now() - started),
		})
		const timedOut = await renderToHtml(card())
		expect(timedOut).not.toContain('data-certrev-cert-chrome')
		// Its two requests end (at about 1,600 and 2,300 ms); the 8 s window from its timed-out wait lasts.
		await new Promise((r) => setTimeout(r, 1_200))
		expect(slow.calls).toHaveLength(2)
		// Under jsdom the card's cache keeps a 503 as a 5 s negative entry (2.0.1's browser cache); drop it, as its expiry
		// would, so the page's header block reads. The window is the render's, not the cache entry's, and it lasts.
		cardDeliveryRuntime().cache.clear()
		fetchImpl = server.fetch
		const { shell, rest } = await streamed(page2())
		restore()
		expect(shell).toContain(`${SKIPPED_ATTRIBUTE}=`)
		expect(shell).not.toContain('data-certrev-cert-chrome')
		expect(rest).toContain('data-certrev-cert-chrome')

		const calls: string[] = []
		restore = setCardDeliveryRuntimeForTests({
			resolveKid: issuer.resolveKid,
			fetchImpl: () =>
				(async (url: RequestInfo | URL) => {
					calls.push(String(url))
					throw new TypeError('Failed to fetch')
				}) as typeof fetch,
			now: () => T0,
		})
		const container = document.createElement('div')
		container.innerHTML = shell
		document.body.appendChild(container)
		const recoverable: unknown[] = []
		const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
		const settle = async () => {
			for (let i = 0; i < 20; i++) {
				await act(async () => {
					await new Promise((r) => setTimeout(r, 5))
				})
			}
		}
		try {
			await act(async () => {
				hydrateRoot(container, page2(), { onRecoverableError: (e) => recoverable.push(e) })
			})
			await settle()
			// Hydrated, the seed not here yet: the memo block shows nothing.
			expect(container.querySelector('[data-certrev-cert-chrome]')).toBeNull()
			// The rest of the stream arrives (the header's part, as the parser appends it; its inline script does not run here).
			const late = document.createElement('div')
			late.innerHTML = rest
			document.body.appendChild(late)
			await settle()
			readyState = 'interactive'
			await act(async () => {
				document.dispatchEvent(new Event('DOMContentLoaded'))
			})
			await settle()
			expect(consoleError).not.toHaveBeenCalled()
		} finally {
			consoleError.mockRestore()
		}
		expect(recoverable).toEqual([])
		// The memo block (in the shell) now paints the verified card from the streamed seed; nothing was read.
		expect(container.querySelector('[data-certrev-cert-chrome]')).not.toBeNull()
		expect(container.querySelector(`[${SKIPPED_ATTRIBUTE}]`)).toBeNull()
		expect(calls).toEqual([])
	} finally {
		Reflect.deleteProperty(document, 'readyState')
		forgetPageSeedsForTests()
	}
})
