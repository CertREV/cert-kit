/**
 * 2.1.6: the AI-readability gate, and the AI-readable card documents it runs on.
 *
 * WHAT A READER THAT RUNS NO JAVASCRIPT READS. AI fetchers and text extractors parse the page with a standards HTML
 * parser and keep its text. A declarative shadow root's `<template>` is a separate fragment to such a parser, and most
 * extractors drop it (and every script and style). A card whose words sit only inside its template therefore reads as
 * nothing: no reviewer, no memo. CertREV's AI-readable card document keeps the shadow root for styles and boxes only and
 * prints every word and link as light-DOM children of the `<certrev-card>` host (`<p>`, `<h3>`, `<blockquote>`, `<a>`
 * leaves, in reading order), placed back by named slots. This package prints the document verbatim, so a Builder page
 * gets that text as soon as CertREV serves the document.
 *
 * {@link strippedText} reads a page as such a reader does: scripts and styles removed and, by default, templates removed
 * too (`keepTemplates` reads a template's content in place, as a naive extractor that treats it as an ordinary element
 * does), a space at every element boundary, whitespace collapsed. {@link readableFacts} judges that text: "Reviewed by"
 * followed by the reviewer's name and the first credential label, then the memo, then the certificate ID, in that order;
 * never "Written by" followed by the reviewer's name; a verify link outside every template. It is the same judgement
 * CertREV's server, its daily crawler probe and the other CMS clients run.
 *
 * The documents in `__fixtures__/contract-v1-ai-readable/` were painted by CertREV's server core from the masked fixture
 * certificate (no customer data) under a headless storefront's design (black accent, reviewer photo hidden) on each
 * layout, and with no saved design: `template-only-*` with the AI-readable shape off (what CertREV serves today) and
 * `ai-readable-*` with it on. They load through the same `ContractFixture` shape as `contract-v1-shapes.ts`.
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { JSDOM } from 'jsdom'
import type { ContractFixture } from './contract-v1-shapes.js'
import { ENTRY_ID } from './delivery-harness.js'

export const AI_READABLE_LAYOUTS = ['banner', 'sidebar', 'floating', 'no-def'] as const
export type AiReadableLayout = (typeof AI_READABLE_LAYOUTS)[number]
export type AiReadableShape = 'ai-readable' | 'template-only'

/** One document fixture, parsed afresh. */
export function aiReadableFixture(shape: AiReadableShape, layout: AiReadableLayout): ContractFixture {
	const raw = readFileSync(
		join(process.cwd(), 'src/builder/__tests__/__fixtures__/contract-v1-ai-readable', `${shape}-${layout}.json`),
		'utf8',
	)
	const fixture = JSON.parse(raw) as ContractFixture
	if (fixture.card.subject.externalId !== ENTRY_ID) throw new Error(`fixture ${shape}-${layout} is for another entry`)
	return fixture
}

/** The facts the masked certificate signs, as the card prints them. */
export const MASKED_FACTS = {
	reviewerName: 'Dr. Avery Quinlan',
	credential: 'RDN, LD',
	memo: 'Claims checked against the cited sources.',
	certId: 'CR-2026-0001',
	verifyUrl: 'https://certrev.com/verify/masked-brand-a',
	authorName: 'Morgan Placeholder',
} as const

export interface ReadableExpected {
	readonly reviewerName: string
	/** The first credential label the card prints after the name, or '' when none. */
	readonly credential: string
	readonly memo: string | null
	readonly certId: string | null
	readonly verifyUrl: string | null
	readonly authorName?: string | null
	/** The floating pill prints no "Reviewed by" line: judge the name and credential alone. */
	readonly noRole?: boolean
}

export interface ReadableFacts {
	readonly ok: boolean
	readonly reviewerLine: boolean
	readonly memo: boolean | null
	readonly certId: boolean | null
	readonly order: boolean
	readonly writtenByReviewer: boolean
	readonly verifyLink: boolean | null
	readonly text: string
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const phrase = (s: string) => s.trim().split(/\s+/).map(escapeRe).join('\\s+')

function textOf(node: Node, keepTemplates: boolean): string {
	const parts: string[] = []
	const walk = (n: Node) => {
		if (n.nodeType === 3) parts.push(n.nodeValue ?? '')
		else if (n.nodeType === 1 || n.nodeType === 11 || n.nodeType === 9) {
			parts.push(' ')
			const el = n as Element
			if (keepTemplates && el.nodeType === 1 && el.tagName === 'TEMPLATE') {
				walk((el as HTMLTemplateElement).content)
			}
			for (const c of Array.from(n.childNodes)) walk(c)
			parts.push(' ')
		}
	}
	walk(node)
	return parts.join('').replace(/\s+/g, ' ').trim()
}

/** The page's text as a reader that drops scripts, styles and (unless `keepTemplates`) templates reads it. */
export function strippedText(html: string, opts: { readonly keepTemplates?: boolean } = {}): string {
	const doc = new JSDOM(html).window.document
	const drop = opts.keepTemplates ? 'script,style' : 'script,style,template'
	for (const el of Array.from(doc.querySelectorAll(drop))) el.remove()
	if (opts.keepTemplates) {
		for (const t of Array.from(doc.querySelectorAll('template'))) {
			for (const el of Array.from((t as HTMLTemplateElement).content.querySelectorAll('script,style'))) el.remove()
		}
	}
	return textOf(doc.body ?? doc.documentElement, opts.keepTemplates === true)
}

/** Every `href` outside every template. */
export function strippedHrefs(html: string): string[] {
	const doc = new JSDOM(html).window.document
	for (const el of Array.from(doc.querySelectorAll('template'))) el.remove()
	return Array.from(doc.querySelectorAll('a[href]')).map((a) => a.getAttribute('href') ?? '')
}

const withoutQuery = (url: string) => url.replace(/[?#].*$/, '')

/** The facts of `expected` that `html` gives a reader (see the module header). */
export function readableFacts(
	html: string,
	expected: ReadableExpected,
	opts: { readonly keepTemplates?: boolean } = {},
): ReadableFacts {
	const text = strippedText(html, opts)
	const name = expected.reviewerName.trim()
	const credential = expected.credential.trim()
	const reviewerRe = new RegExp(
		`${expected.noRole ? '' : 'Reviewed by\\s+'}${phrase(name)}${credential === '' ? '' : `[\\s,·]*${phrase(credential)}`}`,
	)
	const reviewer = reviewerRe.exec(text)
	const after = reviewer ? reviewer.index + reviewer[0].length : -1
	const memoText = expected.memo ? expected.memo.replace(/\s+/g, ' ').trim() : null
	const memoAt = memoText ? text.indexOf(memoText, Math.max(0, after)) : -1
	const certAt = expected.certId ? text.indexOf(expected.certId, Math.max(0, memoAt === -1 ? after : memoAt)) : -1
	const memo = memoText ? text.includes(memoText) : null
	const certId = expected.certId ? text.includes(expected.certId) : null
	const order = reviewer !== null && (memoText ? memoAt !== -1 : true) && (expected.certId ? certAt !== -1 : true)
	const authorIsReviewer = (expected.authorName ?? '').trim() === name
	const writtenByReviewer = !authorIsReviewer && new RegExp(`Written by\\s+${phrase(name)}`).test(text)
	const verifyLink = expected.verifyUrl
		? strippedHrefs(html).some((href) => withoutQuery(href) === withoutQuery(expected.verifyUrl as string))
		: null
	return {
		ok: reviewer !== null && memo !== false && certId !== false && order && !writtenByReviewer && verifyLink !== false,
		reviewerLine: reviewer !== null,
		memo,
		certId,
		order,
		writtenByReviewer,
		verifyLink,
		text,
	}
}
