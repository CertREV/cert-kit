/**
 * 4.0.0 reader wording: no face calls
 * a review, a reviewer or CertREV "independent" or describes a review as "for accuracy", and a pro bono reviewer reads
 * "Expert reviewer" where a compensated one reads "Compensated expert".
 */
import { describe, expect, it } from 'vitest'
import { envelopeCardInput } from './builder/envelope-face.js'
import { renderCertBlock } from './components/render-cert-block.js'
import {
	CERT_SCOPE_LINE,
	CERT_SCOPE_LINE_TEXT_ONLY,
	CERT_STRINGS_VERSION,
	COMPENSATED_EXPERT_CUE,
	PRO_BONO_REVIEWER_LABEL,
} from './components/render-def.js'
import { renderCertDialogInner, renderExpertDialogInner } from './modal/cert-modal-view.js'
import { FTC_DISCLOSURE_LINE, FTC_DISCLOSURE_LINE_TEXT_ONLY } from './modal/ftc-disclosure.js'

const BANNED = /\bindependent(ly)?\b|\bfor (editorial )?accuracy\b/i

const content = (compensationCue: string | null) =>
	({
		certId: 'cert_wording',
		verifyUrl: 'https://certrev.com/verify/wording',
		certifiedAt: '2026-06-20T12:00:00.000Z',
		memo: 'A memo.',
		author: { name: 'Brand Team' },
		expert: {
			displayName: 'Dr. Avery Quinlan',
			profileUrl: 'https://certrev.com/experts/wording',
			compensationCue,
		},
	}) as never

describe('4.0.0 reader wording', () => {
	it('the scope lines are editorial, never independent', () => {
		expect(CERT_SCOPE_LINE).toBe(
			'Editorial review of this article’s text and sources. Not a product endorsement, nor medical advice.',
		)
		expect(CERT_SCOPE_LINE_TEXT_ONLY).toBe(
			'Editorial review of this article’s text. Not a product endorsement, nor medical advice.',
		)
		expect(FTC_DISCLOSURE_LINE).toBe(CERT_SCOPE_LINE)
		expect(FTC_DISCLOSURE_LINE_TEXT_ONLY).toBe(CERT_SCOPE_LINE_TEXT_ONLY)
		expect(CERT_STRINGS_VERSION).toBe('2026-12')
		expect(PRO_BONO_REVIEWER_LABEL).toBe('Expert reviewer')
	})

	for (const [cell, cue, label] of [
		['paid', COMPENSATED_EXPERT_CUE, COMPENSATED_EXPERT_CUE],
		['pro bono', null, PRO_BONO_REVIEWER_LABEL],
	] as const) {
		it(`the Builder envelope face (${cell}) labels the reviewer "${label}"`, () => {
			const input = envelopeCardInput(content(cue), null)
			expect(input).not.toBeNull()
			const html = renderCertBlock(input as NonNullable<typeof input>)
			expect(html).toContain(label)
			expect(html).toContain(CERT_SCOPE_LINE)
			expect(html).not.toMatch(BANNED)
			if (cue === null) expect(html).not.toMatch(/compensat|paid/i)
		})

		it(`both modal dialogs (${cell}) lead the disclosure with "${label}"`, () => {
			for (const inner of [renderCertDialogInner(content(cue)), renderExpertDialogInner(content(cue))]) {
				expect(inner).toContain(`<span class="crm-disclosure__cue">${label}</span>`)
				expect(inner).not.toMatch(BANNED)
				if (cue === null) expect(inner).not.toMatch(/compensat|paid/i)
			}
		})
	}

	it('the verified-reviewer dialog says "Expert reviewed"', () => {
		expect(renderExpertDialogInner(content(COMPENSATED_EXPERT_CUE))).toContain('Expert reviewed · Certified ')
	})
})
