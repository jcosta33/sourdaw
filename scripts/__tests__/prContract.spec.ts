import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { composeDeliveryReceipt, parseDeliveryReceipt } from '../deliveryReceipt.ts';
import {
    LANE_CHANGE_TYPES,
    PULL_REQUEST_BODY_BYTE_LIMIT,
    REQUIRED_BODY_HEADINGS,
    REVIEW_COMMENT_MAX_BYTES,
    TITLE_PATTERN,
    additionalNotesFromBody,
    assertConventionalSubject,
    assertTitleCarriesNoClosingReference,
    assertLaneChangeType,
    assertLaneSlug,
    assertPullRequestBody,
    canonicalIssueReferenceFromBody,
    canonicalPath,
    composePublishBody,
    composeReviewCommentBody,
    containsPath,
    conventionalType,
    fail,
    howToTestFromBody,
    isLaneBranch,
    issueRelationshipFromBody,
    laneBranchName,
    parseLaneBranch,
    parseSupersessionReceipt,
    supersessionCommentBody,
    supersessionReplacement,
    GUARD_FAILURES_DIR,
    guardFailureReceiptPath,
    isGuardFailureReason,
    parseGuardFailureReceipt,
    readGuardFailureReceipt,
    type GuardFailureReceipt,
    type ReviewCommentContent,
} from '../prContract.ts';
import { assertValidTestInstructions } from '../testInstructionValidation.ts';

const WHAT_HEADING = '### 🎯 What does this PR do?';
const HOW_HEADING = '### 🧪 How to test';
const SCREENSHOTS_HEADING = '### 🖼️ Screenshots';
const RELATED_HEADING = '### 📌 Related issues & additional notes';
const TITLE = 'feat(vcs): add identities';
const SUMMARY = 'Keep VCS identity records so each authored change names who wrote it.';
const TEST_INSTRUCTIONS = 'Run the lane publisher contract test and confirm it passes.';

/**
 * The refusal text, so a test can assert what a message must *not* say. `toThrow` only proves a
 * substring is present, and the defect here is a message naming the wrong section, not a missing one.
 */
function refusal(run: () => unknown): string {
    try {
        run();
    } catch (error) {
        return error instanceof Error ? error.message : String(error);
    }
    throw new Error('expected a refusal, but the body was accepted');
}

describe('pull-request contract', () => {
    it('accepts a conventional subject and rejects free text', () => {
        assertConventionalSubject('feat(vcs): add identities', 'title');
        expect(() => assertConventionalSubject('WIP identities', 'title')).toThrow(/not conventional/);
    });

    it.each([
        ['a line feed', '\n'],
        ['a carriage return', '\r'],
        ['a tab', '\t'],
        ['a NUL', '\u0000'],
        ['a next-line control', '\u0085'],
        ['a line separator', '\u2028'],
        ['a paragraph separator', '\u2029'],
    ])('refuses a title carrying %s in its description or scope', (_label, character) => {
        for (const title of [
            `feat: x${character}Closes #1`,
            `feat: x${character}`,
            `feat(sco${character}pe): x`,
            `feat(scope${character}): x`,
        ]) {
            expect(TITLE_PATTERN.test(title)).toBe(false);
            expect(() => assertConventionalSubject(title, 'title')).toThrow(/title is not conventional/);
            expect(conventionalType(title)).toBeUndefined();
        }
    });

    it.each([
        ['fix: closes #999', '"closes #999"'],
        ['fix: Fixes owner/repo#999', '"Fixes owner/repo#999"'],
        ['fix: resolves https://github.com/o/r/issues/999', '"resolves https://github.com/o/r/issues/999"'],
        ['fix: Closes: #10', '"Closes: #10"'],
        ['fix: CLOSES #10', '"CLOSES #10"'],
    ])('refuses the title %j, which would close an issue from the squash commit', (title, phrase) => {
        expect(TITLE_PATTERN.test(title)).toBe(true);
        for (const check of [
            () => assertTitleCarriesNoClosingReference(title, 'pull-request title'),
            () => assertConventionalSubject(title, 'pull-request title'),
        ]) {
            const message = refusal(check);
            expect(message).toContain('pull-request title carries an issue-closing reference');
            expect(message).toContain(phrase);
        }
    });

    it.each([
        'fix: close the dialog on escape',
        'fix: resolve tempo drift',
        'feat: fixes for audio #2 menu',
        'fix(closes): x',
    ])('accepts the title %j, which names no closing target', (title) => {
        expect(() => assertTitleCarriesNoClosingReference(title, 'pull-request title')).not.toThrow();
        expect(() => assertConventionalSubject(title, 'pull-request title')).not.toThrow();
    });

    it('finds every closing reference in a title however often it is checked', () => {
        for (let run = 0; run < 3; run += 1) {
            expect(() => assertTitleCarriesNoClosingReference('fix: closes #1', 'title')).toThrow(/closes #1/);
        }
    });

    it('still accepts ordinary titles with a scope, a breaking marker, unicode text and an emoji joiner', () => {
        for (const title of [
            'feat(vcs): add identities',
            'fix(fermenter,proof-chamber)!: correct the plate',
            'docs: explain the Ångström délai — überall',
            'chore: tidy \u{1F468}\u200D\u{1F4BB} notes',
        ]) {
            expect(TITLE_PATTERN.test(title)).toBe(true);
            expect(() => assertConventionalSubject(title, 'title')).not.toThrow();
        }
        expect(conventionalType('fix(fermenter,proof-chamber)!: correct the plate')).toBe('fix');
    });

    it('composes a body with Closes and every required heading, and no retired Screenshots one', () => {
        const body = composePublishBody(2164, TITLE, SUMMARY, TEST_INSTRUCTIONS);
        expect(body).toContain('Closes #2164');
        for (const heading of REQUIRED_BODY_HEADINGS) {
            expect(body).toContain(heading);
        }
        expect(REQUIRED_BODY_HEADINGS).not.toContain(SCREENSHOTS_HEADING);
        expect(body).not.toContain(SCREENSHOTS_HEADING);
        expect(body).toContain(`${HOW_HEADING}\n${TEST_INSTRUCTIONS}`);
        expect(body).toContain(`${WHAT_HEADING}\n${SUMMARY}`);
        expect(body).not.toContain(`${WHAT_HEADING}\n${TITLE}`);
        expect(() => assertPullRequestBody(body, 'body')).not.toThrow();
    });

    it('refuses a What section that repeats the title', () => {
        expect(() => composePublishBody(2164, TITLE, TITLE, TEST_INSTRUCTIONS)).toThrow(
            /What section repeats the title/
        );
        expect(() => composePublishBody(2164, TITLE, 'add identities', TEST_INSTRUCTIONS)).toThrow(
            /What section repeats the title/
        );
        expect(() => composePublishBody(2164, TITLE, '  ADD   IDENTITIES  ', TEST_INSTRUCTIONS)).toThrow(
            /What section repeats the title/
        );
        expect(() => composePublishBody(2164, TITLE, SUMMARY, TEST_INSTRUCTIONS)).not.toThrow();
    });

    it('references an umbrella issue without closing it', () => {
        const body = composePublishBody(2164, TITLE, SUMMARY, TEST_INSTRUCTIONS, 'relates');
        expect(body).toContain('Related #2164');
        expect(body).not.toContain('Closes #2164');
        expect(() => assertPullRequestBody(body, 'body')).not.toThrow();
    });

    it('recovers one existing issue relationship', () => {
        const prefix = '### 📌 Related issues & additional notes\n';
        expect(issueRelationshipFromBody(`${prefix}Closes #2164`, 2164)).toBe('closes');
        expect(issueRelationshipFromBody(`${prefix}CLOSES #2164`, 2164)).toBe('closes');
        expect(issueRelationshipFromBody(`${prefix}Closes: #2164`, 2164)).toBe('closes');
        expect(issueRelationshipFromBody(`${prefix}Closes jcosta33/sourdaw#2164`, 2164, 'jcosta33/sourdaw')).toBe(
            'closes'
        );
        expect(issueRelationshipFromBody(`${prefix}Closes JCOSTA33/SOURDAW#2164`, 2164, 'jcosta33/sourdaw')).toBe(
            'closes'
        );
        expect(issueRelationshipFromBody(`${prefix}Related #2164`, 2164)).toBe('relates');
        expect(issueRelationshipFromBody(`${prefix}None.`, undefined)).toBeUndefined();
        expect(() => issueRelationshipFromBody(`${prefix}Closes #21640`, 2164)).toThrow(/exactly one relationship/);
        expect(() => issueRelationshipFromBody(`${prefix}None.`, 2164)).toThrow(/exactly one relationship/);
        expect(issueRelationshipFromBody(`${prefix}Closes #2164\nRelated #99`, 2164)).toBe('closes');
        expect(() => issueRelationshipFromBody(`${prefix}None.\nCloses #2164`, 2164)).toThrow(
            /exactly one relationship/
        );
        expect(() => issueRelationshipFromBody(`${prefix}Closes #2164\n${prefix}Related #2164`, 2164)).toThrow(
            /exactly one Related issues section/
        );
        expect(() => issueRelationshipFromBody(`${prefix}Closes #90071992547409930`, Number.MAX_SAFE_INTEGER)).toThrow(
            /exactly one relationship/
        );
        expect(() => issueRelationshipFromBody(`Fixes #99\n${prefix}Related #2164`, 2164)).toThrow(
            /unexpected issue-closing references/
        );
        expect(() => issueRelationshipFromBody(`${prefix}Closes #2164`, undefined)).toThrow(/must start/);
        expect(() => issueRelationshipFromBody(`${prefix}Closes other/sourdaw#2164`, 2164, 'jcosta33/sourdaw')).toThrow(
            /exactly one relationship/
        );
    });

    it('reads the pre-rename Related tickets heading exactly once, for recomposition', () => {
        const legacy = '### 📌 Related tickets & additional notes\n';
        expect(issueRelationshipFromBody(`${legacy}Closes #2164`, 2164)).toBe('closes');
        expect(issueRelationshipFromBody(`${legacy}None.`, undefined)).toBeUndefined();
        expect(canonicalIssueReferenceFromBody(`${legacy}Closes #2164`, 'jcosta33/sourdaw')?.issue).toBe(2164);
        expect(() => issueRelationshipFromBody('Closes #2164', 2164)).toThrow(/exactly one Related issues section/);
        expect(() => issueRelationshipFromBody(`${legacy}Closes #2164\n${legacy}Related #2164`, 2164)).toThrow(
            /exactly one Related issues section/
        );
        expect(() =>
            issueRelationshipFromBody(`${legacy}Closes #2164\n### 📌 Related issues & additional notes\nNone.`, 2164)
        ).toThrow(/exactly one Related issues section/);
        // Reading tolerates the legacy spelling; the merge gate never does.
        expect(() =>
            assertPullRequestBody(
                '### 🎯 What does this PR do?\nsummary\n### 🧪 How to test\nsteps\n### 🖼️ Screenshots\nNone.\n' +
                    `${legacy}None.`,
                'body'
            )
        ).toThrow(/is missing: .*Related issues/);
    });

    it('preserves structured additional notes while stripping only matching relationship lines', () => {
        const legacy = '### 📌 Related tickets & additional notes';
        const bodyWithCrlf = [
            WHAT_HEADING,
            SUMMARY,
            '',
            HOW_HEADING,
            TEST_INSTRUCTIONS,
            '',
            RELATED_HEADING,
            'First paragraph before the link.',
            '',
            'Closes #2164',
            '',
            'Related #99',
            '',
            'Second paragraph:',
            '  - Outer bullet',
            '    - Nested bullet',
            '',
            '<!-- anchor:evidence-1 -->',
        ].join('\r\n');
        expect(additionalNotesFromBody(bodyWithCrlf, 2164, 'jcosta33/sourdaw')).toBe(
            [
                'First paragraph before the link.',
                '',
                'Second paragraph:',
                '  - Outer bullet',
                '    - Nested bullet',
                '',
                '<!-- anchor:evidence-1 -->',
            ].join('\n')
        );

        const issueless = `${WHAT_HEADING}\n${SUMMARY}\n\n${HOW_HEADING}\n${TEST_INSTRUCTIONS}\n\n${RELATED_HEADING}\nNone.\n\nKeep this note.\n`;
        expect(additionalNotesFromBody(issueless, undefined, 'jcosta33/sourdaw')).toBe('Keep this note.');

        const issuelessNestedNone = `${WHAT_HEADING}\n${SUMMARY}\n\n${HOW_HEADING}\n${TEST_INSTRUCTIONS}\n\n${RELATED_HEADING}\nNone.\n\nCompatibility limits:\nNone.\n`;
        expect(additionalNotesFromBody(issuelessNestedNone, undefined, 'jcosta33/sourdaw')).toBe(
            'Compatibility limits:\nNone.'
        );

        const missingWhatPreamble = `Stray preamble\n${HOW_HEADING}\n${TEST_INSTRUCTIONS}\n\n${RELATED_HEADING}\nCloses #2164\n`;
        expect(() => additionalNotesFromBody(missingWhatPreamble, 2164)).toThrow(
            /unsupported preamble before ### 🧪 How to test/
        );

        const legacyNoScreenshots = `${WHAT_HEADING}\n${SUMMARY}\n\n${HOW_HEADING}\n\n${legacy}\nCloses #2164\n\nLegacy evidence.\n`;
        expect(() => howToTestFromBody(legacyNoScreenshots)).toThrow(/section is empty/);
        expect(additionalNotesFromBody(legacyNoScreenshots, 2164, 'jcosta33/sourdaw')).toBe('Legacy evidence.');

        const foreignClosing = `${WHAT_HEADING}\n${SUMMARY}\n\n${HOW_HEADING}\n${TEST_INSTRUCTIONS}\n\n${RELATED_HEADING}\nCloses #2164\nCloses #99\n`;
        const retained = additionalNotesFromBody(foreignClosing, 2164, 'jcosta33/sourdaw');
        expect(retained).toBe('Closes #99');
        expect(() => composePublishBody(2164, TITLE, SUMMARY, TEST_INSTRUCTIONS, 'relates', retained)).toThrow(
            /unexpected issue-closing references/
        );

        expect(
            additionalNotesFromBody(
                `${WHAT_HEADING}\n${SUMMARY}\n\n${HOW_HEADING}\n${TEST_INSTRUCTIONS}\n\n${RELATED_HEADING}\nCloses #2164\nNone.\n`,
                2164,
                'jcosta33/sourdaw'
            )
        ).toBe('None.');

        expect(() =>
            additionalNotesFromBody(
                `Preamble text\n${WHAT_HEADING}\n${SUMMARY}\n\n${HOW_HEADING}\n${TEST_INSTRUCTIONS}\n\n${RELATED_HEADING}\nCloses #2164\n`,
                2164
            )
        ).toThrow(/unsupported preamble before ### 🎯 What does this PR do\?/);

        expect(() =>
            additionalNotesFromBody(
                `${WHAT_HEADING}\n${SUMMARY}\n\n${HOW_HEADING}\n${TEST_INSTRUCTIONS}\n\n${SCREENSHOTS_HEADING}\nAttached image details\n\n${RELATED_HEADING}\nCloses #2164\n`,
                2164
            )
        ).toThrow(/content under retired ### 🖼️ Screenshots/);

        expect(
            additionalNotesFromBody(
                `${WHAT_HEADING}\n${SUMMARY}\n\n${HOW_HEADING}\n${TEST_INSTRUCTIONS}\n\n${SCREENSHOTS_HEADING}\nnone.\n\n${RELATED_HEADING}\nCloses #2164\n`,
                2164
            )
        ).toBeUndefined();

        expect(() =>
            additionalNotesFromBody(
                `${WHAT_HEADING}\n${SUMMARY}\n\n${HOW_HEADING}\n${TEST_INSTRUCTIONS}\n\n${SCREENSHOTS_HEADING}\nNone.\n${SCREENSHOTS_HEADING}\nNone.\n\n${RELATED_HEADING}\nCloses #2164\n`,
                2164
            )
        ).toThrow(/duplicates: ### 🖼️ Screenshots/);

        expect(() =>
            additionalNotesFromBody(
                `${WHAT_HEADING}\n${SUMMARY}\n\n${HOW_HEADING}\n${TEST_INSTRUCTIONS}\n\n${RELATED_HEADING}\nCloses #2164\n\n${SCREENSHOTS_HEADING}\nNone.\n`,
                2164
            )
        ).toThrow(/unsupported content after Related issues section/);

        expect(
            additionalNotesFromBody(
                `${WHAT_HEADING}\n${SUMMARY}\n\n${HOW_HEADING}\n${TEST_INSTRUCTIONS}\n\n${SCREENSHOTS_HEADING}\n\n${RELATED_HEADING}\nCloses #2164\n`,
                2164
            )
        ).toBeUndefined();

        expect(() =>
            additionalNotesFromBody(
                `${WHAT_HEADING}\n${SUMMARY}\n\n${HOW_HEADING}\n${TEST_INSTRUCTIONS}\n\n${RELATED_HEADING}\nCloses #2164\n\nMention \`${WHAT_HEADING}\` inline.\nTrailing note.\n`,
                2164
            )
        ).toThrow(/unsupported content after Related issues section/);

        expect(() =>
            additionalNotesFromBody(
                `${WHAT_HEADING}\n${SUMMARY}\n\n${HOW_HEADING}\n${TEST_INSTRUCTIONS}\n\n${RELATED_HEADING}\nCloses #2164\n\n${HOW_HEADING}\nExtra.\n`,
                2164
            )
        ).toThrow(/unsupported content after Related issues section/);

        const fencedBody = [
            WHAT_HEADING,
            SUMMARY,
            '',
            HOW_HEADING,
            TEST_INSTRUCTIONS,
            '',
            RELATED_HEADING,
            'Closes #2164',
            '',
            '```text',
            'Related #7',
            'Closes #2164',
            '```',
        ].join('\n');
        const fencedNotes = additionalNotesFromBody(fencedBody, 2164, 'jcosta33/sourdaw');
        expect(fencedNotes).toBe('```text\nRelated #7\nCloses #2164\n```');
        expect(() => composePublishBody(2164, TITLE, SUMMARY, TEST_INSTRUCTIONS, 'closes', fencedNotes)).toThrow(
            /unexpected issue-closing references|canonical issue relationship/
        );

        const inlineSpanBody = [
            WHAT_HEADING,
            SUMMARY,
            '',
            HOW_HEADING,
            TEST_INSTRUCTIONS,
            '',
            RELATED_HEADING,
            'Closes #2164',
            '```note```',
            'Related #7',
        ].join('\n');
        expect(additionalNotesFromBody(inlineSpanBody, 2164, 'jcosta33/sourdaw')).toBe('```note```');

        const qualifiedForeignBody = `${WHAT_HEADING}\n${SUMMARY}\n\n${HOW_HEADING}\n${TEST_INSTRUCTIONS}\n\n${RELATED_HEADING}\nCloses #2164\nCloses other/repo#2164\n`;
        const qualifiedForeignNotes = additionalNotesFromBody(qualifiedForeignBody, 2164, 'jcosta33/sourdaw');
        expect(qualifiedForeignNotes).toBe('Closes other/repo#2164');
        expect(() =>
            composePublishBody(2164, TITLE, SUMMARY, TEST_INSTRUCTIONS, 'closes', qualifiedForeignNotes)
        ).toThrow(/unexpected issue-closing references/);

        const crlfComposed = composePublishBody(
            2164,
            TITLE,
            'Line A\r\nLine B',
            'Step 1\r\nStep 2',
            'closes',
            'Note 1\r\nNote 2'
        );
        expect(crlfComposed).not.toContain('\r');
        expect(crlfComposed).toContain('Line A\nLine B');
        expect(crlfComposed).toContain('Step 1\nStep 2');
        expect(crlfComposed).toContain('Note 1\nNote 2');
    });

    it('validates and enforces byte limits when composing additional notes', () => {
        const notes = 'Line one.\n\n  - Indented detail.\n<!-- anchor -->';
        const composed = composePublishBody(2164, TITLE, SUMMARY, TEST_INSTRUCTIONS, 'closes', `\n\n${notes}\n\n`);
        expect(composed).toContain(`Closes #2164\n\n${notes}\n`);
        expect(() => assertPullRequestBody(composed, 'body', TITLE)).not.toThrow();
        expect(canonicalIssueReferenceFromBody(composed, 'jcosta33/sourdaw')).toEqual({
            issue: 2164,
            relationship: 'closes',
        });

        const base = composePublishBody(2164, TITLE, SUMMARY, TEST_INSTRUCTIONS, 'closes');
        const exactPadding = 'x'.repeat(PULL_REQUEST_BODY_BYTE_LIMIT - Buffer.byteLength(base, 'utf8') - 2);
        const atLimit = composePublishBody(2164, TITLE, SUMMARY, TEST_INSTRUCTIONS, 'closes', exactPadding);
        expect(Buffer.byteLength(atLimit, 'utf8')).toBe(PULL_REQUEST_BODY_BYTE_LIMIT);
        expect(() => composePublishBody(2164, TITLE, SUMMARY, TEST_INSTRUCTIONS, 'closes', `${exactPadding}x`)).toThrow(
            /exceeds 4000 bytes \(4001 bytes\).*PR comment/
        );

        expect(() => composePublishBody(2164, TITLE, SUMMARY, TEST_INSTRUCTIONS, 'closes', 'None.')).toThrow(
            /exactly one canonical issue relationship/
        );
        expect(() => composePublishBody(2164, TITLE, SUMMARY, TEST_INSTRUCTIONS, 'closes', 'Related #99')).toThrow(
            /exactly one canonical issue relationship/
        );
    });

    it('tolerates extra Related lines for other issues once exactly one line names the lane issue', () => {
        const prefix = '### 📌 Related issues & additional notes\n';
        expect(issueRelationshipFromBody(`${prefix}Closes #2857\nRelated #2854\nRelated #2856`, 2857)).toBe('closes');
        expect(issueRelationshipFromBody(`${prefix}Related #2857\nRelated #2854`, 2857)).toBe('relates');
        expect(issueRelationshipFromBody(`${prefix}Related #2854\nCloses #2857`, 2857)).toBe('closes');
        expect(() => issueRelationshipFromBody(`${prefix}Related #2854\nRelated #2856`, 2857)).toThrow(
            /exactly one relationship to #2857/
        );
        expect(() => issueRelationshipFromBody(`${prefix}Closes #2857\nRelated #2857`, 2857)).toThrow(
            /exactly one relationship to #2857/
        );
        expect(() => issueRelationshipFromBody(`${prefix}Closes #2857\nNone.`, 2857)).toThrow(
            /exactly one relationship to #2857/
        );
        expect(() => issueRelationshipFromBody(`${prefix}Closes #2854\nRelated #2857`, 2857)).toThrow(
            /unexpected issue-closing references/
        );
    });

    it('derives delivery authority only from one canonical same-repository relationship', () => {
        const prefix = '### 📌 Related issues & additional notes\n';
        expect(canonicalIssueReferenceFromBody(`${prefix}Closes #2164`, 'jcosta33/sourdaw')).toEqual({
            issue: 2164,
            relationship: 'closes',
        });
        expect(canonicalIssueReferenceFromBody(`${prefix}Closes JCOSTA33/SOURDAW#2164`, 'jcosta33/sourdaw')).toEqual({
            issue: 2164,
            relationship: 'closes',
        });
        expect(canonicalIssueReferenceFromBody(`${prefix}Related #2164`, 'jcosta33/sourdaw')).toEqual({
            issue: 2164,
            relationship: 'relates',
        });
        expect(canonicalIssueReferenceFromBody(`${prefix}None.`, 'jcosta33/sourdaw')).toBeUndefined();
        expect(() =>
            canonicalIssueReferenceFromBody(`${prefix}Closes other/repository#2164`, 'jcosta33/sourdaw')
        ).toThrow(/must target jcosta33\/sourdaw/);
        expect(() => canonicalIssueReferenceFromBody(`${prefix}Closes #90071992547409930`, 'jcosta33/sourdaw')).toThrow(
            /safe positive integer/
        );
    });

    it.each(['Fixes #2164', 'closes #2164', 'Closes: #2164'])('rejects non-canonical delivery authority %s', (line) => {
        const prefix = '### 📌 Related issues & additional notes\n';
        expect(() => canonicalIssueReferenceFromBody(`${prefix}${line}`, 'jcosta33/sourdaw')).toThrow(/canonical/);
    });

    it('rejects closing authority outside the canonical Related issues section', () => {
        const prefix = '### 📌 Related issues & additional notes\n';
        expect(() => canonicalIssueReferenceFromBody(`Fixes #99\n${prefix}Closes #2164`, 'jcosta33/sourdaw')).toThrow(
            /unexpected issue-closing references/
        );
    });

    it('round-trips one exact immutable delivery receipt and rejects malformed variants', () => {
        const payload = {
            pullRequest: 2495,
            head: '3fc61d12acb110faba1a15e251268a1a7d09be9d',
            bodySha256: 'a'.repeat(64),
            closingIssue: 2406,
        };
        const receipt = composeDeliveryReceipt(payload);

        expect(receipt).toMatchInlineSnapshot(`
          "Delivery receipt for PR #2495.

          - Head: \`3fc61d12acb110faba1a15e251268a1a7d09be9d\`
          - Pull request body SHA-256: \`aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\`
          - Closing issue: #2406

          <!-- sourdaw-delivery-receipt:v2
          pull-request: 2495
          head: 3fc61d12acb110faba1a15e251268a1a7d09be9d
          body-sha256: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
          closing-issue: 2406
          -->"
        `);
        expect(parseDeliveryReceipt(receipt)).toEqual({ ...payload, schemaVersion: 2 });
        expect(parseDeliveryReceipt('ordinary PR comment')).toBeUndefined();
        expect(() =>
            parseDeliveryReceipt(receipt.replace('closing-issue: 2406', 'closing-issue: 90071992547409930'))
        ).toThrow(/safe positive integer/);
        expect(() => parseDeliveryReceipt(receipt.replace('body-sha256:', 'body-digest:'))).toThrow(
            /invalid delivery receipt/
        );
    });

    it.each([
        [
            'unsupported hidden v5 receipt',
            [
                'Delivery receipt for PR #2495.',
                '',
                '- Head: `3fc61d12acb110faba1a15e251268a1a7d09be9d`',
                `- Pull request body SHA-256: \`${'a'.repeat(64)}\``,
                '- Closing issue: #2406',
                '',
                '<!-- sourdaw-delivery-receipt:v5',
                'pull-request: 2495',
                'head: 3fc61d12acb110faba1a15e251268a1a7d09be9d',
                `body-sha256: ${'a'.repeat(64)}`,
                'closing-issue: 2406',
                '-->',
            ].join('\n'),
        ],
        [
            'misplaced legacy v1 marker after visible text',
            [
                'Delivery receipt for PR #2495.',
                '',
                '- Head: `3fc61d12acb110faba1a15e251268a1a7d09be9d`',
                `- Pull request body SHA-256: \`${'a'.repeat(64)}\``,
                '- Closing issue: #2406',
                '',
                '<!-- sourdaw-delivery-receipt:v1',
                'pull-request: 2495',
                'head: 3fc61d12acb110faba1a15e251268a1a7d09be9d',
                `body-sha256: ${'a'.repeat(64)}`,
                'closing-issue: 2406',
                '-->',
            ].join('\n'),
        ],
        ['reserved namespace in ordinary text', 'ordinary note about sourdaw-delivery-receipt:v9 receipts'],
    ])('fails closed on reserved delivery receipt markers: %s', (_label, malformedReceipt) => {
        expect(() => parseDeliveryReceipt(malformedReceipt)).toThrow(/unsupported delivery receipt/);
    });

    it.each(['unstable', 'skipped'] as const)(
        'round-trips an advisory delivery receipt that records a %s aggregate CI state',
        (observedCiState) => {
            const payload = {
                pullRequest: 2495,
                head: '3fc61d12acb110faba1a15e251268a1a7d09be9d',
                bodySha256: 'a'.repeat(64),
                closingIssue: 2406,
                ciAdmissionMode: 'advisory' as const,
                observedCiState,
            };
            const receipt = composeDeliveryReceipt(payload);

            expect(receipt).toContain('- CI admission: advisory');
            expect(receipt).toContain(`- Observed CI state: ${observedCiState}`);
            expect(receipt).toContain(`observed-ci-state: ${observedCiState}`);
            expect(parseDeliveryReceipt(receipt)).toEqual({ ...payload, schemaVersion: 2 });
        }
    );

    it('keeps parsing legacy v1 delivery receipts byte-for-byte', () => {
        const legacy = [
            '<!-- sourdaw-delivery-receipt:v1',
            'pull-request: 2495',
            'head: 3fc61d12acb110faba1a15e251268a1a7d09be9d',
            `body-sha256: ${'a'.repeat(64)}`,
            'closing-issue: 2406',
            '-->',
        ].join('\n');

        expect(parseDeliveryReceipt(legacy)).toEqual({
            schemaVersion: 1,
            pullRequest: 2495,
            head: '3fc61d12acb110faba1a15e251268a1a7d09be9d',
            bodySha256: 'a'.repeat(64),
            closingIssue: 2406,
        });
    });

    it('rejects a v2 receipt whose visible lines drift from the hidden envelope', () => {
        const payload = {
            pullRequest: 2495,
            head: '3fc61d12acb110faba1a15e251268a1a7d09be9d',
            bodySha256: 'a'.repeat(64),
            closingIssue: 2406,
        };
        const drifted = composeDeliveryReceipt(payload).replace('- Closing issue: #2406', '- Closing issue: #2407');

        expect(drifted).toContain('closing-issue: 2406');
        expect(() => parseDeliveryReceipt(drifted)).toThrow(/non-canonical delivery receipt/);
    });

    it('rejects a legacy v1 receipt whose numbers survive the pattern but not safe-integer validation', () => {
        const legacy = [
            '<!-- sourdaw-delivery-receipt:v1',
            'pull-request: 9007199254740993',
            'head: 3fc61d12acb110faba1a15e251268a1a7d09be9d',
            `body-sha256: ${'a'.repeat(64)}`,
            'closing-issue: 2406',
            '-->',
        ].join('\n');

        expect(() => parseDeliveryReceipt(legacy)).toThrow(/safe positive integer/);
    });

    it.each([
        [
            'advisory mode without observed state',
            [
                'Delivery receipt for PR #2495.',
                '',
                '- Head: `3fc61d12acb110faba1a15e251268a1a7d09be9d`',
                `- Pull request body SHA-256: \`${'a'.repeat(64)}\``,
                '- Closing issue: #2406',
                '- CI admission: advisory',
                '',
                '<!-- sourdaw-delivery-receipt:v2',
                'pull-request: 2495',
                'head: 3fc61d12acb110faba1a15e251268a1a7d09be9d',
                `body-sha256: ${'a'.repeat(64)}`,
                'closing-issue: 2406',
                'ci-admission-mode: advisory',
                '-->',
            ].join('\n'),
            /advisory mode requires an observed CI state/,
        ],
        [
            'required mode with observed state',
            [
                'Delivery receipt for PR #2495.',
                '',
                '- Head: `3fc61d12acb110faba1a15e251268a1a7d09be9d`',
                `- Pull request body SHA-256: \`${'a'.repeat(64)}\``,
                '- Closing issue: #2406',
                '- CI admission: required',
                '',
                '<!-- sourdaw-delivery-receipt:v2',
                'pull-request: 2495',
                'head: 3fc61d12acb110faba1a15e251268a1a7d09be9d',
                `body-sha256: ${'a'.repeat(64)}`,
                'closing-issue: 2406',
                'ci-admission-mode: required',
                'observed-ci-state: failed',
                '-->',
            ].join('\n'),
            /required mode cannot carry an advisory CI state/,
        ],
        [
            'observed state without mode',
            [
                'Delivery receipt for PR #2495.',
                '',
                '- Head: `3fc61d12acb110faba1a15e251268a1a7d09be9d`',
                `- Pull request body SHA-256: \`${'a'.repeat(64)}\``,
                '- Closing issue: #2406',
                '',
                '<!-- sourdaw-delivery-receipt:v2',
                'pull-request: 2495',
                'head: 3fc61d12acb110faba1a15e251268a1a7d09be9d',
                `body-sha256: ${'a'.repeat(64)}`,
                'closing-issue: 2406',
                'observed-ci-state: failed',
                '-->',
            ].join('\n'),
            /invalid delivery receipt|observed CI state requires an admission mode/,
        ],
    ])('rejects malformed raw v2 delivery receipts: %s', (_label, malformedReceipt, expectedError) => {
        expect(() => parseDeliveryReceipt(malformedReceipt)).toThrow(expectedError);
    });

    it('rejects hidden GitHub closing references', () => {
        expect(() => composePublishBody(2164, TITLE, 'feat(vcs): fixes #99', TEST_INSTRUCTIONS, 'relates')).toThrow(
            /unexpected issue-closing references/
        );
        expect(() => composePublishBody(2164, TITLE, 'feat(vcs): closes owner/repo#99', TEST_INSTRUCTIONS)).toThrow(
            /unexpected issue-closing references/
        );
        expect(() => composePublishBody(2164, TITLE, 'feat(vcs): closes: #99', TEST_INSTRUCTIONS, 'relates')).toThrow(
            /unexpected issue-closing references/
        );
        expect(() =>
            composePublishBody(2164, TITLE, 'feat(vcs): closes : #99', TEST_INSTRUCTIONS, 'relates')
        ).not.toThrow();
        expect(() =>
            composePublishBody(
                undefined,
                TITLE,
                'feat(vcs): resolves https://github.com/owner/repo/issues/99',
                TEST_INSTRUCTIONS
            )
        ).toThrow(/unexpected issue-closing references/);
    });

    it('refuses a closing keyword followed by an issue or pull-request URL beside the expected reference', () => {
        const prefix = '### 📌 Related issues & additional notes\n';
        const repository = 'jcosta33/sourdaw';
        expect(
            refusal(() =>
                issueRelationshipFromBody(
                    `Fixes https://github.com/jcosta33/sourdaw/issues/999\n${prefix}Closes #10`,
                    10,
                    repository
                )
            )
        ).toContain('"Fixes https://github.com/jcosta33/sourdaw/issues/999"');
        for (const phrase of [
            'fixes http://github.com/jcosta33/sourdaw/issues/999',
            'Resolves: https://www.github.com/other/repo/issues/999',
            'closes HTTPS://GitHub.COM/jcosta33/sourdaw/issues/999',
            'Closed https://github.com/jcosta33/sourdaw/pull/999',
            'Fixes https://github.com/other/repo/issues/10',
        ]) {
            expect(
                refusal(() => issueRelationshipFromBody(`${phrase}\n${prefix}Closes #10`, 10, repository))
            ).toContain(`"${phrase}"`);
        }
    });

    it('refuses a closing URL in a relates body and accepts a URL in prose without a keyword', () => {
        expect(
            refusal(() =>
                composePublishBody(
                    10,
                    TITLE,
                    'Follows up on review, fixes https://github.com/jcosta33/sourdaw/issues/10',
                    TEST_INSTRUCTIONS,
                    'relates'
                )
            )
        ).toContain('"fixes https://github.com/jcosta33/sourdaw/issues/10"');
        expect(() =>
            composePublishBody(
                10,
                TITLE,
                'Background lives in https://github.com/jcosta33/sourdaw/issues/999 and the fix follows it.',
                TEST_INSTRUCTIONS
            )
        ).not.toThrow();
        const prefix = '### 📌 Related issues & additional notes\n';
        expect(
            issueRelationshipFromBody(
                `See https://github.com/jcosta33/sourdaw/issues/999 for context.\n${prefix}Closes #10`,
                10,
                'jcosta33/sourdaw'
            )
        ).toBe('closes');
    });

    it('refuses closing keywords in the summary naming the offending phrase and rule', () => {
        expect(() => composePublishBody(2164, TITLE, 'Addresses defect (closes #2174)', TEST_INSTRUCTIONS)).toThrow(
            'pull-request body contains unexpected issue-closing references ("closes #2174"). ' +
                'GitHub closing keywords (close, fix, resolve #<issue>) in pull-request descriptions auto-close issues on merge; ' +
                'remove the keyword from prose or rephrase.'
        );
    });

    it('composes a nonempty Related issues section when no issue is given', () => {
        const body = composePublishBody(undefined, TITLE, SUMMARY, TEST_INSTRUCTIONS);
        expect(body).not.toContain('Closes #');
        expect(body.slice(body.indexOf('### 📌 Related issues & additional notes')).trim()).toBe(
            '### 📌 Related issues & additional notes\nNone.'
        );
        expect(() => assertPullRequestBody(body, 'body')).not.toThrow();
    });

    it.each([
        ['missing heading', '### 🎯 What does this PR do?\nChange.\n'],
        ['empty section', composePublishBody(1, 'feat: x', SUMMARY, TEST_INSTRUCTIONS).replace(TEST_INSTRUCTIONS, '')],
        ['oversized', `${composePublishBody(1, 'feat: x', SUMMARY, TEST_INSTRUCTIONS)}${'a'.repeat(4000)}`],
    ])('rejects a %s body', (_case, body) => {
        expect(() => assertPullRequestBody(body, 'body')).toThrow(/body/);
    });

    it('accepts a body with no Screenshots heading at all', () => {
        const body = `${WHAT_HEADING}\nChange.\n\n${HOW_HEADING}\nRun it.\n\n${RELATED_HEADING}\nCloses #1\n`;

        expect(() => assertPullRequestBody(body, 'body')).not.toThrow();
    });

    it.each(REQUIRED_BODY_HEADINGS)('still refuses a body missing %s, naming it', (heading) => {
        const full = `${WHAT_HEADING}\nChange.\n\n${HOW_HEADING}\nRun it.\n\n${RELATED_HEADING}\nCloses #1\n`;
        const without = full.replace(`${heading}\n`, '');

        expect(refusal(() => assertPullRequestBody(without, 'body'))).toBe(`body is missing: ${heading}`);
    });

    it('still terminates a required section at the retired Screenshots heading', () => {
        // Bodies published before the template dropped Screenshots still carry it. If it stopped
        // bounding sections, How-to-test's content span would run past it to Related issues and
        // swallow `### 🖼️ Screenshots\nNone.`, so an empty How-to-test section would read as full
        // and merge.
        const body = `${WHAT_HEADING}\nChange.\n\n${HOW_HEADING}\n\n${SCREENSHOTS_HEADING}\nNone.\n\n${RELATED_HEADING}\nCloses #1\n`;

        expect(refusal(() => assertPullRequestBody(body, 'body'))).toBe(`body section is empty: ${HOW_HEADING}`);
    });

    it('names the absent heading, not the full section that precedes it', () => {
        // The section before an absent heading has no terminator, which is not the same fact as
        // that section being empty. `pnpm deliver 2256` refused with "section is empty: How to
        // test" on a How-to-test section several sentences long; the body was missing a later
        // heading entirely.
        const body = `${WHAT_HEADING}\nChange.\n\n${HOW_HEADING}\nSeveral sentences of real instructions.\n`;

        const message = refusal(() => assertPullRequestBody(body, 'body'));

        expect(message).toBe(`body is missing: ${RELATED_HEADING}`);
        expect(message).not.toContain('is empty');
        expect(message).not.toContain(HOW_HEADING);
    });

    it('names the absent middle heading rather than the section before it', () => {
        const body = `${WHAT_HEADING}\nChange.\n\n${RELATED_HEADING}\nCloses #1\n`;

        const message = refusal(() => assertPullRequestBody(body, 'body'));

        expect(message).toBe(`body is missing: ${HOW_HEADING}`);
        expect(message).not.toContain('is empty');
    });

    it('calls out-of-order headings out of order rather than empty', () => {
        // Every heading is present and every section is full; only their order is wrong. Deriving a
        // section's end from the next heading's position makes the earlier one look unterminated.
        const body = `${RELATED_HEADING}\nCloses #1\n\n${WHAT_HEADING}\nChange.\n\n${HOW_HEADING}\nRun it.\n`;

        const message = refusal(() => assertPullRequestBody(body, 'body'));

        expect(message).toBe('body sections are out of order');
        expect(message).not.toContain('is empty');
    });

    it('names the empty section, and never reports it as missing', () => {
        const body = `${WHAT_HEADING}\nChange.\n\n${HOW_HEADING}\nRun it.\n\n${RELATED_HEADING}\n\n`;

        const message = refusal(() => assertPullRequestBody(body, 'body'));

        expect(message).toBe(`body section is empty: ${RELATED_HEADING}`);
        expect(message).not.toContain('is missing');
    });

    it('builds typed lane branch names and rejects bad slugs', () => {
        expect(laneBranchName('fix', 12, 'beat')).toBe('fix/12/beat');
        expect(laneBranchName('feat', 12, 'work')).toBe('feat/12/work');
        expect(() => assertLaneSlug('Work')).toThrow(/slug/);
        expect(() => assertLaneSlug('agent')).not.toThrow();
    });

    it('drops the issue segment from the branch name when no issue is given', () => {
        expect(laneBranchName('docs', undefined, 'work')).toBe('docs/work');
        expect(laneBranchName('chore', undefined, 'lane-issue-optional')).toBe('chore/lane-issue-optional');
    });

    it.each(['feat', 'fix', 'chore', 'docs', 'test', 'refactor', 'perf', 'build', 'ci'])(
        'accepts %s as a lane change type, the same set a pull-request title may carry',
        (type) => {
            expect(assertLaneChangeType(type)).toBe(type);
            expect(() => assertConventionalSubject(`${type}(scope): subject`, 'title')).not.toThrow();
        }
    );

    it('keeps the lane change types and the title types one set', () => {
        for (const type of LANE_CHANGE_TYPES) {
            expect(TITLE_PATTERN.test(`${type}: x`)).toBe(true);
        }
        expect(LANE_CHANGE_TYPES).not.toContain('style');
        expect(TITLE_PATTERN.test('style: x')).toBe(false);
    });

    it('refuses style, agent, an unknown type and a missing type with a message naming the allowed set', () => {
        expect(() => assertLaneChangeType(undefined)).toThrow(/--type/);
        expect(() => assertLaneChangeType(undefined)).toThrow(
            /feat, fix, chore, docs, test, refactor, perf, build, ci/
        );
        expect(() => assertLaneChangeType('style')).toThrow(/style.*not allowed/);
        expect(() => assertLaneChangeType('agent')).toThrow(/legacy/);
        expect(() => assertLaneChangeType('hotfix')).toThrow(/unknown/);
        expect(() => assertLaneChangeType('FIX')).toThrow(/unknown/);
        expect(() => assertLaneChangeType('fix/')).toThrow(/unknown/);
        expect(() => assertLaneChangeType('')).toThrow(/unknown/);
    });

    it('refuses a branch name past the length bound when building it', () => {
        expect(() => laneBranchName('fix', 12, 'a'.repeat(120))).toThrow(/not a valid lane branch/);
    });

    it('accepts a branch name of exactly 100 characters and refuses 101, in the parser and the builder', () => {
        const atBound = `fix/12/${'a'.repeat(93)}`;
        const pastBound = `fix/12/${'a'.repeat(94)}`;

        expect(atBound).toHaveLength(100);
        expect(pastBound).toHaveLength(101);
        expect(parseLaneBranch(atBound)).toEqual({ prefix: 'fix', issue: 12, slug: 'a'.repeat(93) });
        expect(laneBranchName('fix', 12, 'a'.repeat(93))).toBe(atBound);
        expect(parseLaneBranch(pastBound)).toBeUndefined();
        expect(() => laneBranchName('fix', 12, 'a'.repeat(94))).toThrow(/not a valid lane branch/);
    });

    it('keeps the longest live legacy lane branch recognised', () => {
        const live = 'agent/4944/nightly-secret-scan-bacteria-fingerprint';

        expect(live.length).toBeGreaterThan(50);
        expect(parseLaneBranch(live)).toEqual({
            prefix: 'agent',
            issue: 4944,
            slug: 'nightly-secret-scan-bacteria-fingerprint',
        });
    });

    it('reads the issue only from the numeric middle segment and the type from the first', () => {
        expect(parseLaneBranch('fix/5573/dont-save-discards-after-load')).toEqual({
            prefix: 'fix',
            issue: 5573,
            slug: 'dont-save-discards-after-load',
        });
        expect(parseLaneBranch('docs/five-live-lanes')).toEqual({ prefix: 'docs', slug: 'five-live-lanes' });
        expect(parseLaneBranch('agent/5535/overdub-rows-are-one-undo-step')).toEqual({
            prefix: 'agent',
            issue: 5535,
            slug: 'overdub-rows-are-one-undo-step',
        });
        expect(parseLaneBranch('agent/cleanup')).toEqual({ prefix: 'agent', slug: 'cleanup' });
        // A slug that starts with digits or merely ends in an issue-looking number carries no issue.
        expect(parseLaneBranch('fix/12-beat')).toEqual({ prefix: 'fix', slug: '12-beat' });
        expect(parseLaneBranch('fix/proof-metering-bs1770-2039')).toEqual({
            prefix: 'fix',
            slug: 'proof-metering-bs1770-2039',
        });
        // A type name or `agent` as a slug is a slug: only the first segment is ever the type.
        expect(parseLaneBranch('fix/fix')).toEqual({ prefix: 'fix', slug: 'fix' });
        expect(parseLaneBranch('docs/12/agent')).toEqual({ prefix: 'docs', issue: 12, slug: 'agent' });
        expect(parseLaneBranch('chore/agent/cleanup')).toBeUndefined();
    });

    it.each([
        'main',
        'release/1.2',
        'hotfix/thing',
        'style/thing',
        'style/12/thing',
        'Fix/thing',
        'FIX/12/thing',
        'fix',
        'fix/',
        '/thing',
        'fix//thing',
        'fix/12/',
        'fix/12',
        'fix/0/thing',
        'fix/012/thing',
        'fix/12/34',
        'fix/-12/thing',
        'fix/12/thing/extra',
        'fix/a/b/c',
        'fix/..',
        'fix/../thing',
        'fix/12/../thing',
        'fix/-thing',
        'fix/thing-',
        'fix/th--ing',
        'fix/th_ing',
        'fix/th ing',
        'fix/thing\n',
        'fix/thing\nagent/other',
        'fix/th.ing',
        'fix/thing.lock',
        'fix/thing@{1}',
        'fix/th~ing',
        'fix/th:ing',
        'fix/th\\ing',
        'fix/Thing',
        'fix/12/Thing',
        'fix/99999999999999999999/thing',
        'agent/12',
        'agent//thing',
        'agent/12/thing/extra',
        'agentx/thing',
        'xagent/thing',
        'refs/heads/fix/thing',
        '-fix/thing',
        '--upload-pack=x',
        `fix/${'a'.repeat(120)}`,
    ])('parses no lane out of the ambiguous or malicious name %j', (branch) => {
        expect(parseLaneBranch(branch)).toBeUndefined();
        expect(isLaneBranch(branch)).toBe(false);
    });

    it('recognises a lane branch only through the parser, never a bare prefix', () => {
        expect(isLaneBranch('fix/12/beat')).toBe(true);
        expect(isLaneBranch('agent/12/beat')).toBe(true);
        expect(isLaneBranch('agent/not a branch')).toBe(false);
        expect(isLaneBranch('fix/not a branch')).toBe(false);
    });

    it('reads the conventional type of a subject or title', () => {
        expect(conventionalType('fix(tooling): name lane branches')).toBe('fix');
        expect(conventionalType('feat!: break it')).toBe('feat');
        expect(conventionalType('docs: five live lanes')).toBe('docs');
        expect(conventionalType('Merge branch main')).toBeUndefined();
        expect(conventionalType('style: spacing')).toBeUndefined();
    });

    it('rejects a purely numeric slug that would be read as an issue number', () => {
        expect(() => assertLaneSlug('2206')).toThrow(/purely numeric/);
        expect(() => assertLaneSlug('0')).toThrow(/purely numeric/);
        expect(() => assertLaneSlug('sprint-2206')).not.toThrow();
    });

    /**
     * `pr:supersede` writes this comment and `lane:remove` reads it back to decide whether a closed
     * lane may be deleted. The two only agree because they share this pair, so the round trip is
     * the contract, not the literal.
     */
    it('round-trips the supersession receipt it writes', () => {
        const head = 'a'.repeat(40);
        expect(supersessionCommentBody(2398)).toBe('Superseded by #2398.');
        expect(supersessionReplacement(supersessionCommentBody(2398))).toBe(2398);
        expect(parseSupersessionReceipt(supersessionCommentBody(2398))).toEqual({ replacement: 2398 });
        expect(supersessionCommentBody(2398, head)).toBe(`Superseded by #2398 at ${head}.`);
        expect(supersessionReplacement(supersessionCommentBody(2398, head))).toBe(2398);
        expect(parseSupersessionReceipt(supersessionCommentBody(2398, head))).toEqual({ replacement: 2398, head });
        expect(() => supersessionCommentBody(2398, 'not-a-sha')).toThrow(/40-hex commit SHA/);
        expect(() => supersessionCommentBody(2398, 'A'.repeat(40))).toThrow(/40-hex commit SHA/);
    });

    it.each([
        ['a bare Done reply', 'Done'],
        ['prose that merely mentions a supersession', 'This was superseded by #12, see there.'],
        ['a receipt with trailing commentary', 'Superseded by #12. Please look there.'],
        ['a receipt with a leading quote', '> Superseded by #12.'],
        ['a receipt with no terminating period', 'Superseded by #12'],
        ['a receipt naming pull request zero', 'Superseded by #0.'],
        ['a receipt naming no pull request', 'Superseded by #.'],
        ['a head-bound receipt with a short SHA', `Superseded by #12 at ${'a'.repeat(39)}.`],
        ['a head-bound receipt with uppercase hex', `Superseded by #12 at ${'A'.repeat(40)}.`],
        ['a head-bound receipt with trailing text', `Superseded by #12 at ${'a'.repeat(40)}. ok`],
        ['a head-bound receipt with non-hex characters', `Superseded by #12 at ${'g'.repeat(40)}.`],
    ])('reads no replacement out of %s', (_case, body) => {
        expect(supersessionReplacement(body)).toBeUndefined();
        expect(parseSupersessionReceipt(body)).toBeUndefined();
    });

    it('rethrows the given message from fail', () => {
        expect(() => fail('boom')).toThrow(/boom/);
    });

    it('composes the three fields into one space-joined body', () => {
        expect(composeReviewCommentBody({ defect: 'Defect.', consequence: 'Consequence.', done: 'Done.' })).toBe(
            'Defect. Consequence. Done.'
        );
    });

    it('accepts a one-sentence-per-field comment the old sentence floor would have rejected', () => {
        // Each field is a single sentence with no internal period, so the retired sentence-splitting
        // rule would have counted one sentence overall and refused it. The field contract accepts it
        // because every field is present, not because of how many sentences it reads as. Each field
        // also gains its own terminal period, since none supplied one.
        const content: ReviewCommentContent = {
            defect: 'The gate accepts a coerced review state',
            consequence: 'A silently coerced review could still report success',
            done: 'Compare the recorded state against the requested event',
        };
        expect(composeReviewCommentBody(content)).toBe(
            'The gate accepts a coerced review state. A silently coerced review could still report success. Compare the recorded state against the requested event.'
        );
    });

    it('appends a period to a field with no terminal punctuation', () => {
        expect(composeReviewCommentBody({ defect: 'Bad thing', consequence: 'Breaks stuff', done: 'Fix it' })).toBe(
            'Bad thing. Breaks stuff. Fix it.'
        );
    });

    it('preserves a field already ending in terminal punctuation, including a question', () => {
        expect(
            composeReviewCommentBody({
                defect: 'Is this intentional?',
                consequence: 'Ship it!',
                done: 'Confirm the intent.',
            })
        ).toBe('Is this intentional? Ship it! Confirm the intent.');
    });

    it('does not append a second period after a closing quote that already ends in terminal punctuation', () => {
        expect(composeReviewCommentBody({ defect: 'It says "do X."', consequence: 'b', done: 'c' })).toBe(
            'It says "do X." b. c.'
        );
    });

    it('treats an ellipsis as terminal punctuation', () => {
        expect(composeReviewCommentBody({ defect: 'It trails off…', consequence: 'b', done: 'c' })).toBe(
            'It trails off… b. c.'
        );
    });

    it('prefixes failure messages with a custom context', () => {
        expect(() =>
            composeReviewCommentBody({ defect: '', consequence: 'c', done: 'd' }, 'review.json comments[2]')
        ).toThrow(/review\.json comments\[2\] defect is empty/);
    });

    it.each([
        ['defect', { defect: '', consequence: 'c', done: 'd' }],
        ['consequence', { defect: 'a', consequence: '', done: 'd' }],
        ['done', { defect: 'a', consequence: 'b', done: '' }],
    ])('fails when %s is blank', (field, content) => {
        expect(() => composeReviewCommentBody(content)).toThrow(new RegExp(`review comment ${field} is empty`));
    });

    it.each([
        ['defect', { defect: 'a\nb', consequence: 'c', done: 'd' }],
        ['consequence', { defect: 'a', consequence: 'b\nc', done: 'd' }],
        ['done', { defect: 'a', consequence: 'b', done: 'c\nd' }],
    ])('fails when %s contains a newline', (field, content) => {
        expect(() => composeReviewCommentBody(content)).toThrow(new RegExp(`review comment ${field} must be one line`));
    });

    it.each([
        ['CR', 'a\rb'],
        ['U+2028 line separator', 'a\u2028b'],
        ['U+2029 paragraph separator', 'a\u2029b'],
    ])('fails when defect contains an interior %s', (_label, defect) => {
        expect(() => composeReviewCommentBody({ defect, consequence: 'c', done: 'd' })).toThrow(
            /review comment defect must be one line/
        );
    });

    it('fails when a field has leading or trailing whitespace', () => {
        expect(() => composeReviewCommentBody({ defect: ' a', consequence: 'b', done: 'c' })).toThrow(
            /review comment defect has leading or trailing whitespace/
        );
        expect(() => composeReviewCommentBody({ defect: 'a', consequence: 'b', done: 'c ' })).toThrow(
            /review comment done has leading or trailing whitespace/
        );
    });

    it('reports whitespace, not a line break, when a field has both a trailing space and an interior newline', () => {
        // Pins the evaluation order: whitespace is checked first, so a field with both defects is
        // reported for the whitespace, not the line break — never leaving that order incidental.
        expect(() => composeReviewCommentBody({ defect: 'a\nb ', consequence: 'c', done: 'd' })).toThrow(
            /review comment defect has leading or trailing whitespace/
        );
    });

    it('fails when the composed body exceeds the byte limit', () => {
        const longField = 'x'.repeat(300);
        expect(() => composeReviewCommentBody({ defect: longField, consequence: longField, done: longField })).toThrow(
            new RegExp(`exceeding the ${REVIEW_COMMENT_MAX_BYTES}-byte limit`)
        );
    });

    it('fails on a multi-byte UTF-8 body that is under the limit in characters but over it in bytes', () => {
        // Each euro sign is one character but three UTF-8 bytes, so this body reads as well under the
        // limit by character count while its true byte length exceeds it — proof the check counts bytes.
        const content: ReviewCommentContent = {
            defect: '€'.repeat(100),
            consequence: '€'.repeat(100),
            done: 'd',
        };
        const composed = `${content.defect} ${content.consequence} ${content.done}`;
        expect(composed.length).toBeLessThan(REVIEW_COMMENT_MAX_BYTES);
        expect(() => composeReviewCommentBody(content)).toThrow(
            new RegExp(`exceeding the ${REVIEW_COMMENT_MAX_BYTES}-byte limit`)
        );
    });

    it('accepts a body exactly at the byte limit', () => {
        // Each field already ends in a period, so normalization does not touch it, and the raw field
        // lengths plus the two separating spaces are independently checked against the limit — not
        // derived from whatever composeReviewCommentBody happens to return — so a composer that drops
        // a separator, or measures only the fields, cannot pass this by accident.
        const defect = `${'a'.repeat(199)}.`;
        const consequence = `${'b'.repeat(199)}.`;
        const done = `${'c'.repeat(197)}.`;
        expect(defect.length + consequence.length + done.length + 2).toBe(REVIEW_COMMENT_MAX_BYTES);

        const composed = composeReviewCommentBody({ defect, consequence, done });

        expect(composed).toBe(`${defect} ${consequence} ${done}`);
        expect(Buffer.byteLength(composed, 'utf8')).toBe(REVIEW_COMMENT_MAX_BYTES);
    });

    it('rejects a body one byte over the limit', () => {
        const defect = `${'a'.repeat(200)}.`;
        const consequence = `${'b'.repeat(199)}.`;
        const done = `${'c'.repeat(197)}.`;
        expect(defect.length + consequence.length + done.length + 2).toBe(REVIEW_COMMENT_MAX_BYTES + 1);

        expect(() => composeReviewCommentBody({ defect, consequence, done })).toThrow(
            new RegExp(`exceeding the ${REVIEW_COMMENT_MAX_BYTES}-byte limit`)
        );
    });
});

describe('test instructions structural validation', () => {
    const attachment = 'https://github.com/user-attachments/assets/12345678-1234-4abc-89ab-123456789abc';

    it('accepts normal written test instructions including command-like prose', () => {
        expect(() =>
            assertValidTestInstructions('Open the mixer and confirm both output meters move during playback.')
        ).not.toThrow();
        expect(() =>
            assertValidTestInstructions(
                'Run `pnpm test:run scripts/__tests__/publishLane.spec.ts` and confirm it passes.'
            )
        ).not.toThrow();
    });

    it('refuses a value larger than the pull-request body byte limit', () => {
        const atLimit = 'a'.repeat(PULL_REQUEST_BODY_BYTE_LIMIT);
        const limitRefusal = `pull-request --test exceeds the ${PULL_REQUEST_BODY_BYTE_LIMIT}-byte pull-request body limit`;

        expect(() => assertValidTestInstructions(atLimit)).not.toThrow();
        expect(refusal(() => assertValidTestInstructions(`${atLimit}a`))).toBe(limitRefusal);
        expect(refusal(() => assertValidTestInstructions('é'.repeat(PULL_REQUEST_BODY_BYTE_LIMIT / 2 + 1)))).toBe(
            limitRefusal
        );
    });

    it('accepts inline screenshots with alt text and a GitHub attachment URL alongside written steps', () => {
        const steps = `1. Open the mixer.\n\n   ![Mixer output meters](${attachment})\n\n2. Confirm both meters move.`;

        expect(() => assertValidTestInstructions(steps)).not.toThrow();
    });

    it('ignores image-like syntax inside backtick code spans', () => {
        const steps = 'Open the track list and confirm the track named `![Lead](lead.png)` appears.';

        expect(() => assertValidTestInstructions(steps)).not.toThrow();
    });

    it.each([
        ['empty alt text', `![](${attachment})`],
        ['HTML img tag', `<img alt="Mixer" src="${attachment}">`],
        ['Markdown reference', `![Mixer][m]\n\n[m]: ${attachment}`],
        ['external host', '![Mixer](https://example.org/mixer.png)'],
        ['lookalike GitHub host', `![Mixer](${attachment.replace('github.com', 'github.com.example.org')})`],
    ])('refuses screenshot markup with %s', (_label, image) => {
        const steps = `Open the mixer and confirm both meters appear.\n\n${image}`;

        expect(refusal(() => assertValidTestInstructions(steps))).toMatch(/alt text.*GitHub attachment URL/);
    });

    it.each([
        ['bare image', `![Mixer](${attachment})`],
        ['numbered list', `1. ![Mixer](${attachment})\n2. ![Tracks](${attachment})`],
        ['lettered list', `a) ![Mixer](${attachment})`],
        ['linked image', `[![Mixer](${attachment})](${attachment})`],
    ])('refuses image-only %s without written steps', (_label, imagesOnly) => {
        expect(refusal(() => assertValidTestInstructions(imagesOnly))).toMatch(/written test steps/);
    });
});

describe('guard failure receipt contract', () => {
    const validReceipt: GuardFailureReceipt = {
        version: 1,
        lane: 'agent-3161-test',
        branch: 'agent/3161/test',
        headSha: '0123456789abcdef0123456789abcdef01234567',
        failedAt: '2026-09-07T12:00:00.000Z',
        reason: 'memory',
        command: 'pnpm',
        args: ['test:run', 'src/x.spec.ts'],
        profile: 'focused',
        peakRssBytes: 5 * 1024 ** 3,
        maxRssBytes: 4 * 1024 ** 3,
        durationMs: 1500,
    };

    it('identifies guard failure reasons correctly', () => {
        expect(isGuardFailureReason('leak')).toBe(true);
        expect(isGuardFailureReason('memory')).toBe(true);
        expect(isGuardFailureReason('monitor')).toBe(true);
        expect(isGuardFailureReason('pressure')).toBe(true);
        expect(isGuardFailureReason('timeout')).toBe(true);

        expect(isGuardFailureReason('signal')).toBe(false);
        expect(isGuardFailureReason('unknown')).toBe(false);
        expect(isGuardFailureReason(123)).toBe(false);
        expect(isGuardFailureReason(null)).toBe(false);
        expect(isGuardFailureReason(undefined)).toBe(false);
        expect(isGuardFailureReason({})).toBe(false);
    });

    it('computes the guard failure receipt path', () => {
        expect(GUARD_FAILURES_DIR).toBe('.agents/guard-failures');
        expect(guardFailureReceiptPath('/repo', 'agent-lane')).toBe('/repo/.agents/guard-failures/agent-lane.json');
    });

    it('parses a valid guard-failure receipt', () => {
        const raw = JSON.stringify(validReceipt, null, 2);
        const parsed = parseGuardFailureReceipt(raw);
        expect(parsed).toEqual(validReceipt);
    });

    it('parses a receipt with an absolute original cwd and rejects malformed cwd fields', () => {
        const receiptWithCwd = { ...validReceipt, cwd: '/repo/.agents/worktrees/agent-3161-test' };

        expect(parseGuardFailureReceipt(JSON.stringify(receiptWithCwd))).toEqual(receiptWithCwd);
        expect(() => parseGuardFailureReceipt(JSON.stringify({ ...validReceipt, cwd: '' }))).toThrow(
            /cwd must be an absolute path/
        );
        expect(() => parseGuardFailureReceipt(JSON.stringify({ ...validReceipt, cwd: 'src' }))).toThrow(
            /cwd must be an absolute path/
        );
        expect(() => parseGuardFailureReceipt(JSON.stringify({ ...validReceipt, cwd: 42 }))).toThrow(
            /cwd must be an absolute path/
        );
    });

    it('validates bounded original evidence without accepting ambiguous fields', () => {
        const original = {
            reason: 'leak',
            phase: 'running',
            process: 'exited',
            storage: 'held',
            run: {
                token: '12345678-1234-4234-8234-123456789abc',
                supervisor: { pid: 42, startedAt: 'start' },
                directoryIdentity: '1:2',
            },
        };
        expect(parseGuardFailureReceipt(JSON.stringify({ ...validReceipt, original })).original).toEqual(original);
        for (const bad of [
            { ...original, phase: ['running'] },
            { ...original, extra: 'unbounded' },
            { ...original, run: { ...original.run, token: 'invalid' } },
            {
                ...original,
                run: { ...original.run, supervisor: { ...original.run.supervisor, startedAt: 'x'.repeat(201) } },
            },
            { ...original, run: null, storage: 'removed' },
        ]) {
            expect(() => parseGuardFailureReceipt(JSON.stringify({ ...validReceipt, original: bad }))).toThrow(
                /original evidence is invalid/
            );
        }
    });

    it('rejects invalid JSON', () => {
        expect(() => parseGuardFailureReceipt('not-json')).toThrow(/not valid JSON/);
    });

    it('rejects non-object receipts', () => {
        expect(() => parseGuardFailureReceipt('"string"')).toThrow(/must be a JSON object/);
        expect(() => parseGuardFailureReceipt('null')).toThrow(/must be a JSON object/);
        expect(() => parseGuardFailureReceipt('123')).toThrow(/must be a JSON object/);
        expect(() => parseGuardFailureReceipt('[]')).toThrow(/must be a JSON object/);
    });

    it('rejects bad version', () => {
        const raw = JSON.stringify({ ...validReceipt, version: 2 });
        expect(() => parseGuardFailureReceipt(raw)).toThrow(/version must be 1/);
    });

    it('rejects invalid reason', () => {
        const raw = JSON.stringify({ ...validReceipt, reason: 'signal' });
        expect(() => parseGuardFailureReceipt(raw)).toThrow(/reason is invalid/);
    });

    it('rejects invalid or missing string fields', () => {
        expect(() => parseGuardFailureReceipt(JSON.stringify({ ...validReceipt, lane: '' }))).toThrow(
            /lane is invalid/
        );
        expect(() => parseGuardFailureReceipt(JSON.stringify({ ...validReceipt, branch: '' }))).toThrow(
            /branch is invalid/
        );
        expect(() => parseGuardFailureReceipt(JSON.stringify({ ...validReceipt, failedAt: '' }))).toThrow(
            /failedAt is invalid/
        );
        expect(() => parseGuardFailureReceipt(JSON.stringify({ ...validReceipt, command: '' }))).toThrow(
            /command is invalid/
        );
        expect(() => parseGuardFailureReceipt(JSON.stringify({ ...validReceipt, profile: '' }))).toThrow(
            /profile is invalid/
        );
    });

    it('rejects non-40-hex headSha', () => {
        expect(() => parseGuardFailureReceipt(JSON.stringify({ ...validReceipt, headSha: 'short' }))).toThrow(
            /headSha must be a 40-character hex commit SHA/
        );
        expect(() =>
            parseGuardFailureReceipt(
                JSON.stringify({ ...validReceipt, headSha: '0123456789abcdef0123456789abcdef0123456z' })
            )
        ).toThrow(/headSha must be a 40-character hex commit SHA/);
        expect(() =>
            parseGuardFailureReceipt(
                JSON.stringify({ ...validReceipt, headSha: '0123456789abcdef0123456789abcdef012345678' })
            )
        ).toThrow(/headSha must be a 40-character hex commit SHA/);
    });

    it('rejects invalid args', () => {
        expect(() => parseGuardFailureReceipt(JSON.stringify({ ...validReceipt, args: 'not-array' }))).toThrow(
            /args must be an array of strings/
        );
        expect(() => parseGuardFailureReceipt(JSON.stringify({ ...validReceipt, args: [123] }))).toThrow(
            /args must be an array of strings/
        );
    });

    it('rejects invalid number fields', () => {
        expect(() => parseGuardFailureReceipt(JSON.stringify({ ...validReceipt, peakRssBytes: -1 }))).toThrow(
            /peakRssBytes must be a non-negative number/
        );
        expect(() => parseGuardFailureReceipt(JSON.stringify({ ...validReceipt, maxRssBytes: '400' }))).toThrow(
            /maxRssBytes must be a non-negative number/
        );
        expect(() => parseGuardFailureReceipt(JSON.stringify({ ...validReceipt, durationMs: NaN }))).toThrow(
            /durationMs must be a non-negative number/
        );
    });

    it('returns undefined when receipt file does not exist', () => {
        const primaryRoot = mkdtempSync(join(tmpdir(), 'sourdaw-prcontract-test-'));
        try {
            expect(readGuardFailureReceipt(primaryRoot, 'non-existent-lane')).toBeUndefined();
        } finally {
            rmSync(primaryRoot, { recursive: true, force: true });
        }
    });

    it('refuses guard failure evidence redirected through a symlink or a non-file entry', () => {
        const primaryRoot = mkdtempSync(join(tmpdir(), 'sourdaw-prcontract-test-'));
        const directory = join(primaryRoot, GUARD_FAILURES_DIR);
        mkdirSync(directory, { recursive: true });
        try {
            const elsewhere = join(primaryRoot, 'elsewhere.json');
            writeFileSync(elsewhere, JSON.stringify(validReceipt));
            symlinkSync(elsewhere, guardFailureReceiptPath(primaryRoot, 'linked'));
            expect(() => readGuardFailureReceipt(primaryRoot, 'linked')).toThrow(
                'guard failure evidence is redirected'
            );

            mkdirSync(guardFailureReceiptPath(primaryRoot, 'nested'));
            expect(() => readGuardFailureReceipt(primaryRoot, 'nested')).toThrow(
                'guard failure evidence is redirected'
            );
        } finally {
            rmSync(primaryRoot, { recursive: true, force: true });
        }
    });

    it('throws when receipt file exists but contains invalid JSON or schema violation', () => {
        const primaryRoot = mkdtempSync(join(tmpdir(), 'sourdaw-prcontract-test-'));
        const dir = join(primaryRoot, GUARD_FAILURES_DIR);
        mkdirSync(dir, { recursive: true });
        try {
            // Invalid JSON
            writeFileSync(join(dir, 'invalid-json.json'), 'not valid json', 'utf8');
            expect(() => readGuardFailureReceipt(primaryRoot, 'invalid-json')).toThrow(/not valid JSON/);

            // Schema violation: invalid reason
            writeFileSync(
                join(dir, 'schema-violation.json'),
                JSON.stringify({ ...validReceipt, reason: 'invalid_reason' }),
                'utf8'
            );
            expect(() => readGuardFailureReceipt(primaryRoot, 'schema-violation')).toThrow(/reason is invalid/);

            // Valid receipt parses correctly
            writeFileSync(join(dir, 'valid.json'), JSON.stringify(validReceipt), 'utf8');
            expect(readGuardFailureReceipt(primaryRoot, 'valid')).toEqual(validReceipt);
        } finally {
            rmSync(primaryRoot, { recursive: true, force: true });
        }
    });
});

describe('canonicalPath and containsPath', () => {
    describe('containsPath', () => {
        it('identifies exact match as contained', () => {
            expect(containsPath('/repo/sub', '/repo/sub')).toBe(true);
        });

        it('identifies parent-child containment', () => {
            expect(containsPath('/repo', '/repo/sub')).toBe(true);
            expect(containsPath('/repo', '/repo/sub/deep/nested')).toBe(true);
        });

        it('rejects sibling and cousin paths', () => {
            expect(containsPath('/repo/sub1', '/repo/sub2')).toBe(false);
            expect(containsPath('/repo/sub', '/repo/sub-other')).toBe(false);
            expect(containsPath('/repo/sub', '/other/repo/sub')).toBe(false);
            expect(containsPath('/repo/sub/deep', '/repo/sub')).toBe(false);
        });

        it('contains a child whose name merely begins with two dots', () => {
            expect(containsPath('/repo/lane', '/repo/lane/..cache/f')).toBe(true);
            expect(containsPath('/repo/lane', '/repo/lane/..')).toBe(false);
            expect(containsPath('/repo/lane', '/repo/lane/../x')).toBe(false);
            expect(containsPath('/repo/lane', '/repo/lane2/x')).toBe(false);
        });
    });

    describe('canonicalPath', () => {
        it('resolves path through resolveExisting resolver', () => {
            const resolved = canonicalPath('/some/path', (p) => `${p}/canonical`);
            expect(resolved).toBe(resolve('/some/path/canonical'));
        });

        it('falls back to resolved absolute path when resolveExisting throws', () => {
            const resolved = canonicalPath('relative/path', () => {
                throw new Error('ENOENT');
            });
            expect(resolved).toBe(resolve('relative/path'));
        });

        it('resolves real symlinks on filesystem', () => {
            const root = mkdtempSync(join(tmpdir(), 'sourdaw-canonical-test-'));
            try {
                const targetDir = join(root, 'target');
                const linkDir = join(root, 'link');
                mkdirSync(targetDir);
                symlinkSync(targetDir, linkDir);

                const canonical = canonicalPath(linkDir, realpathSync);
                expect(canonical).toBe(realpathSync(targetDir));
            } finally {
                rmSync(root, { recursive: true, force: true });
            }
        });
    });
});
