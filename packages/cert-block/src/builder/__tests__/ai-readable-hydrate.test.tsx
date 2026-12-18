// @vitest-environment jsdom
/**
 * 2.1.6, in the browser (React 18 here; React 19.3.1 via `vitest.react19.config.ts`): the AI-readable card document the
 * server printed hydrates as it stands. No browser read, no recoverable error, the same wrapper node; each host's
 * light-DOM words stay its direct children, and each fills a slot its root has. A client mount (an in-app navigation)
 * prints the same document and gives every host its root, the words still its children. jsdom has no declarative shadow
 * DOM, so it stands for a browser without it: the card attaches each root from its template.
 */

import { act, type ReactElement } from 'react'
import { createRoot, hydrateRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CertReviewCard, type CertReviewCardProps } from '../cert-review-card.js'
import { setCardDeliveryRuntimeForTests } from '../delivery-runtime.js'
import { type AiReadableLayout, aiReadableFixture, MASKED_FACTS } from './ai-readable-shapes.js'
import { contractBody } from './contract-v1-shapes.js'
import { ENTRY_ID, json, MARKER, makeIssuer, renderToHtml, scriptedDelivery, T0 } from './delivery-harness.js'
import { OPTIONS_ONLY_SHAPES } from './options-only-shapes.js'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const issuer = makeIssuer()
let restore: () => void = () => {}

afterEach(() => {
	restore()
	document.body.innerHTML = ''
	for (const s of Array.from(document.head.querySelectorAll('script'))) s.remove()
	delete (document as unknown as Record<symbol, unknown>)[Symbol.for('certrev.card-runtime')]
})

const block = (extra: Partial<CertReviewCardProps> = {}) => (
	<CertReviewCard
		{...(OPTIONS_ONLY_SHAPES.todaysExport as CertReviewCardProps)}
		delivery={MARKER}
		builderContext={{ content: { id: ENTRY_ID } }}
		{...extra}
	/>
)

async function settle() {
	for (let i = 0; i < 20; i++) {
		await act(async () => {
			await new Promise((r) => setTimeout(r, 5))
		})
	}
}

async function serverHtml(body: unknown, element: ReactElement = block()): Promise<string> {
	const server = scriptedDelivery(() => json(body))
	restore = setCardDeliveryRuntimeForTests({
		resolveKid: issuer.resolveKid,
		fetchImpl: () => server.fetch,
		now: () => T0,
	})
	try {
		return await renderToHtml(element)
	} finally {
		restore()
	}
}

/** A page whose reads are answered with `body`, counted. */
function browser(body: unknown) {
	const calls: string[] = []
	restore = setCardDeliveryRuntimeForTests({
		resolveKid: issuer.resolveKid,
		fetchImpl: () =>
			(async (input: RequestInfo | URL) => {
				calls.push(String(input))
				return json(body)
			}) as typeof fetch,
		now: () => T0,
	})
	return calls
}

/** Every host in `root`: its light-DOM leaves are direct children, each fills a slot its root has, once. */
function expectSlotted(root: Element) {
	const hosts = Array.from(root.querySelectorAll('certrev-card'))
	expect(hosts.length).toBeGreaterThan(0)
	let leaves = 0
	for (const host of hosts) {
		const shadow = (host as HTMLElement).shadowRoot
		expect(shadow, 'every host has its root').not.toBeNull()
		const slots = new Set(Array.from(shadow?.querySelectorAll('slot[name]') ?? []).map((s) => s.getAttribute('name')))
		const seen = new Set<string>()
		for (const child of Array.from(host.children)) {
			const name = child.getAttribute('slot')
			expect(name, `${child.outerHTML.slice(0, 80)} is slotted`).not.toBeNull()
			expect(slots.has(name), `slot ${name} exists`).toBe(true)
			expect(seen.has(name as string), `slot ${name} filled once`).toBe(false)
			seen.add(name as string)
			leaves++
		}
		// The root holds no link: every link is a page child.
		expect(shadow?.querySelector('a[href]')).toBeNull()
	}
	expect(leaves).toBeGreaterThan(3)
	expect(root.textContent).toContain(MASKED_FACTS.reviewerName)
}

describe.each([
	'banner',
	'sidebar',
	'floating',
] as AiReadableLayout[])('2.1.6: the AI-readable %s card in the browser', (layout) => {
	it('hydrates the server’s card with no read and no recoverable error; the words stay page children', async () => {
		const fixture = aiReadableFixture('ai-readable', layout)
		const body = contractBody(issuer, fixture)
		const html = await serverHtml(body)
		const container = document.createElement('div')
		container.innerHTML = html
		document.body.appendChild(container)
		const wrapper = container.querySelector('[data-certrev-face="card"]')
		expect(wrapper).not.toBeNull()
		const calls = browser(body)
		const recoverable: unknown[] = []
		const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
		try {
			await act(async () => {
				hydrateRoot(container, block(), { onRecoverableError: (e) => recoverable.push(e) })
			})
			await settle()
			// No hydration mismatch is reported. (React 19's development build may log that `use()` suspended in an earlier
			// attempt and not in the one that finished: the card reads a settled answer synchronously on the retry. It does on
			// today's template-only documents too, and the production build logs nothing.)
			const logged = consoleError.mock.calls.map((c) => String(c[0]))
			expect(logged.filter((m) => /hydrat|did not match|mismatch/i.test(m))).toEqual([])
		} finally {
			consoleError.mockRestore()
		}
		expect(recoverable).toEqual([])
		expect(calls).toEqual([])
		expect(container.querySelector('[data-certrev-face="card"]')).toBe(wrapper)
		expectSlotted(container)
	})

	it('a client mount prints the same document and gives every host its root, the words still its children', async () => {
		const fixture = aiReadableFixture('ai-readable', layout)
		const calls = browser(contractBody(issuer, fixture))
		const container = document.createElement('div')
		document.body.appendChild(container)
		await act(async () => {
			createRoot(container).render(block())
		})
		await settle()
		expect(calls.length).toBe(1)
		expectSlotted(container)
	})
})
