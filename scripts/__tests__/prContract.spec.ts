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
import {
    assertObservableTestInstructions,
    narratingTestInstructionSegments,
    testInstructionsNarrateChecks,
    CHECK_NARRATION_TEST_INSTRUCTIONS_REFUSAL,
} from '../testInstructions.ts';
import {
    COMMAND_HEADS,
    CHECK_COMMANDS,
    CHECK_CONTEXT_CLAUSES,
    CHECK_CONTEXT_DETERMINERS,
    CHECK_CONTEXT_OBJECTS,
    CHECK_CONTEXT_PREPOSITIONS,
    CHECK_SCRIPT_FAMILIES,
    CHECK_RUN_NOUNS,
    CLOSED_CLASS_FUNCTION_WORDS,
    COVERAGE_VERDICT_VERBS,
    ENGLISH_WORD_HEADS,
    GATE_CHECK_STATUSES,
    MERGE_DAW_NOUNS,
    MERGE_TAIL_PREPOSITIONS,
    NOUN_PHRASE_DETERMINERS,
    STATUS_ADVERBS,
    STEP_VERB_HEADS,
    SUITE_OR_PIPELINE_VERDICT_VERBS,
    TEST_MODIFIED_NOUNS,
    TEST_SUBCOMMAND_HEADS,
    TEST_SUBCOMMAND_PREFIX_VALUE_OPTIONS,
    TEST_SUBCOMMAND_PREFIX_WORDS,
    PNPM_PREFIX_BOOLEAN_OPTIONS,
    PNPM_PREFIX_VALUE_OPTIONS,
} from '../testInstructionVocabulary.ts';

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
            'unsupported hidden v4 receipt',
            [
                'Delivery receipt for PR #2495.',
                '',
                '- Head: `3fc61d12acb110faba1a15e251268a1a7d09be9d`',
                `- Pull request body SHA-256: \`${'a'.repeat(64)}\``,
                '- Closing issue: #2406',
                '',
                '<!-- sourdaw-delivery-receipt:v4',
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

describe('product-scope test instructions', () => {
    // The gate's refusal, imported rather than copied: the exported literal is the single owner,
    // so rewording it reddens every pin in this file and in publishLane.spec.ts from one place.
    const REFUSAL = CHECK_NARRATION_TEST_INSTRUCTIONS_REFUSAL;
    // The refusal is the fixed sentence followed by the judged segments, so a verdict pin matches
    // the sentence as the message's prefix and the quoting pins below own the rest.
    const REFUSAL_PREFIX = new RegExp(`^${REFUSAL.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&')}`);

    /**
     * The full head inventory, spec-owned on purpose: dropping any head reddens the equality pin.
     * For a bare head the behavioral iteration reddens too — a second net. For a colon-bearing
     * head the equality pin is the only net: the dropped head's line still refuses, because the
     * slash/colon path rule classifies it as command material regardless.
     */
    const COMMAND_HEADS_UNDER_TEST = [
        'bash',
        'biome',
        'bun',
        'cargo',
        'cat',
        'cd',
        'cmake',
        'curl',
        'deno',
        'diff',
        'docker',
        'dotnet',
        'echo',
        'electron',
        'electron-builder',
        'env',
        'eslint',
        'find',
        'flutter',
        'format',
        'gh',
        'git',
        'go',
        'gradle',
        'grep',
        'guard',
        'head',
        'jest',
        'knip',
        'less',
        'lint',
        'ls',
        'make',
        'mvn',
        'node',
        'npm',
        'npx',
        'oxlint',
        'pip',
        'pnpm',
        'playwright',
        'prettier',
        'pytest',
        'python',
        'python3',
        'rg',
        'rustc',
        'sh',
        'sort',
        'tail',
        'tee',
        'test:barrel-mocks',
        'test:e2e',
        'test:run',
        'deps:validate',
        'tsx',
        'tsc',
        'typecheck',
        'uv',
        'vite',
        'vitest',
        'wasm:all',
        'wasm-bindgen',
        'wasm-pack',
        'wasm:verify',
        'wc',
        'which',
        'xargs',
        'yarn',
    ];

    it('pins the command-head inventory the narration gate classifies by', () => {
        expect([...COMMAND_HEADS]).toEqual(COMMAND_HEADS_UNDER_TEST);
    });

    it.each(COMMAND_HEADS_UNDER_TEST)('refuses the annotation-only inventory line for the %s head', (head) => {
        const line = `${head} run all (green)`;

        expect(testInstructionsNarrateChecks(line)).toBe(true);
        expect(refusal(() => assertObservableTestInstructions(line))).toMatch(REFUSAL_PREFIX);
    });

    /**
     * The check-only inventory, spec-owned on purpose: dropping any member reddens the equality pin
     * and that member's behavioral case below. Several members are also command heads, so a bare
     * command line would still refuse through the command rule without them.
     */
    const CHECK_COMMANDS_UNDER_TEST = [
        'deps:validate',
        'wasm:verify',
        'typecheck',
        'lint',
        'tsc',
        'eslint',
        'prettier',
        'oxlint',
        'biome',
        'knip',
        'jest',
        'pytest',
        'vitest',
    ];

    it('pins the check-only command inventory the narration gate refuses whatever prose rides beside', () => {
        expect([...CHECK_COMMANDS]).toEqual(CHECK_COMMANDS_UNDER_TEST);
    });

    it.each(CHECK_COMMANDS_UNDER_TEST)('refuses a prose-led step that mentions the %s check', (member) => {
        // The app step's cue words rescue the segment from the command rule, so only the
        // check-only inventory refuses the clause naming the member.
        const instructions = `Open the mixer and confirm the fader moves; checked with pnpm ${member}.`;

        expect(testInstructionsNarrateChecks(instructions)).toBe(true);
        const message = refusal(() => assertObservableTestInstructions(instructions));
        expect(message).toMatch(REFUSAL_PREFIX);
        expect(message).toContain(`"checked with pnpm ${member}"`);
    });

    /**
     * The suite-running heads, spec-owned on purpose: dropping any head reddens the equality pin and
     * that head's behavioral case below. Several heads are also command heads, so a bare `<head> test`
     * line would still refuse through the command rule without them.
     */
    const TEST_SUBCOMMAND_HEADS_UNDER_TEST = ['pnpm', 'npm', 'yarn', 'bun', 'cargo', 'go', 'make', 'playwright'];

    it('pins the heads whose test subcommand the narration gate refuses', () => {
        expect([...TEST_SUBCOMMAND_HEADS]).toEqual(TEST_SUBCOMMAND_HEADS_UNDER_TEST);
    });

    it.each(TEST_SUBCOMMAND_HEADS_UNDER_TEST)('refuses a prose-led step that runs the %s test suite', (head) => {
        // The cue word rescues the clause from the command rule, bare `test` names no suite, and no
        // check-only command rides beside, so only the head's test subcommand refuses it.
        const instructions = `Open the mixer and confirm the fader moves; verified with ${head} test.`;

        expect(testInstructionsNarrateChecks(instructions)).toBe(true);
        const message = refusal(() => assertObservableTestInstructions(instructions));
        expect(message).toMatch(REFUSAL_PREFIX);
        expect(message).toContain(`"verified with ${head} test"`);
    });

    /**
     * The runner words and value options a suite-running head may carry before `test`, spec-owned
     * on purpose: dropping any member reddens the equality pin and that member's case below. The
     * cue word rescues each clause from the command rule, so only the skip reaches the subcommand.
     */
    const TEST_SUBCOMMAND_PREFIX_WORDS_UNDER_TEST = ['run', '-r', '--recursive'];
    const TEST_SUBCOMMAND_PREFIX_VALUE_OPTIONS_UNDER_TEST = ['--filter', '-F'];

    const PNPM_PREFIX_BOOLEAN_OPTIONS_UNDER_TEST = [
        '-y',
        '--yes',
        '--ignore-workspace',
        '--no-progress',
        '--stream',
        '--aggregate-output',
        '--use-stderr',
        '-w',
        '--workspace-root',
        '--fail-if-no-match',
        '--include-workspace-root',
        '--no-include-workspace-root',
        '--sort',
        '--no-sort',
        '--reverse',
        '--parallel',
        '--color',
    ];
    const PNPM_PREFIX_VALUE_OPTIONS_UNDER_TEST = [
        '-C',
        '--dir',
        '--store-dir',
        '--state-dir',
        '--npmrc-auth-file',
        '--userconfig',
        '--workspace-packages',
        '--registry',
        '--config.registry',
        '--https-proxy',
        '--http-proxy',
        '--no-proxy',
        '--reporter',
        '--loglevel',
        '--filter-prod',
        '--test-pattern',
        '--changed-files-ignore-pattern',
        '--workspace-concurrency',
    ];

    it('pins the runner words and options the narration gate skips before a test subcommand', () => {
        expect([...TEST_SUBCOMMAND_PREFIX_WORDS]).toEqual(TEST_SUBCOMMAND_PREFIX_WORDS_UNDER_TEST);
        expect([...TEST_SUBCOMMAND_PREFIX_VALUE_OPTIONS]).toEqual(TEST_SUBCOMMAND_PREFIX_VALUE_OPTIONS_UNDER_TEST);
        expect([...PNPM_PREFIX_BOOLEAN_OPTIONS]).toEqual(PNPM_PREFIX_BOOLEAN_OPTIONS_UNDER_TEST);
        expect([...PNPM_PREFIX_VALUE_OPTIONS]).toEqual(PNPM_PREFIX_VALUE_OPTIONS_UNDER_TEST);
    });

    it.each(PNPM_PREFIX_BOOLEAN_OPTIONS_UNDER_TEST)('refuses pnpm test behind boolean global %s', (option) => {
        const instructions = `pnpm ${option} test and the mixer appears.`;
        expect(testInstructionsNarrateChecks(instructions), option).toBe(true);
        expect(refusal(() => assertObservableTestInstructions(instructions))).toMatch(REFUSAL_PREFIX);
    });

    it.each(PNPM_PREFIX_VALUE_OPTIONS_UNDER_TEST)('refuses pnpm test behind value global %s', (option) => {
        for (const spelled of [`${option} x`, `${option}=x`, `${option}="mixer view"`, `${option} "mixer view"`]) {
            const instructions = `pnpm ${spelled} test and the mixer appears.`;
            expect(testInstructionsNarrateChecks(instructions), instructions).toBe(true);
            expect(refusal(() => assertObservableTestInstructions(instructions))).toMatch(REFUSAL_PREFIX);
        }
    });

    it.each([
        'pnpm --reporter=silent test and the mixer appears.',
        'pnpm --color=never --reporter silent -r run test and the mixer appears.',
        'pnpm --filter x --reporter="silent mode" test and the mixer appears.',
    ])('refuses a test command behind mixed pnpm prefixes: %s', (instructions) => {
        expect(testInstructionsNarrateChecks(instructions)).toBe(true);
        expect(refusal(() => assertObservableTestInstructions(instructions))).toMatch(REFUSAL_PREFIX);
    });

    it.each([
        'pnpm --reporter=silent dev and confirm the fader moves.',
        'pnpm --color=never dev and confirm the fader moves.',
        'pnpm --reporter=silent the test tone and confirm the meter moves.',
        'Select the "test" clip and confirm the waveform appears.',
        'playwright open and confirm the page loads.',
    ])('preserves a reviewer step outside a test command: %s', (instructions) => {
        expect(testInstructionsNarrateChecks(instructions)).toBe(false);
        expect(() => assertObservableTestInstructions(instructions)).not.toThrow();
    });

    it.each(TEST_SUBCOMMAND_PREFIX_WORDS_UNDER_TEST)('refuses a test subcommand behind the %s runner word', (word) => {
        const instructions = `pnpm ${word} test and confirm the fader moves.`;

        expect(narratingTestInstructionSegments(instructions)).toEqual([
            `pnpm ${word} test and confirm the fader moves`,
        ]);
        expect(refusal(() => assertObservableTestInstructions(instructions))).toMatch(REFUSAL_PREFIX);
    });

    it.each(TEST_SUBCOMMAND_PREFIX_VALUE_OPTIONS_UNDER_TEST)(
        'refuses a test subcommand behind the %s option, its value spaced or joined by =',
        (option) => {
            for (const spelled of [`${option} x`, `${option}=x`]) {
                const instructions = `pnpm ${spelled} test and confirm the fader moves.`;

                expect(testInstructionsNarrateChecks(instructions)).toBe(true);
                expect(refusal(() => assertObservableTestInstructions(instructions))).toMatch(REFUSAL_PREFIX);
            }
        }
    );

    it.each(TEST_SUBCOMMAND_PREFIX_VALUE_OPTIONS_UNDER_TEST)(
        'refuses a test subcommand behind the %s option with quoted values',
        (option) => {
            for (const quote of ['"', "'", '`']) {
                for (const value of ['x', 'x y', '']) {
                    for (const separator of ['=', ' ']) {
                        const instructions = `pnpm ${option}${separator}${quote}${value}${quote} test and confirm the fader moves.`;

                        expect(testInstructionsNarrateChecks(instructions), instructions).toBe(true);
                    }
                }
            }
        }
    );

    it('keeps a quoted filter on an app launch and a quoted clip label as reviewer steps', () => {
        const launch = 'Launch the desktop app with pnpm --filter="mixer view" dev and confirm the fader moves.';
        const clip = 'Select the "test" clip and confirm the waveform appears.';

        expect(testInstructionsNarrateChecks(launch)).toBe(false);
        expect(testInstructionsNarrateChecks(clip)).toBe(false);
    });

    it.each([
        ['a run subcommand word', 'pnpm run test and confirm the fader moves.'],
        ['a spaced filter value', 'pnpm --filter x test and confirm the fader moves.'],
        ['a joined filter value', 'pnpm --filter=x test and confirm the fader moves.'],
        ['a recursive flag', 'pnpm -r test and confirm the fader moves.'],
        ['an npm run subcommand word', 'npm run test and confirm the fader moves.'],
        // Any order and number: the skip keeps walking until it meets `test` or anything else.
        ['several runner options in a row', 'pnpm --filter x -r run test and confirm the fader moves.'],
    ])('refuses a test subcommand behind %s beside app prose', (_label, instructions) => {
        expect(testInstructionsNarrateChecks(instructions)).toBe(true);
        expect(refusal(() => assertObservableTestInstructions(instructions))).toMatch(REFUSAL_PREFIX);
    });

    it('stops the runner-option skip at the first word that is not a runner word or option', () => {
        // 'the' ends the skip, so the `test` behind it is the audio a reviewer plays, not a suite.
        const step = 'pnpm run the test tone and confirm the meter moves.';

        expect(testInstructionsNarrateChecks(step)).toBe(false);
        expect(() => assertObservableTestInstructions(step)).not.toThrow();
    });

    /**
     * The check-script families, spec-owned on purpose, each beside one colon script of that family
     * that is not itself a check-only command: dropping any family reddens the equality pin and that
     * family's behavioral case below.
     */
    const CHECK_SCRIPT_FAMILIES_UNDER_TEST: [family: string, script: string][] = [
        ['test', 'test:coverage'],
        ['typecheck', 'typecheck:scripts'],
        ['lint', 'lint:fix'],
        ['cargo', 'cargo:clippy'],
    ];

    it('pins the check-script families the narration gate refuses whatever prose rides beside', () => {
        expect([...CHECK_SCRIPT_FAMILIES]).toEqual(CHECK_SCRIPT_FAMILIES_UNDER_TEST.map(([family]) => family));
    });

    it.each(CHECK_SCRIPT_FAMILIES_UNDER_TEST)(
        'refuses a prose-led step that names a %s family script (%s)',
        (_family, script) => {
            const instructions = `Open the mixer and confirm the fader moves; verified with pnpm ${script}.`;

            expect(testInstructionsNarrateChecks(instructions)).toBe(true);
            const message = refusal(() => assertObservableTestInstructions(instructions));
            expect(message).toMatch(REFUSAL_PREFIX);
            expect(message).toContain(`"verified with pnpm ${script}"`);
        }
    );

    /**
     * The command heads that double as English words, spec-owned on purpose: dropping any member
     * reddens the equality pins and that member's behavioral case below. The step verbs feed the
     * English-word inventory, so a step verb dropped from its own list reddens both.
     */
    const STEP_VERB_HEADS_UNDER_TEST = ['diff', 'echo', 'find', 'format', 'go', 'head', 'less', 'make', 'sort', 'tail'];
    const ENGLISH_WORD_HEADS_UNDER_TEST = [
        ...STEP_VERB_HEADS_UNDER_TEST,
        'node',
        'env',
        'which',
        'electron',
        'guard',
        'tee',
        'cat',
    ];

    it('pins the step-verb and English-word head inventories the narration gate reads as prose', () => {
        expect(STEP_VERB_HEADS).toEqual(STEP_VERB_HEADS_UNDER_TEST);
        expect([...ENGLISH_WORD_HEADS]).toEqual(ENGLISH_WORD_HEADS_UNDER_TEST);
    });

    it.each(ENGLISH_WORD_HEADS_UNDER_TEST)(
        'reads the unquoted %s head in a result sentence as prose and its quoted spelling as a command',
        (head) => {
            // Every word beside the head is annotation vocabulary, so only the English-word exemption
            // keeps the bare mention from launching the sentence; the quoted twin was typed as a command.
            const prose = `Play the clip. The ${head} is unchanged.`;
            const quoted = `Play the clip. The \`${head}\` is unchanged.`;

            expect(testInstructionsNarrateChecks(prose)).toBe(false);
            expect(() => assertObservableTestInstructions(prose)).not.toThrow();
            expect(narratingTestInstructionSegments(quoted)).toEqual([`The \`${head}\` is unchanged`]);
            expect(refusal(() => assertObservableTestInstructions(quoted))).toMatch(REFUSAL_PREFIX);
        }
    );

    /**
     * The closed-class function words whose presence behind an English-word lead shows English
     * syntax, spec-owned on purpose: dropping any member reddens the equality pin. The behavioral
     * case below leaves the member as the sentence's only word beside the head, so for a member the
     * annotation vocabulary also holds (`the`, `to`, `is`, …) only the function-word guard keeps the
     * lead from reading as a launch and dropping it reddens that case too; a member outside the
     * vocabulary (`into`, `sounds`, …) rescues its sentence as a prose word on its own, so the
     * equality pin is its net.
     */
    const CLOSED_CLASS_FUNCTION_WORDS_UNDER_TEST = [
        'a',
        'an',
        'the',
        'it',
        'its',
        'this',
        'that',
        'these',
        'those',
        'them',
        'to',
        'back',
        'by',
        'as',
        'at',
        'in',
        'into',
        'on',
        'onto',
        'off',
        'from',
        'with',
        'through',
        'over',
        'under',
        'up',
        'down',
        'out',
        'past',
        'around',
        'before',
        'after',
        'is',
        'are',
        'was',
        'were',
        'be',
        'stays',
        'remains',
        'should',
        'must',
        'will',
        'can',
        'sounds',
        'still',
    ];

    it('pins the closed-class function words that show English syntax behind an English-word lead', () => {
        expect([...CLOSED_CLASS_FUNCTION_WORDS]).toEqual(CLOSED_CLASS_FUNCTION_WORDS_UNDER_TEST);
    });

    it.each(CLOSED_CLASS_FUNCTION_WORDS_UNDER_TEST)(
        'reads an English-word lead followed by the function word %s as prose',
        (word) => {
            const sentence = `Press Play. Tail ${word}.`;

            expect(narratingTestInstructionSegments(sentence)).toEqual([]);
            expect(() => assertObservableTestInstructions(sentence)).not.toThrow();
        }
    );

    it.each([
        ['a make target named all', 'make all'],
        ['a make target named all with a result annotation', 'make all (green)'],
        ['a make target named both', 'make both'],
        ['a make target named each', 'make each'],
    ])('refuses %s: a quantifier behind a step verb is its bare argument, not English syntax', (_label, line) => {
        // `all`, `both`, and `each` are annotation vocabulary and no closed-class function word,
        // so the English-word lead stays launch material and the line narrates.
        expect(narratingTestInstructionSegments(line)).toEqual([line]);
        expect(refusal(() => assertObservableTestInstructions(line))).toMatch(REFUSAL_PREFIX);
    });

    it.each([
        // Letter-free positions and values are never command-shaped evidence, so the step verb
        // stays an English-word lead and the preposition behind it shows its sentence.
        ['a navigation step to a dotted bar position', 'Go to 1.1.1.'],
        ['a navigation step to a clock time', 'Go to 0:00.'],
        ['a locate step to a clock time', 'Head to 1:30.'],
        // English-word heads as the sentence's subject, followed by a copula or a pronoun.
        ['an effect named as the subject of a copula', 'Echo is still on.'],
        ['a tail named as the subject of a copula', 'Tail is unchanged.'],
        ['a step verb followed by a pronoun', 'Make it the same.'],
    ])('passes %s: a function word behind an English-word lead shows English syntax, not a launch', (_label, step) => {
        expect(narratingTestInstructionSegments(step)).toEqual([]);
        expect(() => assertObservableTestInstructions(step)).not.toThrow();
    });

    it.each([
        ['a Latin example abbreviation', 'Press Play. E.g. the meter moves.'],
        ['a lower-case Latin restatement abbreviation', 'Press Play. i.e. the meter moves.'],
        ['a nota bene opening the line', 'N.B. the fader stays at 0 dB.'],
    ])('passes %s: a dotted abbreviation ends no sentence', (_label, step) => {
        // Split at the abbreviation's dot, the stranded `E.g` reads as a filename launch on its
        // own; kept whole, its trailing dot leaves `E.g.` a prose word rather than an extension.
        expect(narratingTestInstructionSegments(step)).toEqual([]);
        expect(() => assertObservableTestInstructions(step)).not.toThrow();
    });

    it.each([
        ['a launch introduced by a Latin example abbreviation', 'E.g. pnpm dev', 'E.g. pnpm dev'],
        ['a launch introduced by a restatement abbreviation', 'Press Play. i.e. pnpm dev', 'i.e. pnpm dev'],
        ['an abbreviation behind a step-verb launch', 'make all, i.e. every module.', 'make all, i.e. every module'],
        [
            'an abbreviation behind a run-ending cue word',
            'Run pnpm dev and watch the output, i.e. clean.',
            'Run pnpm dev and watch the output, i.e. clean',
        ],
    ])('refuses %s: a dotted abbreviation neither rescues nor launches', (_label, instructions, segment) => {
        // A leading abbreviation strips like filler, exposing the launch behind it; elsewhere it
        // drops from the prose remainder and counts as no material behind a run-ending word.
        expect(narratingTestInstructionSegments(instructions)).toEqual([segment]);
        expect(refusal(() => assertObservableTestInstructions(instructions))).toMatch(REFUSAL_PREFIX);
    });

    it('still ends a sentence at a single letter, which carries no inner dot', () => {
        const instructions = 'Press A. pnpm dev.';

        expect(narratingTestInstructionSegments(instructions)).toEqual(['pnpm dev']);
        expect(refusal(() => assertObservableTestInstructions(instructions))).toMatch(REFUSAL_PREFIX);
    });

    it.each([
        [
            'double-asterisk emphasis behind an app step',
            'Open the mixer and confirm the fader moves. **pnpm lint** is clean.',
        ],
        ['single-asterisk emphasis', '*pnpm lint* is clean.'],
        ['underscore emphasis', '_pnpm lint_ is clean.'],
        ['strikethrough tildes', '~~pnpm lint~~ is clean.'],
    ])('refuses a check hidden in %s', (_label, instructions) => {
        // Markdown emphasis renders as the bare command, so its markers strip at token edges.
        expect(testInstructionsNarrateChecks(instructions)).toBe(true);
        expect(refusal(() => assertObservableTestInstructions(instructions))).toMatch(REFUSAL_PREFIX);
    });

    it.each([
        ['is', 'The suite is green.'],
        ['are', 'The suites are green.'],
        ['was', 'The suite was green.'],
        ['were', 'The suites were green.'],
        ['stays', 'The suite stays green.'],
        ['remains', 'The suite remains green.'],
        ['goes', 'The suite goes green.'],
        ['went', 'The suite went green.'],
        ['turns', 'The suite turns green.'],
        ['turned', 'The suite turned green.'],
    ])('refuses a suite reported through the status verb %s', (_verb, instructions) => {
        // Every word here is annotation vocabulary and no head rides beside, so only the
        // suite-status phrase refuses the sentence.
        expect(testInstructionsNarrateChecks(instructions)).toBe(true);
        expect(refusal(() => assertObservableTestInstructions(instructions))).toMatch(REFUSAL_PREFIX);
    });

    /**
     * The statuses that make `Gate` the repository's check, spec-owned on purpose: adding a status the
     * noise-gate device also carries reddens this pin and the device sentences below.
     */
    const GATE_CHECK_STATUSES_UNDER_TEST = ['green'];

    it('pins the statuses that make Gate the check rather than the noise-gate device', () => {
        expect(GATE_CHECK_STATUSES).toEqual(GATE_CHECK_STATUSES_UNDER_TEST);
    });

    it.each(GATE_CHECK_STATUSES_UNDER_TEST)('refuses the Gate check reported as %s', (status) => {
        // `Gate` is beyond the annotation vocabulary and rescues the command rule, so only the
        // check-name status phrase refuses the sentence.
        const instructions = `Gate is ${status}.`;

        expect(testInstructionsNarrateChecks(instructions)).toBe(true);
        expect(refusal(() => assertObservableTestInstructions(instructions))).toMatch(REFUSAL_PREFIX);
    });

    it.each([
        ['a bare Gate verdict', 'Gate is green on this head.', ['Gate is green on this head']],
        [
            'a Gate verdict behind the article',
            'The Gate is green on the latest push.',
            ['The Gate is green on the latest push'],
        ],
    ])(
        'refuses %s tied to a check context: the revision keeps it a status report',
        (_label, instructions, segments) => {
            expect(narratingTestInstructionSegments(instructions)).toEqual(segments);
            expect(refusal(() => assertObservableTestInstructions(instructions))).toMatch(REFUSAL_PREFIX);
        }
    );

    /** The nouns that make `Gate` the check anywhere, spec-owned on purpose: changing any member reddens the equality pin. */
    const CHECK_RUN_NOUNS_UNDER_TEST = ['check', 'job', 'jobs', 'workflow', 'workflows'];

    it('pins the nouns that make Gate the check wherever they sit behind it', () => {
        expect(CHECK_RUN_NOUNS).toEqual(CHECK_RUN_NOUNS_UNDER_TEST);
    });

    it.each([
        ['job', 'The Gate job passed.'],
        ['jobs', 'The Gate jobs passed.'],
        ['workflow', 'The Gate workflow passed.'],
        ['workflows', 'The Gate workflows passed.'],
    ])('refuses the Gate run named by the %s noun', (_noun, instructions) => {
        expect(testInstructionsNarrateChecks(instructions)).toBe(true);
        expect(refusal(() => assertObservableTestInstructions(instructions))).toMatch(REFUSAL_PREFIX);
    });

    it('passes the Gate check box, the Gate checkbox, and the Gate checking the sidechain', () => {
        // `check` anchors `Gate` as the check noun in every sentence shape, so the two step uses of
        // the compound are carved out by the match shape, not the noun list: the `check box` /
        // `checkbox` control behind `Gate`, and the verb `check(s)/checked` with a
        // determiner-marked object. Everything else behind `Gate check` refuses again.
        for (const step of [
            'Tick the Gate check box.',
            'Tick the Gate checkbox.',
            'Tick both Gate checkboxes.',
            'Let the Gate check the sidechain.',
            'Confirm the Gate checked the input once.',
        ]) {
            expect(narratingTestInstructionSegments(step)).toEqual([]);
            expect(() => assertObservableTestInstructions(step)).not.toThrow();
        }
    });

    it.each([
        ['a whole-sentence compound report', 'The Gate check passed.', ['The Gate check passed']],
        ['an emphasized compound report', '**Gate** check passed.', ['**Gate** check passed']],
        [
            'a compound report tied to a check context',
            'The Gate check passed on this head.',
            ['The Gate check passed on this head'],
        ],
        [
            'a compound status tied to a check context',
            'Confirm the Gate check stays green on the latest push.',
            ['Confirm the Gate check stays green on the latest push'],
        ],
        ['a whole-sentence compound status', 'The Gate check is green.', ['The Gate check is green']],
    ])(
        'refuses %s: the compound `Gate check` with a verdict or a status narrates the check',
        (_label, instructions, segments) => {
            expect(narratingTestInstructionSegments(instructions)).toEqual(segments);
            expect(refusal(() => assertObservableTestInstructions(instructions))).toMatch(REFUSAL_PREFIX);
        }
    );

    it.each([
        ['a state predicate', 'The Gate check is pending.', ['The Gate check is pending']],
        ['a past state predicate', 'The Gate check was skipped.', ['The Gate check was skipped']],
        ['an intransitive verdict', 'The Gate check succeeded.', ['The Gate check succeeded']],
        ['a timeout verdict', 'The Gate check timed out.', ['The Gate check timed out']],
        ['a cancellation verdict', 'The Gate check was cancelled.', ['The Gate check was cancelled']],
        ['an imperative lead', 'Make sure the Gate check passed.', ['Make sure the Gate check passed']],
        ['an imperative over a status', 'Confirm the Gate check stays green.', ['Confirm the Gate check stays green']],
        ['a trailing time adverbial', 'The Gate check passed this morning.', ['The Gate check passed this morning']],
        [
            'a trailing revision adverbial',
            'The Gate check passed on the newest head.',
            ['The Gate check passed on the newest head'],
        ],
        ['an upper-case verdict', 'The Gate check PASSED.', ['The Gate check PASSED']],
        ['a mixed-case status', 'The Gate check is Green.', ['The Gate check is Green']],
    ])(
        'refuses %s: the noun anchor holds in every sentence shape and letter case',
        (_label, instructions, segments) => {
            expect(narratingTestInstructionSegments(instructions)).toEqual(segments);
            expect(refusal(() => assertObservableTestInstructions(instructions))).toMatch(REFUSAL_PREFIX);
        }
    );

    it('refuses the device sentence the old noun list let publish: `The Gate check fails on quiet passages.`', () => {
        // Deliberate flip (#4822 rework): with `check` anchoring the compound in every shape, this
        // sentence reads as the check reporting a verdict, not the device failing on audio — the
        // noun reading no longer depends on the verb form. A device step keeps its verb shapes
        // (`the Gate fails to close`, `the Gate is failing to close`); only the bare compound
        // naming a check verdict flips.
        const instructions = 'The Gate check fails on quiet passages.';

        expect(narratingTestInstructionSegments(instructions)).toEqual(['The Gate check fails on quiet passages']);
        expect(refusal(() => assertObservableTestInstructions(instructions))).toMatch(REFUSAL_PREFIX);
    });

    /** The verdict verbs a suite or the pipeline reports with, spec-owned on purpose: changing any member reddens the equality pin. */
    const SUITE_OR_PIPELINE_VERDICT_VERBS_UNDER_TEST = [
        'validates',
        'validated',
        'passes',
        'passed',
        'fails',
        'failed',
    ];

    it('pins the verdict verbs a suite or the pipeline reports with', () => {
        expect(SUITE_OR_PIPELINE_VERDICT_VERBS).toEqual(SUITE_OR_PIPELINE_VERDICT_VERBS_UNDER_TEST);
    });

    it.each(SUITE_OR_PIPELINE_VERDICT_VERBS_UNDER_TEST)(
        'refuses a suite verdict %s tied to a check context',
        (verb) => {
            const instructions = `Confirm the suite ${verb} on this head.`;

            expect(narratingTestInstructionSegments(instructions)).toEqual([`Confirm the suite ${verb} on this head`]);
            expect(refusal(() => assertObservableTestInstructions(instructions))).toMatch(REFUSAL_PREFIX);
        }
    );

    it.each(SUITE_OR_PIPELINE_VERDICT_VERBS_UNDER_TEST)(
        'passes a suite verdict %s closing a step with no check context',
        (verb) => {
            const step = `Confirm the suite ${verb}.`;

            expect(narratingTestInstructionSegments(step)).toEqual([]);
            expect(() => assertObservableTestInstructions(step)).not.toThrow();
        }
    );

    /** The check-context prepositions, spec-owned on purpose: changing any member reddens the equality pin. */
    const CHECK_CONTEXT_PREPOSITIONS_UNDER_TEST = ['on', 'for', 'after'];

    it('pins the prepositions that tie a verdict to its check context', () => {
        expect(CHECK_CONTEXT_PREPOSITIONS).toEqual(CHECK_CONTEXT_PREPOSITIONS_UNDER_TEST);
    });

    it.each(CHECK_CONTEXT_PREPOSITIONS_UNDER_TEST)('refuses a Gate verdict tied to a head by %s', (preposition) => {
        const instructions = `Confirm Gate is green ${preposition} this head.`;

        expect(narratingTestInstructionSegments(instructions)).toEqual([
            `Confirm Gate is green ${preposition} this head`,
        ]);
        expect(refusal(() => assertObservableTestInstructions(instructions))).toMatch(REFUSAL_PREFIX);
    });

    /** The check-context determiners, spec-owned on purpose: changing any member reddens the equality pin. */
    const CHECK_CONTEXT_DETERMINERS_UNDER_TEST = ['this', 'the latest', 'the last', 'the current', 'the new'];

    it('pins the determiners that point a verdict at one revision', () => {
        expect(CHECK_CONTEXT_DETERMINERS).toEqual(CHECK_CONTEXT_DETERMINERS_UNDER_TEST);
    });

    it.each(CHECK_CONTEXT_DETERMINERS_UNDER_TEST)('refuses a Gate verdict on %s head', (determiner) => {
        const instructions = `Confirm Gate is green on ${determiner} head.`;

        expect(narratingTestInstructionSegments(instructions)).toEqual([`Confirm Gate is green on ${determiner} head`]);
        expect(refusal(() => assertObservableTestInstructions(instructions))).toMatch(REFUSAL_PREFIX);
    });

    /** The revisions only a check passes on, spec-owned on purpose: changing any member reddens the equality pin. */
    const CHECK_CONTEXT_OBJECTS_UNDER_TEST = ['head', 'push', 'commit', 'pull request', 'change', 'PR'];

    it('pins the revisions only a check passes on', () => {
        expect(CHECK_CONTEXT_OBJECTS).toEqual(CHECK_CONTEXT_OBJECTS_UNDER_TEST);
    });

    it.each(CHECK_CONTEXT_OBJECTS_UNDER_TEST)('refuses a Gate verdict on this %s', (object) => {
        const instructions = `Confirm Gate is green on this ${object}.`;

        expect(narratingTestInstructionSegments(instructions)).toEqual([`Confirm Gate is green on this ${object}`]);
        expect(refusal(() => assertObservableTestInstructions(instructions))).toMatch(REFUSAL_PREFIX);
    });

    it('passes a suite verdict tied to Main: the DAW main bus is no check context', () => {
        // `on main` stays out of the check-context tails: Main is the DAW's main bus, not the main
        // branch, so a verdict read against the bus keeps publishing (#4822).
        const step = 'The suite is green on Main.';

        expect(narratingTestInstructionSegments(step)).toEqual([]);
        expect(() => assertObservableTestInstructions(step)).not.toThrow();
    });

    /** The delivery clauses, spec-owned on purpose: changing any member reddens the equality pin. */
    const CHECK_CONTEXT_CLAUSES_UNDER_TEST = ['before merging'];

    it('pins the clauses that tie a verdict to delivery', () => {
        expect(CHECK_CONTEXT_CLAUSES).toEqual(CHECK_CONTEXT_CLAUSES_UNDER_TEST);
    });

    /** The determiners a merge object may open with, spec-owned on purpose: changing any member reddens the equality pin. */
    const NOUN_PHRASE_DETERMINERS_UNDER_TEST = [
        'the',
        'a',
        'an',
        'this',
        'that',
        'these',
        'those',
        'its',
        'his',
        'her',
        'their',
        'your',
    ];

    it('pins the determiners an English noun phrase opens with', () => {
        expect(NOUN_PHRASE_DETERMINERS).toEqual(NOUN_PHRASE_DETERMINERS_UNDER_TEST);
    });

    /** The prepositions that end a merge object, spec-owned on purpose: changing any member reddens the equality pin. */
    const MERGE_TAIL_PREPOSITIONS_UNDER_TEST = [
        'after',
        'at',
        'before',
        'by',
        'for',
        'from',
        'in',
        'into',
        'on',
        'onto',
        'through',
        'to',
        'with',
    ];

    it('pins the prepositions that end a merge object inside a delivery clause', () => {
        expect(MERGE_TAIL_PREPOSITIONS).toEqual(MERGE_TAIL_PREPOSITIONS_UNDER_TEST);
    });

    /** The DAW material a merge object may name, spec-owned on purpose: changing any member reddens the equality pin. */
    const MERGE_DAW_NOUNS_UNDER_TEST = [
        'bus',
        'buses',
        'clip',
        'clips',
        'stem',
        'stems',
        'take',
        'takes',
        'track',
        'tracks',
    ];

    it('pins the DAW material a merge object may name', () => {
        expect(MERGE_DAW_NOUNS).toEqual(MERGE_DAW_NOUNS_UNDER_TEST);
    });

    it.each(CHECK_CONTEXT_CLAUSES_UNDER_TEST)('refuses a Gate verdict tied to delivery by %s', (clause) => {
        const instructions = `Confirm Gate is green ${clause}.`;

        expect(narratingTestInstructionSegments(instructions)).toEqual([`Confirm Gate is green ${clause}`]);
        expect(refusal(() => assertObservableTestInstructions(instructions))).toMatch(REFUSAL_PREFIX);
    });

    it.each([
        ['the stems', 'Confirm the pipeline is clean before merging the stems.'],
        ['the buses', 'Confirm the pipeline is clean before merging the buses.'],
        ['the tracks', 'Confirm the pipeline is clean before merging the tracks.'],
        ['the clips', 'Confirm the pipeline is clean before merging the clips.'],
        ['the takes', 'Confirm the pipeline is clean before merging the takes.'],
        ['the vocal stems', 'Confirm the pipeline is clean before merging the vocal stems.'],
        ['the bass bus takes', 'Confirm the pipeline is clean before merging the bass bus takes.'],
        [
            'the stems into the master track',
            'Confirm the pipeline is clean before merging the stems into the master track.',
        ],
    ])('passes a pipeline reported clean before merging %s: the merge object names DAW material', (_noun, step) => {
        // The clause reads its merge object — the noun phrase directly behind `merging` — so audio
        // material there keeps it the step's own operation (#4822), and the object's prepositional
        // tail rides along without reading back into the object.
        expect(narratingTestInstructionSegments(step)).toEqual([]);
        expect(() => assertObservableTestInstructions(step)).not.toThrow();
    });

    it.each([
        ['the branch', 'The suite passed before merging the branch.'],
        ['the PR', 'The suite passed before merging the PR.'],
        ['anything', 'The suite passed before merging anything.'],
        ['again', 'The suite passed before merging again.'],
    ])('refuses a suite verdict before merging %s: the merge object names no DAW material', (_noun, instructions) => {
        expect(testInstructionsNarrateChecks(instructions)).toBe(true);
        expect(refusal(() => assertObservableTestInstructions(instructions))).toMatch(REFUSAL_PREFIX);
    });

    it.each([
        [
            'a DAW noun beyond the merge object',
            'The suite passed before merging this to the master track.',
            ['The suite passed before merging this to the master track'],
        ],
        [
            'a DAW noun inside the destination phrase',
            'The suite passed before merging the branch into the release track.',
            ['The suite passed before merging the branch into the release track'],
        ],
    ])(
        'refuses %s: a DAW noun later in the tail no longer rescues the merge object',
        (_label, instructions, segments) => {
            // The tail reads the merge object only — an optional determiner, then its words up to the
            // first tail preposition — so `master track` and `release track` riding behind `to`/`into`
            // stop rescuing a delivery clause whose object (`this`, `the branch`) is no DAW material.
            expect(narratingTestInstructionSegments(instructions)).toEqual(segments);
            expect(refusal(() => assertObservableTestInstructions(instructions))).toMatch(REFUSAL_PREFIX);
        }
    );

    it.each([
        [
            'a comma behind the clause',
            'The suite passed before merging, then open the app.',
            ['The suite passed before merging, then open the app'],
        ],
        [
            'a parenthesis behind the clause',
            'The suite passed before merging (then export the stems).',
            ['The suite passed before merging (then export the stems)'],
        ],
        [
            'an em dash behind the clause',
            'The suite passed before merging — then export the stems.',
            ['The suite passed before merging — then export the stems'],
        ],
        [
            'a comma behind the clause with DAW material after it',
            'The suite passed before merging, stems first.',
            ['The suite passed before merging, stems first'],
        ],
    ])(
        'refuses %s: a punctuation boundary directly behind `merging` is the bare delivery clause',
        (_label, instructions, segments) => {
            // The object reader only engages across whitespace directly behind `merging`, so a comma,
            // parenthesis, or dash there means no object was read and the clause counts as the bare
            // delivery it is: the segment refuses whatever instruction rides behind the boundary,
            // exactly like a bare `before merging.` — the verdict may not flip on punctuation alone.
            expect(narratingTestInstructionSegments(instructions)).toEqual(segments);
            expect(refusal(() => assertObservableTestInstructions(instructions))).toMatch(REFUSAL_PREFIX);
        }
    );

    it('passes a punctuation boundary behind a merge object that read DAW material', () => {
        // The boundary rule covers punctuation directly behind `merging`, where no object was read.
        // Here the object reader already read `the stems`, so the clause stays the step's own merge
        // and the instruction behind the comma does not deliver it.
        const step = 'Confirm the pipeline is clean before merging the stems, then bounce the mix.';

        expect(narratingTestInstructionSegments(step)).toEqual([]);
        expect(() => assertObservableTestInstructions(step)).not.toThrow();
    });

    it.each([
        'Gate is green.',
        'Gate is still green.',
        'The suite is green.',
        'The suite passed.',
        'pipeline validates the current head',
        'Gate is green on this head.',
        'The Gate is green on the latest push.',
        'Confirm Gate is green on the latest push.',
        'Make sure the suite passed before merging.',
        'The pipeline passed for this pull request.',
        'The suite passed after the latest push.',
        'The suite passed after the last push.',
        'Gate stays green on the new commit.',
        'Confirm Gate is green for this PR.',
    ])('refuses %s: a whole-sentence report or a verdict tied to a check context', (instructions) => {
        expect(narratingTestInstructionSegments(instructions)).not.toEqual([]);
        expect(refusal(() => assertObservableTestInstructions(instructions))).toMatch(REFUSAL_PREFIX);
    });

    it.each([
        ['a whole-sentence report closed by other punctuation', 'Gate is green!', ['Gate is green!']],
        ['a whole-sentence report with a trailing adverb', 'Gate is green again.', ['Gate is green again']],
        [
            'a suite report with a trailing adverb after a step',
            'Press Play. The suite is green again.',
            ['The suite is green again'],
        ],
        [
            'a check context with a run of whitespace inside a phrase',
            'Confirm Gate is green for the  latest push.',
            ['Confirm Gate is green for the  latest push'],
        ],
    ])('refuses %s: the report shape holds beyond a bare full stop', (_label, instructions, segments) => {
        expect(narratingTestInstructionSegments(instructions)).toEqual(segments);
        expect(refusal(() => assertObservableTestInstructions(instructions))).toMatch(REFUSAL_PREFIX);
    });

    it.each([
        'The Gate turns green when the kick hits.',
        'Lower the threshold until the Gate turns green.',
        'Press Play and confirm the Noise Gate is green.',
        'Bypass the plugin and confirm the pipeline is clean.',
        'Load the Proof suite. The suite passes audio once bypass is off.',
        'Confirm the Levain suite passes.',
        'Play the loop and confirm the Gate is green while the signal is above the threshold.',
        'Confirm Gate is green.',
    ])('passes %s: a verdict inside a step with no check context is no status report', (step) => {
        expect(narratingTestInstructionSegments(step)).toEqual([]);
        expect(() => assertObservableTestInstructions(step)).not.toThrow();
    });

    /** The verdicts that end the existing-test DAW-noun exemption, spec-owned on purpose: changing any member reddens the equality pin. */
    const COVERAGE_VERDICT_VERBS_UNDER_TEST = [
        'passes',
        'passed',
        'passing',
        'fails',
        'failed',
        'failing',
        'covers',
        'covered',
    ];

    it('pins the verdict verbs that end the existing-test DAW-noun exemption', () => {
        expect(COVERAGE_VERDICT_VERBS).toEqual(COVERAGE_VERDICT_VERBS_UNDER_TEST);
    });

    it.each(COVERAGE_VERDICT_VERBS_UNDER_TEST)('refuses an existing test project followed by %s', (verb) => {
        const instructions = `The existing test project ${verb} this.`;

        expect(narratingTestInstructionSegments(instructions)).toEqual([`The existing test project ${verb} this`]);
        expect(refusal(() => assertObservableTestInstructions(instructions))).toMatch(REFUSAL_PREFIX);
    });

    it.each([
        [
            'an existing test clip still passing',
            'The existing test clip is still passing.',
            ['The existing test clip is still passing'],
        ],
        [
            'an existing test clip still failing',
            'The existing test clip is still failing.',
            ['The existing test clip is still failing'],
        ],
        [
            'an existing test track that still passes',
            'The existing test track still passes.',
            ['The existing test track still passes'],
        ],
        [
            'an existing test project that already passes',
            'The existing test project already passes.',
            ['The existing test project already passes'],
        ],
        [
            'an existing test clip rerun until it passes',
            'Rerun the existing test clip and confirm it still passes.',
            ['Rerun the existing test clip and confirm it still passes'],
        ],
        [
            'an existing test fixture',
            'The existing test fixture covers this.',
            ['The existing test fixture covers this'],
        ],
    ])('refuses %s: a status report or a verdict names coverage', (_label, instructions, segments) => {
        expect(narratingTestInstructionSegments(instructions)).toEqual(segments);
        expect(refusal(() => assertObservableTestInstructions(instructions))).toMatch(REFUSAL_PREFIX);
    });

    it.each([
        [
            'the Gate green mid-step',
            'Play the loop and confirm the Gate is green while the signal is above the threshold.',
        ],
        [
            'the Gate turning green as it opens',
            'Add a Noise Gate to the drum bus. Hit the pad and confirm the Gate turns green when it opens.',
        ],
        ['the Gate going green and red', 'Confirm the Gate goes green on each hit and red between them.'],
        ['the Gate left to run', 'Let the Gate run for a bar and confirm it closes on the tail.'],
        [
            'a mastering suite passing audio',
            'Load the Proof mastering suite on the master and confirm the suite passes audio.',
        ],
        [
            'a mastering suite clean with its limiter bypassed',
            'Confirm the mastering suite is clean with the limiter bypassed.',
        ],
        ['a MIDI suite passing MIDI', 'Load the Levain suite and confirm the suite is passing MIDI to the sampler.'],
        ['a suite passing the test tone', 'Insert Proof and confirm the suite passes the test tone unclipped.'],
        [
            'an audio pipeline clean at the loop point',
            'Confirm the audio pipeline is clean with no clicks at the loop point.',
        ],
        [
            'a render pipeline passing the mix',
            'Play the mix and confirm the render pipeline passes the full mix without dropouts.',
        ],
        ['a fixture project', 'Open the fixture project and confirm it loads.'],
        ['a demo fixture song', 'Load the demo fixture song from Help and confirm the tracks appear.'],
        ['a test tone still passing through the gate', 'Press Play. The test tone is still passing through the gate.'],
    ])('passes %s: DAW words mid-step are no status report', (_label, step) => {
        expect(narratingTestInstructionSegments(step)).toEqual([]);
        expect(() => assertObservableTestInstructions(step)).not.toThrow();
    });

    it.each([
        ['passing audio', 'Confirm the Gate is passing audio.'],
        ['passing signal', 'Play the loop and confirm the Gate is passing signal above the threshold.'],
        ['failing to close', 'Hit the pad hard and confirm the Gate is failing to close on the tail.'],
        ['clean of chatter', 'Lower the threshold and confirm the Gate is clean with no chatter.'],
        ['red on its meter', 'Confirm the Gate is red while signal passes.'],
        ['running before the compressor', 'Confirm the Gate runs before the compressor.'],
        ['checking the sidechain', 'Confirm the Gate checks the sidechain input.'],
        // Deliberately published (#4822): `Gate is red.` reads either way — the device red on its
        // meter, or a non-green Gate report — and no wording separates the two.
        ['red on its meter', 'Gate is red.'],
    ])('passes the noise-gate device %s: only green or a check noun makes Gate the check', (_label, step) => {
        expect(narratingTestInstructionSegments(step)).toEqual([]);
        expect(() => assertObservableTestInstructions(step)).not.toThrow();
    });

    it('refuses the whole-sentence Gate report that closes a device step: the pinned trade-off of `Gate is green.`', () => {
        // The closing report is word-for-word a Gate status report, and no reviewer-facing
        // distinction from `Gate is green.` exists cheaply, so it refuses even as a device result
        // (#4822); a reviewer may decide otherwise someday.
        const instructions = 'Add a Noise Gate to the kick. Press Play. The Gate turns green.';

        expect(narratingTestInstructionSegments(instructions)).toEqual(['The Gate turns green']);
        expect(refusal(() => assertObservableTestInstructions(instructions))).toMatch(REFUSAL_PREFIX);
    });

    it.each([
        ['passes', 'The suite passes.'],
        ['passed', 'The suite passed on this head.'],
        ['failed', 'The suites failed.'],
    ])('refuses a suite reporting the verdict %s', (_verb, instructions) => {
        expect(testInstructionsNarrateChecks(instructions)).toBe(true);
        expect(refusal(() => assertObservableTestInstructions(instructions))).toMatch(REFUSAL_PREFIX);
    });

    it.each([
        ['a spaced fixture', 'The existing test project fixture covers this.'],
        ['a fixture that passes', 'The existing test track fixture already passes.'],
        ['a hyphenated fixture', 'The existing test-project fixture covers this.'],
    ])('refuses %s: a test fixture names coverage whatever it holds', (_label, instructions) => {
        expect(testInstructionsNarrateChecks(instructions)).toBe(true);
        expect(refusal(() => assertObservableTestInstructions(instructions))).toMatch(REFUSAL_PREFIX);
    });

    it.each([
        ['a bare test fixture', 'Covered by the test fixture.', ['Covered by the test fixture']],
        [
            'a spaced test project fixture',
            'Covered by the test project fixture.',
            ['Covered by the test project fixture'],
        ],
        [
            'hyphenated test-project fixtures',
            'Covered by the test-project fixtures.',
            ['Covered by the test-project fixtures'],
        ],
    ])(
        'refuses %s: the test-fixture form alone names coverage, with no existing test or verdict',
        (_label, instructions, segments) => {
            expect(narratingTestInstructionSegments(instructions)).toEqual(segments);
            expect(refusal(() => assertObservableTestInstructions(instructions))).toMatch(REFUSAL_PREFIX);
        }
    );

    it('passes a DAW project opened from a test fixture: the fixture boundary stops before a DAW noun', () => {
        // `test fixture` modifying a DAW noun is something a reviewer opens (#4822), like `the
        // fixture project`; the bare form and a non-DAW follower stay coverage.
        const step = 'Open the test fixture project and press Play.';

        expect(narratingTestInstructionSegments(step)).toEqual([]);
        expect(() => assertObservableTestInstructions(step)).not.toThrow();
    });

    it('refuses a test fixture followed by no DAW noun: the boundary keeps the coverage reading', () => {
        const instructions = 'The test fixture file covers this.';

        expect(narratingTestInstructionSegments(instructions)).toEqual(['The test fixture file covers this']);
        expect(refusal(() => assertObservableTestInstructions(instructions))).toMatch(REFUSAL_PREFIX);
    });

    it.each(COVERAGE_VERDICT_VERBS_UNDER_TEST)(
        'refuses a test fixture project followed by %s: the verdict ends the DAW-noun exemption',
        (verb) => {
            const instructions = `The test fixture project ${verb} this.`;

            expect(narratingTestInstructionSegments(instructions)).toEqual([`The test fixture project ${verb} this`]);
            expect(refusal(() => assertObservableTestInstructions(instructions))).toMatch(REFUSAL_PREFIX);
        }
    );

    it.each([
        [
            'a spaced DAW-noun fixture that passes',
            'The test fixture project still passes.',
            ['The test fixture project still passes'],
        ],
        [
            'a DAW-noun fixture covering the flow',
            'The test fixture track covers this.',
            ['The test fixture track covers this'],
        ],
    ])('refuses %s: a verdict behind a DAW-noun fixture names coverage', (_label, instructions, segments) => {
        expect(narratingTestInstructionSegments(instructions)).toEqual(segments);
        expect(refusal(() => assertObservableTestInstructions(instructions))).toMatch(REFUSAL_PREFIX);
    });

    it('passes a DAW-noun fixture step with no verdict: the exemption holds until a coverage verb follows', () => {
        const step = 'The test fixture track plays a C major chord.';

        expect(narratingTestInstructionSegments(step)).toEqual([]);
        expect(() => assertObservableTestInstructions(step)).not.toThrow();
    });

    it.each([
        ['validates', 'pipeline validates the current head'],
        ['validated', 'The pipeline validated this change.'],
        ['passes', 'The pipeline passes this change.'],
        ['passed', 'The pipeline passed this change.'],
        ['fails', 'The pipeline fails this change.'],
        ['failed', 'The pipeline failed this change.'],
    ])('refuses a pipeline reporting the verdict %s', (_verb, instructions) => {
        expect(testInstructionsNarrateChecks(instructions)).toBe(true);
        expect(refusal(() => assertObservableTestInstructions(instructions))).toMatch(REFUSAL_PREFIX);
    });

    /** The adverbs a status phrase may carry, spec-owned on purpose: dropping any member reddens the equality pin. */
    const STATUS_ADVERBS_UNDER_TEST = ['still', 'now', 'already', 'again'];

    it('pins the adverbs a status phrase may carry between its linking verb and its status', () => {
        expect(STATUS_ADVERBS).toEqual(STATUS_ADVERBS_UNDER_TEST);
    });

    it.each(STATUS_ADVERBS_UNDER_TEST)('refuses the Gate check reported through the adverb %s', (adverb) => {
        const instructions = `Gate is ${adverb} green.`;

        expect(narratingTestInstructionSegments(instructions)).toEqual([`Gate is ${adverb} green`]);
        expect(refusal(() => assertObservableTestInstructions(instructions))).toMatch(REFUSAL_PREFIX);
    });

    it.each([
        ['the Gate check with still', 'Gate is still green.', 'Gate is still green'],
        ['the Gate check with already', 'Gate was already green.', 'Gate was already green'],
        ['a suite with still', 'The suite is still green.', 'The suite is still green'],
        ['the pipeline with now', 'The pipeline is now green.', 'The pipeline is now green'],
    ])(
        'refuses %s: one adverb between the linking verb and the status keeps the status phrase',
        (_label, instructions, segment) => {
            expect(narratingTestInstructionSegments(instructions)).toEqual([segment]);
            expect(refusal(() => assertObservableTestInstructions(instructions))).toMatch(REFUSAL_PREFIX);
        }
    );

    it.each([
        ['a bold check name', '**Gate** is green.', '**Gate** is green'],
        ['a backticked check name', '`Gate` is green.', '`Gate` is green'],
        ['an underscored check name', '_Gate_ is green.', '_Gate_ is green'],
        ['a bold status', 'Gate is **green**.', 'Gate is **green**'],
        ['a bold suite', 'The **suite** is green.', 'The **suite** is green'],
        ['a bold pipeline verdict', 'The **pipeline** passed.', 'The **pipeline** passed'],
    ])('refuses %s: emphasis and backticks never hide a multi-word check report', (_label, instructions, segment) => {
        expect(narratingTestInstructionSegments(instructions)).toEqual([segment]);
        expect(refusal(() => assertObservableTestInstructions(instructions))).toMatch(REFUSAL_PREFIX);
    });

    it.each([
        ['the noise-gate device passing signal', 'Gate passes signal below the threshold.'],
        ['a bold noise-gate device added to a track', 'Add a **Gate** to track 1 and confirm it closes.'],
    ])('passes %s: emphasis removal leaves the DAW device a device', (_label, step) => {
        expect(narratingTestInstructionSegments(step)).toEqual([]);
        expect(() => assertObservableTestInstructions(step)).not.toThrow();
    });

    it.each([
        ['a diff reported clean', 'Diff is clean.', 'Diff is clean'],
        ['a format run reported clean', 'Format is clean.', 'Format is clean'],
        ['a diff reported green', 'Diff is green.', 'Diff is green'],
    ])(
        'refuses %s: a copula carrying only a check verdict keeps the English-word lead a launch',
        (_label, instructions, segment) => {
            expect(narratingTestInstructionSegments(instructions)).toEqual([segment]);
            expect(refusal(() => assertObservableTestInstructions(instructions))).toMatch(REFUSAL_PREFIX);
        }
    );

    it.each([
        ['a tail reported unchanged', 'Tail is unchanged.'],
        ['an echo effect still on', 'Echo is still on.'],
        ['a diff reported empty', 'Diff is empty.'],
    ])('passes %s: a copula followed by anything but a check verdict is a sentence', (_label, step) => {
        expect(narratingTestInstructionSegments(step)).toEqual([]);
        expect(() => assertObservableTestInstructions(step)).not.toThrow();
    });

    /**
     * The DAW nouns a singular `test` may modify, spec-owned on purpose: dropping any member
     * reddens the equality pin, and that member's case below then reads `existing test` as coverage.
     */
    const TEST_MODIFIED_NOUNS_UNDER_TEST = [
        'project',
        'session',
        'song',
        'track',
        'clip',
        'take',
        'tone',
        'signal',
        'recording',
        'mix',
        'sample',
    ];

    it('pins the DAW nouns a singular test may modify', () => {
        expect(TEST_MODIFIED_NOUNS).toEqual(TEST_MODIFIED_NOUNS_UNDER_TEST);
    });

    it.each(TEST_MODIFIED_NOUNS_UNDER_TEST)('passes an existing test %s a reviewer opens', (noun) => {
        const step = `Open an existing test ${noun} and confirm it loads.`;

        expect(narratingTestInstructionSegments(step)).toEqual([]);
        expect(() => assertObservableTestInstructions(step)).not.toThrow();
    });

    it.each([
        ['coverage claimed by the existing test', 'The existing test covers this case.'],
        ['a rerun of the existing test', 'Rerun the existing test and confirm it passes.'],
        ['the existing test reported passing', 'The existing test still passes.'],
        ['coverage claimed by an existing test', 'An existing test covers it.'],
    ])('refuses %s: a singular existing test modifying no DAW noun names coverage', (_label, instructions) => {
        expect(narratingTestInstructionSegments(instructions)).toEqual([instructions.slice(0, -1)]);
        expect(refusal(() => assertObservableTestInstructions(instructions))).toMatch(REFUSAL_PREFIX);
    });

    it.each([
        ['an existing test project', 'Open an existing test project and confirm it loads.'],
        ['an existing test session', 'Load an existing test session and confirm it plays.'],
    ])('passes %s: a singular existing test modifying a DAW noun is something a reviewer opens', (_label, step) => {
        expect(narratingTestInstructionSegments(step)).toEqual([]);
        expect(() => assertObservableTestInstructions(step)).not.toThrow();
    });

    it('refuses a pure command list', () => {
        const list = ['- `pnpm test:run scripts/__tests__/x.spec.ts` (140 passed)', '- `pnpm typecheck` (clean)'].join(
            '\n'
        );

        expect(testInstructionsNarrateChecks(list)).toBe(true);
        expect(refusal(() => assertObservableTestInstructions(list))).toMatch(REFUSAL_PREFIX);
    });

    it('refuses an inventory whose lead is an ordinary shell-tool sweep', () => {
        // The head inventory is the un-gating boundary: an unlisted tool word lands as prose and
        // rescues its own line, laundering the whole inventory behind it.
        const sweep = "- grep -rn 'handleClip' src/modules/ (ok)\n- pnpm typecheck (clean)";

        expect(testInstructionsNarrateChecks(sweep)).toBe(true);
        expect(refusal(() => assertObservableTestInstructions(sweep))).toMatch(REFUSAL_PREFIX);
    });

    it('refuses one semicolon-joined line of commands', () => {
        const line = 'pnpm test:run src/x.spec.ts; pnpm typecheck; pnpm lint';

        expect(testInstructionsNarrateChecks(line)).toBe(true);
        expect(refusal(() => assertObservableTestInstructions(line))).toMatch(REFUSAL_PREFIX);
    });

    it('refuses numbered lines whose commands ride in backticks behind a filler word', () => {
        // "Run" is filler and the backtick span is the classified content, so `1. Run `pnpm …``
        // is narration like the bare command would be — the markers never rescue it.
        const steps = ['1. Run `pnpm test:run x`', '2. Run `pnpm typecheck`'].join('\n');

        expect(testInstructionsNarrateChecks(steps)).toBe(true);
        expect(refusal(() => assertObservableTestInstructions(steps))).toMatch(REFUSAL_PREFIX);
    });

    it('refuses filler-led segments alongside command-led ones', () => {
        const mixed = ['- `pnpm lint` (clean)', '- same for pnpm typecheck:test (OK)'].join('\n');

        expect(testInstructionsNarrateChecks(mixed)).toBe(true);
        expect(refusal(() => assertObservableTestInstructions(mixed))).toMatch(REFUSAL_PREFIX);
    });

    it.each([
        ['a bare tool head with a colon', 'vitest: run every suite'],
        ['a bare compiler head', 'tsc --noEmit'],
        ['a tool head with a conjunction', 'lint + format the touched modules'],
        ['a guard invocation', 'guard --profile focused -- pnpm test:run scripts/x.spec.ts'],
        // Deliberately redundant: the subcommand slot drops './scripts/seed' as the token at
        // index 1 behind 'node', and the slash rule drops it as a command token either way, so
        // no single-rule deletion reddens this fixture.
        ['a launch of an extension-less path', 'node ./scripts/seed'],
    ])('refuses %s as the only content', (_label, instructions) => {
        expect(testInstructionsNarrateChecks(instructions)).toBe(true);
        expect(refusal(() => assertObservableTestInstructions(instructions))).toMatch(REFUSAL_PREFIX);
    });

    it('refuses a prose-position slash token only through the path rule', () => {
        // Outside any argument run, 'web/console' survives into the remainder as a plain word
        // unless the slash rule drops it — deleting that rule turns it into a rescuing noun and
        // reddens this fixture.
        const line = 'the web/console spec and pnpm lint (clean)';

        expect(testInstructionsNarrateChecks(line)).toBe(true);
        expect(refusal(() => assertObservableTestInstructions(line))).toMatch(REFUSAL_PREFIX);
    });

    it.each([
        ['a package-manager exec chain', 'pnpm exec cargo build'],
        ['an exec chain seeding through a script', 'pnpm exec tsx scripts/seed.ts seed-project'],
        ['a commit message quoted in single quotes', "git commit -m 'add the drag handle'"],
        ['a commit message quoted in double quotes', 'git commit -m "add the drag handle"'],
    ])('refuses %s', (_label, instructions) => {
        // A head inside the argument run is command material the run continues through, and prose
        // quoted inside the run drops with the run in every shell quote kind — neither can rescue
        // the launch it belongs to.
        expect(testInstructionsNarrateChecks(instructions)).toBe(true);
        expect(refusal(() => assertObservableTestInstructions(instructions))).toMatch(REFUSAL_PREFIX);
    });

    it.each([
        ['a python one-liner with a quoted semicolon', 'python -c "import json; print(1)"'],
        ['a commit message carrying a quoted semicolon', 'git commit -m "fix the handle; add tests"'],
        ['a node one-liner with a single-quoted semicolon', "node -e 'process.exit(1); console.log(2)'"],
    ])('refuses %s', (_label, instructions) => {
        // The segment split separates only on '.'/';' outside a quoted span — all three quote
        // kinds — so a separator inside the quoted argument cannot manufacture a launch-less
        // fragment whose stray words rescue the line. The double-quoted pair and the single-quoted
        // node shape each redden the deletion of their own quote kind's tracking in
        // splitOutsideQuotedSpans.
        expect(testInstructionsNarrateChecks(instructions)).toBe(true);
        expect(refusal(() => assertObservableTestInstructions(instructions))).toMatch(REFUSAL_PREFIX);
    });

    it('keeps a single-quoted argument after whitespace one segment', () => {
        const instructions = "python -c 'import json; print(1)'";

        expect(narratingTestInstructionSegments(instructions)).toEqual([instructions]);
    });

    it('keeps a single-quoted argument open across an in-word apostrophe and a sentence separator', () => {
        // An in-word apostrophe never closes the open single-quoted span, so the '. ' inside the
        // quoted argument cannot split off a prose sentence that would rescue the launch.
        const instructions = "echo 'the track's fader stays at -12 dB. Open the mixer and check.'";

        expect(narratingTestInstructionSegments(instructions)).toEqual([instructions]);
        expect(refusal(() => assertObservableTestInstructions(instructions))).toMatch(REFUSAL_PREFIX);
    });

    it.each([
        [
            'a possessive before a launch sentence',
            "Open the mixer and confirm the track's fader moves. pnpm dev. Press Stop.",
            'pnpm dev',
        ],
        [
            'a contraction before a launch sentence',
            "Drag the clip; it doesn't snap. pnpm format on every touched file (clean, staged). Press Play.",
            'pnpm format on every touched file (clean, staged)',
        ],
    ])('splits the sentences behind %s', (_label, instructions, judged) => {
        // An apostrophe between two letters is part of its word, not an opening quote, so the
        // sentences behind it split and the launch sentence is judged on its own.
        expect(narratingTestInstructionSegments(instructions)).toEqual([judged]);
        expect(refusal(() => assertObservableTestInstructions(instructions))).toMatch(REFUSAL_PREFIX);
    });

    it('quotes the check line behind a possessive, not the app step before it', () => {
        const instructions =
            "Assign two armed audio tracks different inputs, enable On or Auto monitoring, then record: each track's " +
            'monitor and capture now come from its own endpoint. Turning monitoring off for one track leaves the ' +
            'other monitoring. Covered by pnpm test:run src/modules/AudioEngine/__tests__/recording.spec.ts.';

        const message = refusal(() => assertObservableTestInstructions(instructions));
        expect(message).toMatch(REFUSAL_PREFIX);
        expect(message).toContain('Covered by pnpm test:run');
        expect(message).not.toContain('Assign two armed');
    });

    it('quotes the check sentence behind a plural possessive, not the app step before it', () => {
        const instructions = "Trim the clips' ends. Covered by pnpm test:run x.spec.ts.";

        const message = refusal(() => assertObservableTestInstructions(instructions));
        expect(message).toMatch(REFUSAL_PREFIX);
        expect(message).toContain('Covered by pnpm test:run x.spec.ts');
        expect(message).not.toContain('Trim the clips');
    });

    it('judges the launch sentence behind a plural possessive on its own', () => {
        // An apostrophe directly after a letter ends its word, so it opens no quoted span that
        // would hold the rest of the line open against the sentence split.
        const instructions = "Solo both tracks' sends. Then run pnpm dev.";

        expect(narratingTestInstructionSegments(instructions)).toEqual(['Then run pnpm dev']);
        expect(refusal(() => assertObservableTestInstructions(instructions))).toMatch(REFUSAL_PREFIX);
    });

    it('passes a step carrying a plural possessive', () => {
        const step = "Solo both tracks' sends and confirm the meters move.";

        expect(testInstructionsNarrateChecks(step)).toBe(false);
        expect(() => assertObservableTestInstructions(step)).not.toThrow();
    });

    it('passes a step whose possessive and contraction sit on either side of a separator', () => {
        const step = "Open the mixer and confirm the track's fader moves; the meter doesn't clip.";

        expect(testInstructionsNarrateChecks(step)).toBe(false);
        expect(() => assertObservableTestInstructions(step)).not.toThrow();
    });

    it.each([
        // A quote directly after a digit ends its word like one after a letter: an inch mark opens
        // no span that would hold the launch sentence behind it inside the step.
        ['an inch mark after a digit', 'Nudge the clip 12" to the right. Then run pnpm dev.'],
        // Only an apostrophe is ever part of a word: a backtick between two letters still closes
        // its span, so a plural code name cannot hold the rest of its line open.
        ['a plural code name', 'Solo both `Track`s. Then run pnpm dev.'],
        // An in-word apostrophe needs a letter or digit on both sides: a closing quote after a
        // letter and before the separator closes its span, and so does a quote opening a word.
        ['a quoted command name closing before the separator', "Click 'Cut Clip'. Then run pnpm dev."],
        ['a quote opening a word inside an open span', "Rename the clip to 'Take 'Two. Then run pnpm dev."],
    ])('judges the launch sentence behind %s on its own', (_label, instructions) => {
        expect(narratingTestInstructionSegments(instructions)).toEqual(['Then run pnpm dev']);
        expect(refusal(() => assertObservableTestInstructions(instructions))).toMatch(REFUSAL_PREFIX);
    });

    it('passes a launch possessive whose quote pairs with no later plural possessive', () => {
        // A quote directly after a letter opens no span in the quoted-span patterns either, so the
        // apostrophe of `dev's` cannot pair with the one after `tracks` and hide the observation
        // between them.
        const step = "pnpm dev's mixer shows both tracks' meters.";

        expect(testInstructionsNarrateChecks(step)).toBe(false);
        expect(() => assertObservableTestInstructions(step)).not.toThrow();
    });

    it('refuses a single-quoted leading launch carrying a possessive', () => {
        // The leading-span pattern reads an in-word apostrophe as part of the quoted launch, so
        // the launch's words never strand behind a span cut short at the possessive.
        const launch = "'echo the track's level'";

        expect(testInstructionsNarrateChecks(launch)).toBe(true);
        expect(refusal(() => assertObservableTestInstructions(launch))).toMatch(REFUSAL_PREFIX);
    });

    it.each([
        // An unterminated quote is no span, and a span never closes at an in-word apostrophe.
        ['an unterminated quote carrying a possessive', "git commit -m 'confirm the track's level"],
        // A quote after whitespace is no in-word apostrophe, so it closes the open span early.
        ['a nested quote closing its span early', "git commit -m 'keep the 'Cut Clip' label'"],
    ])('keeps the prose of %s in the remainder, the fail-open margin', (_label, instructions) => {
        // The words outside every span stay prose, where the cue word ends the argument run; a
        // span stretched past them would hide that cue and leave only the commit's arguments.
        expect(testInstructionsNarrateChecks(instructions)).toBe(false);
        expect(() => assertObservableTestInstructions(instructions)).not.toThrow();
    });

    it('unwraps nothing from an empty leading quoted span', () => {
        // An empty span is no launch shell: the sentence glued behind it keeps its first word as
        // its lead, rather than an empty lead the command-material test would read as a launch.
        const sentence = '``The tail is unchanged.';

        expect(testInstructionsNarrateChecks(sentence)).toBe(false);
        expect(() => assertObservableTestInstructions(sentence)).not.toThrow();
    });

    it.each([
        ['a contraction inside a quoted commit message', "git commit -m 'don't reset the mixer'"],
        ['a possessive inside a quoted echo argument', "echo 'the track's meter moves'"],
    ])('refuses %s', (_label, instructions) => {
        // The quoted-span removal reads the in-word apostrophe as part of the argument, so the
        // whole quoted argument drops with the launch; pairing it as a closing quote would strand
        // the prose behind it as rescuing words.
        expect(testInstructionsNarrateChecks(instructions)).toBe(true);
        expect(refusal(() => assertObservableTestInstructions(instructions))).toMatch(REFUSAL_PREFIX);
    });

    it.each([
        ['a rebuild-and-verify command pair', 'pnpm wasm:all\npnpm wasm:verify'],
        [
            'a spec path whose own name carries an observation stem',
            'pnpm test:run src/modules/BrowserAi/repositories/__tests__/checkModelCached.spec.ts (green)\n' +
                'pnpm typecheck (clean)',
        ],
        ['a seeded spec path', 'pnpm test:run src/utils/seedProject.spec.ts'],
    ])('refuses %s', (_label, instructions) => {
        // The stems ride inside command tokens — the colon suffix, the path — which the remainder
        // drops before any cue or vocabulary test sees them, so these stay narration.
        expect(testInstructionsNarrateChecks(instructions)).toBe(true);
        expect(refusal(() => assertObservableTestInstructions(instructions))).toMatch(REFUSAL_PREFIX);
    });

    it.each([
        ['a script-name continuation', 'pnpm test:run everything (140 passed)'],
        ['the same launch quoted', '`pnpm test:run everything` (140 passed)'],
        ['a spec-file argument', 'pnpm test:run x.spec.ts (140 passed)'],
    ])('refuses %s', (_label, instructions) => {
        // The colon-bearing head is the same launch's script name: the argument run continues
        // through it, so the bare arguments behind it stay narration.
        expect(testInstructionsNarrateChecks(instructions)).toBe(true);
        expect(refusal(() => assertObservableTestInstructions(instructions))).toMatch(REFUSAL_PREFIX);
    });

    it.each([
        ['annotation words leading into a launch', 'Run the suite `pnpm test:run x.spec.ts`'],
        [
            'annotation words leading into two launches',
            'Run the focused suite with `pnpm test:run x.spec.ts` then `pnpm typecheck` (clean)',
        ],
    ])('refuses %s', (_label, instructions) => {
        // Annotation vocabulary between the filler and the launch must not defeat the head check:
        // a head anywhere in an all-annotation segment narrates it.
        expect(testInstructionsNarrateChecks(instructions)).toBe(true);
        expect(refusal(() => assertObservableTestInstructions(instructions))).toMatch(REFUSAL_PREFIX);
    });

    it('strips see-verb annotations and keeps a see-verb step that carries its own verb', () => {
        const annotation = '`pnpm test:run x.spec.ts` (expected: 140 passed)';
        const stripped = '`pnpm typecheck` (see CI)';
        const step = 'See the channel meter follow the level';

        expect(testInstructionsNarrateChecks(annotation)).toBe(true);
        expect(refusal(() => assertObservableTestInstructions(annotation))).toMatch(REFUSAL_PREFIX);
        expect(testInstructionsNarrateChecks(stripped)).toBe(true);
        expect(refusal(() => assertObservableTestInstructions(stripped))).toMatch(REFUSAL_PREFIX);
        // Without a see stem, a see-verb observation is rescued by its leading non-head word.
        expect(testInstructionsNarrateChecks(step)).toBe(false);
        expect(() => assertObservableTestInstructions(step)).not.toThrow();
    });

    it.each([
        ['a wasm-pack build', 'wasm-pack build crates/audio-engine'],
        // './scripts/seed' is not extension-shaped — its only dot is leading, with no trailing
        // dot-letters — so this fixture singly pins the slash rule; the extension rule's nets are
        // the '.env' and 'data.json' leads below.
        ['a dotted script path', './scripts/seed'],
        ['a dotted script path behind a launch', 'node ./scripts/seed'],
        // The extension rule through a dot-led shape: '.env' ends in dot-plus-letters with no
        // slash, so only FILE_EXTENSION_SUFFIX makes it command material.
        ['a dot-led env file', '.env lint all (clean)'],
        // The extension rule through a plain filename lead: 'data.json' carries no slash or dot
        // prefix, so deleting FILE_EXTENSION_SUFFIX leaves it a prose word that rescues.
        ['a data-file lead', 'data.json lint all (green)'],
    ])('refuses %s', (_label, instructions) => {
        expect(testInstructionsNarrateChecks(instructions)).toBe(true);
        expect(refusal(() => assertObservableTestInstructions(instructions))).toMatch(REFUSAL_PREFIX);
    });

    it('refuses a launched extension-bearing data file', () => {
        const line = 'node data.json (green)';

        expect(testInstructionsNarrateChecks(line)).toBe(true);
        expect(refusal(() => assertObservableTestInstructions(line))).toMatch(REFUSAL_PREFIX);
    });

    it.each([
        ['a status copula after the launch', '`pnpm typecheck` is clean'],
        ['a copula pair joined by a semicolon', '`pnpm lint` is green; `pnpm typecheck` is green'],
        ['an exec flow into a suite that passes', 'cargo test -p audio-engine and the suite passes'],
        [
            'a guard invocation with an all-annotation tail',
            'pnpm guard --profile focused -- pnpm test:run x.spec.ts, all green, as expected',
        ],
        ['a suite narration closed with a pronoun status clause', 'run the suite `pnpm lint` and it is clean'],
    ])('refuses %s', (_label, instructions) => {
        // Status companions like 'passes' and 'as expected' are vocabulary the run's trailing
        // rule treats as annotation, and a pronoun clause like 'it is clean' is annotation behind
        // a launch the run never opened — either way the segment keeps narrating instead of
        // ending in a rescuing word.
        expect(testInstructionsNarrateChecks(instructions)).toBe(true);
        expect(refusal(() => assertObservableTestInstructions(instructions))).toMatch(REFUSAL_PREFIX);
    });

    it('refuses a bare launch quoted or bare, subcommand and all', () => {
        // The token after a leading command head is that launch's subcommand, so quoting the
        // launch cannot change the verdict — and 'pnpm build' refuses the same way.
        for (const launch of ['pnpm dev', '`pnpm dev`', 'pnpm build']) {
            expect(testInstructionsNarrateChecks(launch)).toBe(true);
            expect(refusal(() => assertObservableTestInstructions(launch))).toMatch(REFUSAL_PREFIX);
        }
    });

    it('passes a bare launch whose argument run flows into a step', () => {
        // 'dev' is the launch's subcommand slot and drops; the run ends at the vocabulary word
        // 'and', and the drag cue rescues the rest.
        const step = 'pnpm dev and drag a clip onto a lane, it lands quantized';

        expect(testInstructionsNarrateChecks(step)).toBe(false);
        expect(() => assertObservableTestInstructions(step)).not.toThrow();
    });

    it('passes an exec chain flowing into a step with in-run cue words', () => {
        // 'exec' is the subcommand slot and 'playwright' a head inside the run — both command
        // material the run continues through; 'open' is the cue word that ends the run and is
        // kept, so the rest of the step rescues the segment.
        const step = 'pnpm exec playwright open the app and see the mixer render';

        expect(testInstructionsNarrateChecks(step)).toBe(false);
        expect(() => assertObservableTestInstructions(step)).not.toThrow();
    });

    it.each([
        ['a watch launch ending in its own cue-stemmed argument', 'gh run watch'],
        ['a checks launch trailing the same argument', 'gh pr checks watch'],
        ['an exec chain ending at its cue-word argument', 'pnpm exec playwright open'],
        ['an inventory led by one of those launches', '- gh run watch (green)\n- pnpm typecheck (clean)'],
    ])('refuses %s', (_label, instructions) => {
        // A run-ending vocabulary-or-cue word rescues only when material follows it: as the
        // segment's last token it is the command's trailing argument and drops, and a word
        // followed by nothing but annotation drops with it — while 'open' above keeps the
        // segment's rescue because the step's words follow it.
        expect(testInstructionsNarrateChecks(instructions)).toBe(true);
        expect(refusal(() => assertObservableTestInstructions(instructions))).toMatch(REFUSAL_PREFIX);
    });

    it('refuses the ast-grep form the repository mandates', () => {
        // After the exec slot, 'run' names the ast-grep subcommand whose flags count as command
        // material: command material directly behind a run-ending word keeps the argument run
        // open, so '--lang' and 'src' can never leak out as rescuing prose — while 'pnpm run
        // build' and 'gh run watch' still refuse through their subcommand slot and the launched
        // drag step still passes.
        const line = "pnpm exec ast-grep run --lang ts -p 'executeAppAction($$$ARGS)' src";

        expect(testInstructionsNarrateChecks(line)).toBe(true);
        expect(refusal(() => assertObservableTestInstructions(line))).toMatch(REFUSAL_PREFIX);
    });

    it.each([
        ['a lane-unique port prefix', 'SOURDAW_E2E_PORT=4010 pnpm test:e2e tests/transport.spec.ts'],
        ['a CI env prefix', 'CI=true pnpm test'],
        ['a numeric env prefix', 'NO_HMR=1 pnpm dev'],
    ])('refuses %s: an env assignment cannot lead a launch as prose', (_label, instructions) => {
        // A NAME=value token is command material, so the launch behind it cannot be rescued by
        // reading the assignment as the segment's leading prose word.
        expect(testInstructionsNarrateChecks(instructions)).toBe(true);
        expect(refusal(() => assertObservableTestInstructions(instructions))).toMatch(REFUSAL_PREFIX);
    });

    it.each([
        ['a quiet oxlint sweep', 'oxlint --quiet src/modules/foo'],
        ['a python3 module launch', 'python3 -m pytest tests/'],
    ])('refuses %s', (_label, instructions) => {
        // This repository's own binaries narrate bare like every other head; the inventory
        // iteration above already reddens any dropped spelling of these two.
        expect(testInstructionsNarrateChecks(instructions)).toBe(true);
        expect(refusal(() => assertObservableTestInstructions(instructions))).toMatch(REFUSAL_PREFIX);
    });

    it.each([
        ['a run subcommand with a bare argument', 'pnpm run build'],
        ['a bare start launch', 'npm start'],
        ['a staging launch', 'git add .'],
        ['a branch switch', 'git switch main'],
        ['a report launch', 'pnpm exec playwright show-report'],
        // This repository's own wasm toolchain narrates bare: a build line with status
        // annotation must refuse like its pnpm-prefixed spelling.
        ['a bare wasm-bindgen build', 'wasm-bindgen build --target web (ok)'],
        ['a conjunction pair with an annotation tail', 'pnpm typecheck and pnpm lint, both green'],
        // A command mention behind a bare-subcommand launch's conjunction: the head drops as
        // command material and the annotation-only remainder keeps the segment narration, so the
        // loose arm of the run closer cannot launder a second command behind a conjunction.
        ['a launch with a command mention behind its conjunction', 'pnpm dev and vitest everything (green)'],
        ['a launch with a flagged command behind its conjunction', 'pnpm dev and tsc --noEmit (clean)'],
        // A run-ending word with nothing material behind it is the command's trailing argument,
        // not an observation: 'play' and 'drag' are cue stems the trailing rule drops, while
        // 'see' never reaches the cue test — it rides the annotation vocabulary, and the
        // argument-run scan drops it the same way. These shapes border the trailing-cue rule and
        // were cross-checked against an external semantic judgment before pinning.
        ['a bare cue after the launch', 'pnpm dev and play'],
        ['a comma cue with nothing behind it', 'pnpm dev, drag'],
        ['a see verb with nothing to see', 'npm start and see'],
    ])('refuses %s', (_label, instructions) => {
        // The subcommand slot drops the token behind the leading head whatever it is, and the
        // argument run behind the slot stays annotation-only — none of these teach a step.
        expect(testInstructionsNarrateChecks(instructions)).toBe(true);
        expect(refusal(() => assertObservableTestInstructions(instructions))).toMatch(REFUSAL_PREFIX);
    });

    it('passes a prose-led action list as the fail-open margin', () => {
        // 'Open' is a cue leading prose, not a launch, so the segment stays prose-led and passes
        // whatever follows — the documented margin where the gate judges inventories, not quality.
        const step = 'Open the app and drag';

        expect(testInstructionsNarrateChecks(step)).toBe(false);
        expect(() => assertObservableTestInstructions(step)).not.toThrow();
    });

    it('refuses a launch whose annotation clause a semicolon splits off', () => {
        // The pronoun clause left behind carries no launch and narrates nothing by itself, but the
        // launch segment before the semicolon still does, and one narrating segment refuses.
        const split = 'pnpm typecheck; it is clean';

        expect(testInstructionsNarrateChecks(split)).toBe(true);
        expect(refusal(() => assertObservableTestInstructions(split))).toMatch(REFUSAL_PREFIX);
    });

    it('keeps noun-clause parentheticals that name UI state', () => {
        // A parenthetical whose content is not pure annotation keeps its content in the prose, and
        // the nouns beyond the vocabulary rescue the segment. The short twin has no vocabulary
        // word left to rescue through: its article itself ends the argument run (the kept
        // parenthetical's edge punctuation strips away) with the material noun 'clip' behind it.
        const tracks = '1. `pnpm dev` (the level meter tracks the input)';
        const lands = '1. `pnpm dev` (the clip lands quantized to the grid)';
        const landsShort = '1. `pnpm dev` (the clip lands quantized)';

        expect(testInstructionsNarrateChecks(tracks)).toBe(false);
        expect(() => assertObservableTestInstructions(tracks)).not.toThrow();
        expect(testInstructionsNarrateChecks(lands)).toBe(false);
        expect(() => assertObservableTestInstructions(lands)).not.toThrow();
        expect(testInstructionsNarrateChecks(landsShort)).toBe(false);
        expect(() => assertObservableTestInstructions(landsShort)).not.toThrow();
    });

    it('refuses a launch whose argument run stays annotation', () => {
        const annotations = 'pnpm lint on every touched file (clean)';

        expect(testInstructionsNarrateChecks(annotations)).toBe(true);
        expect(refusal(() => assertObservableTestInstructions(annotations))).toMatch(REFUSAL_PREFIX);
    });

    it.each([
        ['a git sync sequence', 'git fetch origin; git merge origin/main'],
        ['a make task pair', 'make test\nmake lint'],
        ['an electron launch', 'electron .'],
        ['a node script invocation', 'node scripts/check.ts'],
        // The semicolon strands the check run as a clause of its own, which the command rule
        // refuses before the check-command mention is consulted.
        ['a cargo test clause behind an app step', 'Open the mixer; cargo test passes.'],
    ])('refuses %s', (_label, instructions) => {
        expect(testInstructionsNarrateChecks(instructions)).toBe(true);
        expect(refusal(() => assertObservableTestInstructions(instructions))).toMatch(REFUSAL_PREFIX);
    });

    it('passes a manual step whose leading verb is also a command head', () => {
        // 'Format' names a command head, so the argument-run scan opens — and must close at the
        // first word a reader reads, leaving the step's nouns to rescue the segment as usual.
        const step = 'Format the disk name in the export dialog';

        expect(testInstructionsNarrateChecks(step)).toBe(false);
        expect(() => assertObservableTestInstructions(step)).not.toThrow();
    });

    it.each([
        ['a MIDI step', 'Make a MIDI track'],
        ['a rename step', 'Format the clip name'],
        ['a note-taking step', 'make a note of the levels'],
        ['a shell-named sorting step', 'sort the clips by name'],
        ['a shell-named printing step', 'echo the level'],
        // The article guard consults the first token behind a head-only quoted span, so the
        // quoted spellings read their article exactly where the bare ones do; deleting that
        // probe reddens these three while 'make test' stays a launch through the pinned
        // make-task fixture.
        ['a backticked MIDI step', '`make` a MIDI track'],
        ['a backticked rename step', '`format` the clip name'],
        ['a backticked sorting step behind a filler', 'run `sort` the clips by name'],
    ])('passes a manual %s whose head-verb opens onto an article', (_label, step) => {
        // The article directly behind the peeled head keeps the argument run closed — the head is
        // the step's own verb naming its object — so the UI nouns reach the rescue check instead
        // of being eaten as the launch's arguments. A bare argument behind the same head stays a
        // launch: 'make test' and 'make lint' are pinned refusing by the make-task fixture.
        expect(testInstructionsNarrateChecks(step)).toBe(false);
        expect(() => assertObservableTestInstructions(step)).not.toThrow();
    });

    it.each([
        ['an article naming the tested spec', 'pnpm test:run the transport spec (140 passed)'],
        ['an article naming the launched app', 'pnpm typecheck the app (clean)'],
        ['an article-led inventory', 'pnpm test:run the transport spec (140 passed)\npnpm typecheck the app (clean)'],
        ['a bare argument behind a run-closing filler', 'pnpm dlx vitest run x (green)'],
    ])(
        'refuses %s: a bare token behind a run-closing vocabulary word stays command argument',
        (_label, instructions) => {
            // Behind a launch of command machinery — a command-material subcommand slot or a head
            // dropped inside the run — the bare non-cue word behind the run-ending vocabulary word is
            // the command's own argument, not the material that closes it: these refuse where their
            // article-free twins (`pnpm test:run everything (140 passed)`, pinned above) always have.
            // Reverting the strict material rule reddens this fixture while the launched drag-step
            // pass rides its cue and clause unchanged.
            expect(testInstructionsNarrateChecks(instructions)).toBe(true);
            expect(refusal(() => assertObservableTestInstructions(instructions))).toMatch(REFUSAL_PREFIX);
        }
    );

    it.each([
        // A preposition behind the head takes the article guard's neighbor route: the run opens,
        // the preposition ends it as vocabulary, and the UI nouns behind rescue the step.
        ['a navigation step', 'go to the mixer'],
        ['a search step', 'find the missing plugin'],
    ])('passes a manual %s whose head-verb opens onto a preposition', (_label, step) => {
        expect(testInstructionsNarrateChecks(step)).toBe(false);
        expect(() => assertObservableTestInstructions(step)).not.toThrow();
    });

    it('passes a comma-joined observation no conjunction introduces', () => {
        const step = 'pnpm dev, drag a clip onto a lane, it lands quantized';

        expect(testInstructionsNarrateChecks(step)).toBe(false);
        expect(() => assertObservableTestInstructions(step)).not.toThrow();
    });

    it('passes a filler-led sentence mentioning its launch mid-prose', () => {
        // 'Run' peels as filler and the prose carries the launch mention inside the sentence,
        // with the observation trailing — a natural author phrasing whose rescue rides the
        // beyond-vocabulary nouns, not the cue stems.
        const step = 'Run the app with the flag and the meter follows';

        expect(testInstructionsNarrateChecks(step)).toBe(false);
        expect(() => assertObservableTestInstructions(step)).not.toThrow();
    });

    it('passes a single-quoted leading launch teaching its observation', () => {
        // The peel must treat both quote kinds as the launch's shell, so the observation after a
        // single-quoted launch rescues the segment exactly as the backtick spelling does.
        const step = "'pnpm dev' and drag a clip onto a lane, it lands quantized";

        expect(testInstructionsNarrateChecks(step)).toBe(false);
        expect(() => assertObservableTestInstructions(step)).not.toThrow();
    });

    it('pairs the double quote in every quoted-span rule', () => {
        // The lead unwrap, the span removal, and the quoted-argument drop must agree on all three
        // quote kinds: a double-quoted lead is a launch shell, and a double-quoted data-file lead
        // is command material exactly like its single-quoted spelling.
        const step = '"pnpm dev" and drag a clip onto a lane, it lands quantized';

        expect(testInstructionsNarrateChecks(step)).toBe(false);
        expect(() => assertObservableTestInstructions(step)).not.toThrow();

        const doubleQuotedLead = '"data.json" (green)';
        expect(testInstructionsNarrateChecks(doubleQuotedLead)).toBe(true);
        expect(refusal(() => assertObservableTestInstructions(doubleQuotedLead))).toMatch(REFUSAL_PREFIX);
    });

    it.each([
        ['a backticked launch annotated with a bare result', '1. `pnpm typecheck` (no errors)'],
        ['a backticked launch annotated with an expectation', '1. `pnpm typecheck` (should be green)'],
        ['a backticked launch annotated with a status', '1. `pnpm lint` (still green)'],
        ['a backticked launch followed by its passing count', '1. `pnpm test:run x` — 140 passing'],
        ['a double-quoted exec chain seeding a build', '"pnpm exec" cargo build'],
        [
            'a three-line inventory of annotated launches',
            '1. `pnpm test:run scripts/__tests__/x.spec.ts` (140 passed)\n2. `pnpm typecheck` — it is clean\n3. `pnpm lint` (still green)',
        ],
    ])('refuses %s', (_label, instructions) => {
        // The launch shell never rescues its own annotations: result companions ('no errors',
        // 'should be green', 'still green', '140 passing', 'it is clean') are vocabulary the
        // remainder drops, and a quoted lead opens the argument run exactly like the bare
        // spelling — its content is the launch whose subcommand slot and arguments keep
        // narrating behind it.
        expect(testInstructionsNarrateChecks(instructions)).toBe(true);
        expect(refusal(() => assertObservableTestInstructions(instructions))).toMatch(REFUSAL_PREFIX);
    });

    it('refuses a filler word joining two commands mid-segment', () => {
        const joined = 'pnpm typecheck and then pnpm lint';

        expect(testInstructionsNarrateChecks(joined)).toBe(true);
        expect(refusal(() => assertObservableTestInstructions(joined))).toMatch(REFUSAL_PREFIX);
    });

    it('reads a cue-bearing parenthetical as part of the step and a bare one as annotation', () => {
        // A parenthetical carrying an observation cue keeps its content in the prose the cue check
        // reads; a cue-free one is the annotation it looks like and strips away.
        const teaches = '1. `pnpm dev` (confirm the transport play button toggles)';
        const annotates = '`pnpm typecheck` (clean)';

        expect(testInstructionsNarrateChecks(teaches)).toBe(false);
        expect(() => assertObservableTestInstructions(teaches)).not.toThrow();
        expect(testInstructionsNarrateChecks(annotates)).toBe(true);
        expect(refusal(() => assertObservableTestInstructions(annotates))).toMatch(REFUSAL_PREFIX);
    });

    it('passes a prose step a filler word opens', () => {
        // Filler stripping must stop at a command list, not read the sentence's next word as one.
        const prose = 'Run the arrangement view at 200% zoom and confirm the new clip handle appears.';

        expect(testInstructionsNarrateChecks(prose)).toBe(false);
        expect(() => assertObservableTestInstructions(prose)).not.toThrow();
        expect(
            testInstructionsNarrateChecks('Open the arrangement view and confirm the new clip handle appears.')
        ).toBe(false);
    });

    it.each([
        ['a prose sentence narrating the specs', 'Run the focused publisher specs and confirm they pass.'],
        ['a spec path inside prose', 'The census in src/x/__tests__/census.spec.ts fails if two controls share text.'],
        ['a spec file named without its folder', 'authoredParameterGuidance.spec.ts covers every control.'],
        ['a unit-test mention', 'Unit tests cover the undo path.'],
        ['an end-to-end mention', 'The e2e smoke set exercises the mixer.'],
        ['a CI mention', 'CI runs the native graph tests on every push.'],
        // Only CI_WORD refuses these two: no other suite word, runner name, or command rides beside.
        ['a bare CI mention', 'CI blocks the merge.'],
        ['a CI mention behind an app step', 'Open the mixer and confirm the fader moves. CI blocks the merge.'],
        ['a unit-suite mention', 'Covered by the unit suite.'],
        ['an end-to-end-suite mention', 'Covered by the end-to-end suite.'],
        ['an integration-test mention', 'Covered by integration tests.'],
        ['a mention of the existing tests', 'Covered by the existing tests.'],
        ['a test-suite mention', 'Covered by the test suite.'],
        // The plural `tests` refuses the two qualified mentions above on its own, so each qualifier
        // and the singular qualified test need a sentence where only the qualified suite decides.
        ['an integration-suite mention', 'Covered by the integration suite.'],
        ['a mention of the existing suite', 'Covered by the existing suite.'],
        ['a singular unit-test mention', 'Covered by a unit test.'],
        ['a hyphenated singular unit-test mention', 'Covered by a unit-test.'],
        // The suite vocabulary ignores letter case: only the upper-case spelling of e2e decides.
        ['an upper-case E2E mention', 'Covered by the E2E suite.'],
        ['a tests-folder mention with no spec filename', 'See src/modules/x/__tests__/README for context.'],
        // The runners as proper nouns: prose words rescue both sentences from the command rule,
        // so only the runner-name vocabulary refuses these two.
        ['a test-runner mention', 'Vitest covers the transport scheduler.'],
        ['a browser-runner mention', 'Covered by Playwright.'],
        // The bare plural names coverage where a bare singular names audio: only `tests` refuses.
        ['a bare plural tests mention', 'Covered by tests.'],
        ['a passing-tests claim', 'All tests pass.'],
        ['a claim that the existing tests pass', 'Existing tests still pass.'],
        // The repository's own check names: HeavyGate bare, Gate only with a status or a check-run
        // noun (`job`, `workflow` — `check` reads as the device's verb, so it stays out).
        ['a Gate status', 'Gate is green.'],
        ['a bare HeavyGate mention', 'HeavyGate passes.'],
        // A suite or the pipeline reported with its status, in any letter case.
        ['a suite status', 'The suite is green.'],
        ['a pipeline status', 'The pipeline is green.'],
        ['a capitalized pipeline verdict', 'Pipeline passed on this change.'],
    ])('refuses %s even with no command token', (_label, instructions) => {
        expect(testInstructionsNarrateChecks(instructions)).toBe(true);
        expect(refusal(() => assertObservableTestInstructions(instructions))).toMatch(REFUSAL_PREFIX);
    });

    it.each([
        ['a spectrum step', 'Open the spectrum analyzer and confirm the peak sits at 1 kHz.'],
        ['ci letters inside a longer word', 'Play the acid loop and confirm the circuit saturates.'],
        // CI_WORD is case-sensitive on purpose: a lower-case standalone 'ci' is a name the step
        // types, not the pipeline.
        ['a standalone lower-case ci token', 'Rename the clip to ci and confirm the label updates.'],
        ['a special-effects step', 'Load a special preset and confirm the reverb tail rings out.'],
        // A bare 'test' qualifies nothing: a test tone or a test take is audio the reviewer
        // plays or records.
        ['a test-tone step', 'Play the test tone and confirm the meter reads -18 dBFS.'],
        ['a test-tone peak step', 'Play the test tone and confirm the meter peaks at -6 dB.'],
        ['a test-take step', 'Record a test take and confirm it lands on the take lane.'],
        // `existing` qualifies only the plural and the suite: a test project is something to open.
        ['an existing-test-project step', 'Open an existing test project and confirm it loads.'],
        // Gate is also the DAW's noise-gate device: bare, or in lower case, it names no check.
        ['a noise-gate observation', 'Gate passes signal below the threshold.'],
        ['a noise-gate insert step', 'Add a Gate to track 1 and confirm it closes.'],
        ['a lower-case gate status', 'Play the loop and confirm the gate is green while signal passes.'],
        // A bare suite is a plugin bundle a reviewer loads, not the test suite.
        ['a plugin-suite step', 'Load the plugin suite and confirm the reverb appears.'],
    ])('passes %s that only brushes the test-suite vocabulary', (_label, step) => {
        expect(testInstructionsNarrateChecks(step)).toBe(false);
        expect(() => assertObservableTestInstructions(step)).not.toThrow();
    });

    it.each([
        [
            'a coverage note beside an app step',
            'Open the mixer and confirm the send knob reads -12 dB. Automated coverage: pnpm test:run src/modules/PunchRecording.',
        ],
        ['a developer aside naming a focused run', 'Developers can run pnpm test:run src/modules/Mixer.'],
        ['a verification claim naming two checks', 'Verified with pnpm typecheck and pnpm lint on the changed files.'],
        ['a lint claim', 'Checked with pnpm lint.'],
        ['a labelled cargo check', 'Focused checks: pnpm cargo:test --package daw-engine capture.'],
        [
            'a typecheck ahead of an app step',
            'Run pnpm typecheck, then open the mixer and confirm the send knob reads -12 dB.',
        ],
        [
            'a typecheck parenthetical inside an app step',
            'Open the mixer and confirm the hint shows (pnpm typecheck clean).',
        ],
        ['a labelled check list', 'Checks: pnpm lint, pnpm typecheck.'],
        ['a ticked checklist of checks', '- [x] pnpm lint\n- [x] pnpm typecheck'],
        ['a cargo test run inside an app step', 'Open the mixer and confirm cargo test passes.'],
        ['a playwright test run inside an app step', 'Open the mixer and confirm playwright test passes.'],
        ['a check-only tool behind an app step', 'Confirm the fader moves, then run tsc --noEmit.'],
    ])('refuses %s: a check-run mention narrates whatever prose rides beside it', (_label, instructions) => {
        // Cue words and UI nouns rescue a launch through the command rule, so these refuse only
        // through the check-command mention: no step a reviewer performs needs a check run.
        expect(testInstructionsNarrateChecks(instructions)).toBe(true);
        expect(refusal(() => assertObservableTestInstructions(instructions))).toMatch(REFUSAL_PREFIX);
    });

    it.each([
        ['a dev launch folded into the step', 'Run pnpm dev, open the mixer, and confirm the send knob reads -12 dB.'],
        ['a parenthesized desktop launch', 'Launch the desktop app (pnpm desktop:dev) and open the mixer.'],
        ['a format verb naming its object', 'Format the clip name and confirm it reads Take 2.'],
    ])('passes %s: launches, bare format, and bare test are not check runs', (_label, step) => {
        expect(testInstructionsNarrateChecks(step)).toBe(false);
        expect(() => assertObservableTestInstructions(step)).not.toThrow();
    });

    it('splits an abbreviation flood behind a long word in linear time', () => {
        // Rescanning the text before every dot for its last token is quadratic in that text per
        // dot — tens of seconds on this input; the per-character chain costs constant time per dot.
        expect(testInstructionsNarrateChecks(`${'a'.repeat(4000)}${' e.g.'.repeat(800)}`)).toBe(false);
    });

    it('scans an unclosed-parenthesis flood in linear time and keeps flat parenthetical verdicts', () => {
        // A parenthetical match that could span another '(' rescans to the end of the value from
        // every unclosed one — quadratic, tens of seconds on this input.
        expect(testInstructionsNarrateChecks('(a '.repeat(200_000))).toBe(false);
        expect(testInstructionsNarrateChecks('`pnpm test:run everything` (140 passed)')).toBe(true);
        expect(
            testInstructionsNarrateChecks('Press the loop shortcut (Cmd+L) and confirm the loop brace appears.')
        ).toBe(false);
        expect(testInstructionsNarrateChecks('Launch the desktop app (pnpm desktop:dev) and open the mixer.')).toBe(
            false
        );
    });

    it.each([
        ['a two-step inline list', '1. Press Play. 2. Press Stop; the playhead returns to bar 1.'],
        [
            'a three-step inline list',
            "1. Record or comp a clip so its take lane holds a take, select the clip, and invoke 'Cut Clip' from the command palette. 2. Press Undo: the clip and its take lane return (previously the history was empty and undo did nothing). 3. Redo reapplies the cut.",
        ],
    ])('passes %s whose later markers strand as letter-free segments', (_label, steps) => {
        // Only a line's leading marker leaves before the sentence split, so '2' and '3' strand as
        // segments of their own; a segment with no letters names no command and never narrates.
        expect(testInstructionsNarrateChecks(steps)).toBe(false);
        expect(() => assertObservableTestInstructions(steps)).not.toThrow();
    });

    it('refuses an inline numbered list of commands', () => {
        // The letter-free guard exempts only the stranded markers: the command segments between
        // them still narrate.
        const steps = '1. pnpm lint. 2. pnpm typecheck.';

        expect(testInstructionsNarrateChecks(steps)).toBe(true);
        expect(refusal(() => assertObservableTestInstructions(steps))).toMatch(REFUSAL_PREFIX);
    });

    it.each([
        ['a navigation step', 'Go to Settings.'],
        ['a back step', 'Go back.'],
        ['a channel step naming a bare number', 'Make track 2 mono.'],
        // A letter-free token is never command-shaped evidence, even when it leads with a dash
        // the flag rule would otherwise read.
        ['a level observation naming a signed number', 'Echo at -6 dB is audible.'],
        ['a sorting step', 'Sort by name.'],
        ['a search step', 'Find Reverb.'],
        ['a display step', 'Format as bars.'],
        ['an audible-effect observation', 'Echo should be audible.'],
        ['a noise comparison', 'Less hiss than before.'],
        [
            'a step-verb sentence between app steps',
            'Open the arrangement view. Go to bar 9. Press Play; the clip starts on the downbeat.',
        ],
        // The word class decides, not the casing: a lower-case verb behind a stripped filler word
        // or opening a clause is still the step's verb.
        ['a lower-case navigation verb behind a filler word', 'Press Play. Then go to bar 9.'],
        [
            'a lower-case sorting verb opening a semicolon clause',
            'Open the browser; sort by name; the list reorders alphabetically.',
        ],
        ['a lower-case channel verb behind a filler word', 'Press Play. Then make track 2 mono.'],
        ['a lower-case navigation verb behind another filler word', 'Press Stop. Also go to bar 1.'],
    ])('passes %s whose leading verb is also a command head', (_label, step) => {
        // An English imperative head with no flag, path, colon suffix, filename, or env
        // assignment beside it is the step's verb, not a launch opening an argument run that
        // would eat the UI nouns behind it.
        expect(testInstructionsNarrateChecks(step)).toBe(false);
        expect(() => assertObservableTestInstructions(step)).not.toThrow();
    });

    it.each([
        ['a lower-case make launch', 'make test'],
        ['a lower-case make lint launch', 'make lint'],
        ['a capitalized launch carrying a flag', 'Cargo test --package daw-engine'],
        ['a lower-case find sweep', 'find . -name x'],
        ['a lower-case go test run', 'go test ./...'],
        // A flag beside a verb head is command-shaped evidence: the trailing non-vocabulary word
        // is the command's argument, never a UI noun that rescues a step.
        ['a verb head carrying a flag and a bare argument', 'sort -r results'],
        // The verb head still drops from the prose, so with nothing but annotation behind it the
        // head mention keeps the segment narrating.
        ['a capitalized head followed only by annotation', 'Make test'],
        // A quoted head was typed as a command, so its verb reading exempts nothing.
        ['a backticked verb-head launch', '`Make` release'],
        // Tool names are never step verbs, so a capitalized tool line classifies exactly like its
        // lower-case spelling.
        ['a lower-case tool launch', 'pnpm dev'],
        ['a capitalized tool launch', 'Pnpm dev'],
        ['a capitalized build line citing its result', 'Cargo build succeeds.'],
        ['a capitalized git line citing its result', 'Git diff is empty.'],
    ])(
        'refuses %s: the step-verb exemption needs an English verb head and no command-shaped token',
        (_label, instructions) => {
            expect(testInstructionsNarrateChecks(instructions)).toBe(true);
            expect(refusal(() => assertObservableTestInstructions(instructions))).toMatch(REFUSAL_PREFIX);
        }
    );

    it('passes None.', () => {
        expect(testInstructionsNarrateChecks('None.')).toBe(false);
        expect(() => assertObservableTestInstructions('None.')).not.toThrow();
    });

    it('refuses a command list that a prose line sits beside', () => {
        // The #4422 gate passed any value holding one prose sentence, so a spec run followed by a
        // sentence describing what the spec asserts published unchanged. Every segment is judged.
        const mixed = '- `pnpm lint` (clean)\n- No user-visible change; this only touches scripts.';
        const narratedCensus =
            'Run pnpm test:run src/modules/Arrangement/x.spec.ts. Open the device panel and confirm each knob reads its own hint.';

        expect(testInstructionsNarrateChecks(mixed)).toBe(true);
        expect(refusal(() => assertObservableTestInstructions(mixed))).toMatch(REFUSAL_PREFIX);
        expect(testInstructionsNarrateChecks(narratedCensus)).toBe(true);
        expect(refusal(() => assertObservableTestInstructions(narratedCensus))).toMatch(REFUSAL_PREFIX);
    });

    it('refuses a bare launch standing as its own step ahead of the app steps', () => {
        // A launch folded into the step that uses it passes (pinned below); on its own line it is
        // a command segment like any other.
        const steps = '1. pnpm dev\n2. Open the mixer and confirm the send knob reads -12 dB.';
        const capitalized = '1. Pnpm dev\n2. Open the mixer and confirm the send knob reads -12 dB.';

        expect(testInstructionsNarrateChecks(steps)).toBe(true);
        expect(refusal(() => assertObservableTestInstructions(steps))).toMatch(REFUSAL_PREFIX);
        expect(testInstructionsNarrateChecks(capitalized)).toBe(true);
        expect(refusal(() => assertObservableTestInstructions(capitalized))).toMatch(REFUSAL_PREFIX);
    });

    it.each([
        [
            'a launch that teaches its observation behind a comma',
            'Run `pnpm dev` and confirm the transport play button toggles.',
        ],
        [
            'a backticked launch followed by observation clauses',
            '`pnpm dev`, open the arrangement view, confirm the fader renders',
        ],
        [
            'a numbered step pairing the command with its observation',
            '1. `pnpm dev` then open the arrangement view and confirm the new clip handle appears',
        ],
        [
            'a numbered step pairing the launch with a drag observation',
            '1. `pnpm dev` and drag a clip onto a lane, the clip lands quantized to the grid',
        ],
        [
            'a numbered step pairing the launch with a listening check',
            '1. `pnpm dev`, play the transport from bar 1, audio starts at the set tempo',
        ],
        ['a launched observation whose nouns inflect the cue stems', 'Run `pnpm dev` and confirm playback starts'],
    ])('passes %s', (_label, instructions) => {
        // The launch head alone does not make these narration: each teaches what to observe, so
        // the remainder rule keeps them acceptable for a product-scope change.
        expect(testInstructionsNarrateChecks(instructions)).toBe(false);
        expect(() => assertObservableTestInstructions(instructions)).not.toThrow();
    });

    it('drops empty segments from separators and blank lines instead of counting them', () => {
        // Whitespace-only text has no segment at all, so it is not command narration — the emptiness
        // gate lives in composePublishBody, not here.
        expect(testInstructionsNarrateChecks('   \n\t  ')).toBe(false);
        expect(testInstructionsNarrateChecks('  `pnpm typecheck`  \n')).toBe(true);
        expect(testInstructionsNarrateChecks('pnpm typecheck; ; ;')).toBe(true);
        expect(testInstructionsNarrateChecks('pnpm typecheck.\n\n')).toBe(true);
    });

    it('quotes the judged segment in the refusal and not the step beside it', () => {
        const instructions = 'Open the mixer and drag the reverb send to -6 dB.\npnpm lint is clean.';

        expect(narratingTestInstructionSegments(instructions)).toEqual(['pnpm lint is clean']);
        const message = refusal(() => assertObservableTestInstructions(instructions));
        expect(message).toMatch(REFUSAL_PREFIX);
        expect(message).toContain('"pnpm lint is clean"');
        expect(message).not.toContain('drag the reverb send');
    });

    it('bounds each quoted segment and counts the segments past the quoting limit', () => {
        const long = `pnpm lint ${'x'.repeat(200)}`;
        const instructions = [long, 'pnpm typecheck', 'cargo build', 'git status', 'pnpm knip'].join('\n');

        const message = refusal(() => assertObservableTestInstructions(instructions));
        expect(message).toContain(`"${long.slice(0, 120)}…"`);
        expect(message).not.toContain(long);
        expect(message).toContain('"pnpm typecheck", "cargo build" and 2 more');
        expect(message).not.toContain('git status');
    });

    it('composes the refusal from the sentence and the quoted segments alone when none is left to count', () => {
        const instructions = 'Open the mixer and drag the reverb send to -6 dB.\npnpm lint is clean.';

        expect(refusal(() => assertObservableTestInstructions(instructions))).toBe(
            `${REFUSAL}; judged: "pnpm lint is clean"`
        );
    });

    it('quotes a segment at the quoting bound whole and cuts a longer one by code point', () => {
        const atBound = `pnpm lint ${'x'.repeat(110)}`;
        const astral = `pnpm lint ${'𝄞'.repeat(115)}`;

        expect([...atBound]).toHaveLength(120);
        expect(refusal(() => assertObservableTestInstructions(atBound))).toBe(`${REFUSAL}; judged: "${atBound}"`);
        expect(refusal(() => assertObservableTestInstructions(astral))).toBe(
            `${REFUSAL}; judged: "pnpm lint ${'𝄞'.repeat(110)}…"`
        );
    });

    it('bounds the value in UTF-8 bytes, admitting a value exactly at the limit', () => {
        const step = 'Press Play and confirm the meter moves ';
        const atLimit = `${step}${'a'.repeat(PULL_REQUEST_BODY_BYTE_LIMIT - step.length)}`;
        const multiByte = `${step}${'é'.repeat(PULL_REQUEST_BODY_BYTE_LIMIT / 2)}`;
        const limitRefusal = `pull-request --test exceeds the ${PULL_REQUEST_BODY_BYTE_LIMIT}-byte pull-request body limit`;

        expect(Buffer.byteLength(atLimit, 'utf8')).toBe(PULL_REQUEST_BODY_BYTE_LIMIT);
        expect(() => assertObservableTestInstructions(atLimit)).not.toThrow();
        expect(refusal(() => assertObservableTestInstructions(`${atLimit}a`))).toBe(limitRefusal);
        // Under the limit in characters, over it in bytes.
        expect(multiByte.length).toBeLessThan(PULL_REQUEST_BODY_BYTE_LIMIT);
        expect(refusal(() => assertObservableTestInstructions(multiByte))).toBe(limitRefusal);
    });

    it.each([
        'Play the reverb clip and stop at bar 3. The tail is unchanged.',
        'Export the mixdown. The format is unchanged.',
        'Export the mixdown. Find the new file.',
        'Delete an EQ band. Node 2 is gone.',
        'Delete an EQ band. The node is unchanged.',
    ])('reads an unquoted English-word head as prose, not a command: %s', (instructions) => {
        expect(testInstructionsNarrateChecks(instructions)).toBe(false);
        expect(() => assertObservableTestInstructions(instructions)).not.toThrow();
    });

    it.each([
        'Open the mixer. Git diff is empty.',
        'Open the mixer. `diff` is empty.',
        'find . -name x',
        'make test',
        'Make test',
    ])('still refuses a tool head, a quoted head, or a command-shaped line: %s', (instructions) => {
        expect(testInstructionsNarrateChecks(instructions)).toBe(true);
        expect(refusal(() => assertObservableTestInstructions(instructions))).toMatch(REFUSAL_PREFIX);
    });

    it.each([
        // Past the lead, only the head mention launches these all-annotation sentences: a quoted
        // English-word head, one beside a command-shaped token, and a tool head by presence alone.
        ['a quoted English-word head mid-sentence', 'It is unchanged and `tail` is clean.'],
        ['an English-word head beside a flag mid-sentence', 'It is clean with tail -f.'],
        ['a bare tool head mid-sentence', 'Same with cargo.'],
        // An env assignment is command-shaped evidence beside an English-word lead.
        ['an English-word lead carrying an env assignment', 'env NO_HMR=1 electron .'],
        // The letter test that exempts stranded list markers reads upper-case letters too.
        ['an upper-case launch', 'PNPM DEV'],
    ])('refuses %s', (_label, instructions) => {
        expect(testInstructionsNarrateChecks(instructions)).toBe(true);
        expect(refusal(() => assertObservableTestInstructions(instructions))).toMatch(REFUSAL_PREFIX);
    });

    it.each([
        // The lead's edge punctuation strips before the English-word test, exactly as it does
        // before the command-head test, so a colon never turns the word into a launch.
        ['an English-word lead trailing a colon', 'Tail: 2 seconds.'],
        // A check family names a colon script: a bare word that merely starts with one is prose.
        ['a clip name starting with a check family', 'Rename the clip to test2 and confirm the label updates.'],
    ])('passes %s', (_label, step) => {
        expect(testInstructionsNarrateChecks(step)).toBe(false);
        expect(() => assertObservableTestInstructions(step)).not.toThrow();
    });

    it('refuses a value larger than a pull-request body before classifying it', () => {
        const oversized = `pnpm x ${'the '.repeat(300_000)}`;

        expect(refusal(() => assertObservableTestInstructions(oversized))).toBe(
            `pull-request --test exceeds the ${PULL_REQUEST_BODY_BYTE_LIMIT}-byte pull-request body limit`
        );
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
