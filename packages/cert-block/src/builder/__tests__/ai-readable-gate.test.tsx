/**
 * 2.1.6, server renders (React 18 here; React 19.3.1 via `vitest.react19.config.ts`): the AI-readability gate on what a
 * Builder block prints for CertREV's AI-readable card document (`ai-readable-shapes.ts`).
 *
 *  - The block prints the document verbatim, so its light-DOM words reach the page as the document signs them.
 *  - With scripts, styles AND templates removed, the page reads "Reviewed by" the reviewer and the credential, then the
 *    memo, then the certificate ID, in that order, with a verify link and never "Written by" the reviewer. With only
 *    scripts and styles removed it reads the same (the shadow root holds no words).
 *  - The same card from today's template-only document reads nothing of the reviewer once templates are removed: the
 *    "before" a text extractor meets.
 *  - A split banner on a cold render (a header block and a memo block of one placement, both reading at once: 2.1.4's
 *    own read) prints both blocks, and the page passes the gate.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cardPartsFor } from '../card-contract.js'
import { CertReviewCard, type CertReviewCardProps } from '../cert-review-card.js'
import { setCardDeliveryRuntimeForTests } from '../delivery-runtime.js'
import {
	AI_READABLE_LAYOUTS,
	type AiReadableLayout,
	aiReadableFixture,
	MASKED_FACTS,
	type ReadableExpected,
	readableFacts,
	strippedText,
} from './ai-readable-shapes.js'
import { contractBody, expectedCardHtml } from './contract-v1-shapes.js'
import {
	ENTRY_ID,
	json,
	MARKER,
	makeIssuer,
	renderToHtml,
	type ScriptedDelivery,
	scriptedDelivery,
	seedOf,
	T0,
} from './delivery-harness.js'
import { OPTIONS_ONLY_SHAPES } from './options-only-shapes.js'

const issuer = makeIssuer()
let delivery: ScriptedDelivery
let restore: () => void
let warn: ReturnType<typeof vi.spyOn>

beforeEach(() => {
	delivery = scriptedDelivery(() => json({ error: 'unset' }, 500))
	restore = setCardDeliveryRuntimeForTests({
		resolveKid: issuer.resolveKid,
		fetchImpl: () => delivery.fetch,
		now: () => T0,
		timeoutMs: 500,
	})
	warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
	restore()
	warn.mockRestore()
})

const block = (extra: Partial<CertReviewCardProps> = {}) => (
	<CertReviewCard
		{...(OPTIONS_ONLY_SHAPES.todaysExport as CertReviewCardProps)}
		delivery={MARKER}
		builderContext={{ content: { id: ENTRY_ID } }}
		{...extra}
	/>
)

/** The article page around the printed block(s), as a crawler fetches it. */
const page = (body: string) =>
	`<!doctype html><html><head><title>Article</title></head><body><main><h1>Article</h1><p>Body copy.</p>${body}</main></body></html>`

/** What each layout's page must read. The pill prints no role line (the name and credential stand alone). */
function expectedFor(layout: AiReadableLayout): ReadableExpected {
	return layout === 'floating' ? { ...MASKED_FACTS, memo: null, noRole: true } : MASKED_FACTS
}

describe('2.1.6: the AI-readable card document on a Builder page', () => {
	describe.each(AI_READABLE_LAYOUTS)('%s', (layout) => {
		it('the block prints the document verbatim', async () => {
			const fixture = aiReadableFixture('ai-readable', layout)
			delivery.respond(() => json(contractBody(issuer, fixture)))
			const html = await renderToHtml(block())
			expect(html).not.toContain('data-certrev-skipped')
			const names = cardPartsFor(fixture.card, null)
			expect(names.length).toBeGreaterThan(0)
			// The wrapper's own HTML is React's; inside it, the document's bytes.
			expect(html).toContain(expectedCardHtml(fixture.card, names))
			// Every light-DOM leaf the document signs is on the page.
			const leaves =
				names
					.map((n) => fixture.card.parts[n] ?? '')
					.join('')
					.match(/<(p|h3|blockquote|a) slot="[^"]*"[^>]*>[\s\S]*?<\/\1>/g) ?? []
			expect(leaves.length).toBeGreaterThan(3)
			for (const leaf of leaves) expect(html).toContain(leaf)
		})

		it('scripts, styles and templates removed: the reviewer line, credential, memo and certificate ID, in order', async () => {
			const fixture = aiReadableFixture('ai-readable', layout)
			delivery.respond(() => json(contractBody(issuer, fixture)))
			const html = page(await renderToHtml(block()))
			const facts = readableFacts(html, expectedFor(layout))
			expect(facts, facts.text).toMatchObject({ ok: true, writtenByReviewer: false })
			// A naive reader that also reads template text still passes: the shadow roots hold no words but the seal's
			// drawn lettering (an `<svg>` picture), so nothing is read twice or out of order.
			const naive = readableFacts(html, expectedFor(layout), { keepTemplates: true })
			expect(naive.ok, naive.text).toBe(true)
		})

		it('before: today’s template-only document reads no reviewer once templates are removed', async () => {
			const fixture = aiReadableFixture('template-only', layout)
			delivery.respond(() => json(contractBody(issuer, fixture)))
			const html = page(await renderToHtml(block()))
			expect(html).toContain('<certrev-card')
			const text = strippedText(html)
			expect(text).not.toContain(MASKED_FACTS.reviewerName)
			expect(text).not.toContain(MASKED_FACTS.memo)
			expect(readableFacts(html, expectedFor(layout)).ok).toBe(false)
			// The words are only inside the templates.
			expect(strippedText(html, { keepTemplates: true })).toContain(MASKED_FACTS.reviewerName)
		})
	})

	it('banner: the reviewer reads as the reviewer, the author as the author', async () => {
		const fixture = aiReadableFixture('ai-readable', 'banner')
		delivery.respond(() => json(contractBody(issuer, fixture)))
		const text = strippedText(page(await renderToHtml(block())))
		expect(text).toMatch(/Written by Morgan Placeholder Staff Writer Reviewed by Dr\. Avery Quinlan RDN, LD/)
		expect(text).not.toMatch(/Written by Dr\. Avery Quinlan/)
		expect(text.indexOf('Reviewed by Dr. Avery Quinlan')).toBeLessThan(text.indexOf(MASKED_FACTS.memo))
		expect(text.indexOf(MASKED_FACTS.memo)).toBeLessThan(text.lastIndexOf('CR-2026-0001'))
	})

	it('a split banner on a cold render: both blocks print, one head and one dialog set, and the page passes', async () => {
		const fixture = aiReadableFixture('ai-readable', 'banner')
		delivery.respond(() => json(contractBody(issuer, fixture)))
		const html = await renderToHtml(
			<>
				{block({ part: 'header' })}
				<p>Article body.</p>
				{block({ part: 'memo' })}
			</>,
		)
		expect(html).not.toContain('data-certrev-skipped')
		expect(html).toContain(fixture.card.parts.top as string)
		expect(html).toContain(fixture.card.parts.bottom as string)
		expect(html.split(fixture.card.assets.head).length - 1).toBe(1)
		const facts = readableFacts(page(html), MASKED_FACTS)
		expect(facts.ok, facts.text).toBe(true)
	})

	it('the seed the browser hydrates from carries the same document', async () => {
		const fixture = aiReadableFixture('ai-readable', 'sidebar')
		delivery.respond(() => json(contractBody(issuer, fixture)))
		const html = await renderToHtml(block())
		const seed = seedOf(html)
		expect(seed?.card).toEqual(fixture.card)
	})
})
