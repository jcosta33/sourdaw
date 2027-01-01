import { describe, expect, it } from 'vitest';

import { composePublishBody } from '../prContract.ts';
import { publishLane } from '../publishLane.ts';

import {
    CLEANUP_LANE,
    DEFAULT_SUBJECT,
    DEFAULT_SUMMARY,
    ISSUE_LANE,
    TEST_INSTRUCTIONS,
    fakePort,
    otherAuthorLanes,
    worktree,
} from './helpers/publishLaneFixtures.ts';

describe('lane publish', () => {
    it('writes Closes #<issue> into the body when an issue is given', () => {
        const { port, bodies } = fakePort();

        publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY);

        expect(bodies.at(-1)).toContain('Closes #12');
        expect(bodies.at(-1)).toContain(`### 🎯 What does this PR do?\n${DEFAULT_SUMMARY}`);
        expect(bodies.at(-1)).not.toContain(`### 🎯 What does this PR do?\n${DEFAULT_SUBJECT}`);
        expect(bodies.at(-1)).toContain(`### 🧪 How to test\n${TEST_INSTRUCTIONS}`);
    });

    it('takes Closes #<issue> from the lane branch when no issue argument is given', () => {
        const { port, calls, bodies } = fakePort({
            trees: [...otherAuthorLanes(), worktree()],
            cwd: `${ISSUE_LANE}/scripts`,
        });

        expect(publishLane(undefined, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toBe(88);
        expect(calls).toContain('issueExists:12');
        expect(calls).toContain('push:agent/12/work');
        expect(bodies.at(-1)).toContain('Closes #12');
    });

    it('refuses a branch-derived issue that does not exist before mutating the lane or pull request', () => {
        const { port, calls } = fakePort({
            trees: [...otherAuthorLanes(), worktree()],
            cwd: ISSUE_LANE,
            issueExists: false,
        });

        expect(() => publishLane(undefined, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toThrow(
            /issue #12 does not exist/
        );
        expect(calls).toContain('issueExists:12');
        expect(calls.some((call) => call.startsWith('push:'))).toBe(false);
        expect(calls.some((call) => call.startsWith('create:') || call.startsWith('edit:'))).toBe(false);
    });

    it('references a campaign issue without closing it', () => {
        const { port, bodies } = fakePort();

        publishLane(12, port, 'relates', TEST_INSTRUCTIONS, DEFAULT_SUMMARY);

        expect(bodies.at(-1)).toContain('Related #12');
        expect(bodies.at(-1)).not.toContain('Closes #12');
    });

    it('takes the related issue from the lane branch', () => {
        const { port, bodies } = fakePort({
            trees: [...otherAuthorLanes(), worktree()],
            cwd: `${ISSUE_LANE}/scripts`,
        });

        publishLane(undefined, port, 'relates', TEST_INSTRUCTIONS, DEFAULT_SUMMARY);

        expect(bodies.at(-1)).toContain('Related #12');
    });

    it('preserves Related on a later flagless update', () => {
        const { port, bodies } = fakePort({
            existing: 41,
            existingBody: composePublishBody(12, DEFAULT_SUBJECT, DEFAULT_SUMMARY, TEST_INSTRUCTIONS, 'relates'),
        });

        publishLane(12, port);

        expect(bodies.at(-1)).toContain('Related #12');
        expect(bodies.at(-1)).not.toContain('Closes #12');
    });

    it('preserves Closes on a later flagless update', () => {
        const { port, bodies } = fakePort({
            existing: 41,
            existingBody: composePublishBody(12, DEFAULT_SUBJECT, DEFAULT_SUMMARY, TEST_INSTRUCTIONS),
        });

        publishLane(12, port);

        expect(bodies.at(-1)).toContain('Closes #12');
        expect(bodies.at(-1)).not.toContain('Related #12');
    });

    it('recomposes the Related section from Closes on a flagless update whose existing body carries extra Related lines', () => {
        const { port, bodies } = fakePort({
            existing: 41,
            existingBody: composePublishBody(12, DEFAULT_SUBJECT, DEFAULT_SUMMARY, TEST_INSTRUCTIONS).replace(
                'Closes #12',
                'Closes #12\nRelated #7\nRelated #9'
            ),
        });

        publishLane(12, port);

        const relatedSection = bodies.at(-1)?.split('### 📌 Related issues & additional notes\n')[1]?.trim();
        expect(relatedSection).toBe('Closes #12');
    });

    it('preserves existing additional prose notes on flagless and --relates updates', () => {
        const notes = [
            'Evidence summary:',
            '  - Observed sample peak stayed below -1.2 dBFS.',
            '    - Nested detail stays indented.',
            '',
            '<!-- review-anchor:evidence -->',
        ].join('\n');
        const existingBody =
            `### 🎯 What does this PR do?\n${DEFAULT_SUMMARY}\n\n` +
            `### 🧪 How to test\n${TEST_INSTRUCTIONS}\n\n` +
            `### 📌 Related issues & additional notes\nCloses #12\n\n${notes}\n`;

        const flagless = fakePort({ existing: 41, existingBody });
        publishLane(12, flagless.port);
        const firstComposed = flagless.bodies.at(-1);
        expect(firstComposed).toBe(existingBody);

        const repeat = fakePort({ existing: 41, existingBody: firstComposed });
        publishLane(12, repeat.port);
        expect(repeat.bodies.at(-1)).toBe(firstComposed);

        const relates = fakePort({ existing: 41, existingBody });
        publishLane(12, relates.port, 'relates');
        expect(relates.bodies.at(-1)).toBe(existingBody.replace('Closes #12', 'Related #12'));

        const updatedSummary = 'Preserve evidence notes across every body recomposition.';
        const updatedTest = 'Re-publish an existing pull request and verify its notes stay intact.';
        const replaced = fakePort({ existing: 41, existingBody });
        publishLane(12, replaced.port, 'relates', updatedTest, updatedSummary);
        expect(replaced.bodies.at(-1)).toBe(
            `### 🎯 What does this PR do?\n${updatedSummary}\n\n` +
                `### 🧪 How to test\n${updatedTest}\n\n` +
                `### 📌 Related issues & additional notes\nRelated #12\n\n${notes}\n`
        );
    });

    it('preserves additional notes on issueless updates and legacy Related tickets headings', () => {
        const notes = 'Audit note:\n  - Retained across update.';
        const issuelessBody =
            `### 🎯 What does this PR do?\n${DEFAULT_SUMMARY}\n\n` +
            `### 🧪 How to test\n${TEST_INSTRUCTIONS}\n\n` +
            `### 📌 Related issues & additional notes\nNone.\n\n${notes}\n`;
        const issueless = fakePort({
            trees: [...otherAuthorLanes(), worktree({ path: CLEANUP_LANE, branch: 'agent/cleanup' })],
            cwd: CLEANUP_LANE,
            existing: 41,
            existingBody: issuelessBody,
        });
        publishLane(undefined, issueless.port);
        expect(issueless.bodies.at(-1)).toBe(issuelessBody);

        const legacyBody =
            `### 🎯 What does this PR do?\n${DEFAULT_SUMMARY}\n\n` +
            `### 🧪 How to test\n${TEST_INSTRUCTIONS}\n\n` +
            `### 📌 Related tickets & additional notes\nCloses #12\n\n${notes}\n`;
        const legacy = fakePort({ existing: 41, existingBody: legacyBody });
        publishLane(12, legacy.port);
        expect(legacy.bodies.at(-1)).toBe(
            legacyBody.replace('### 📌 Related tickets & additional notes', '### 📌 Related issues & additional notes')
        );
    });

    it('refuses an oversized existing PR body with additional notes before any remote mutation', () => {
        const longSummary = `Summary detail: ${'Keep complete evidence context. '.repeat(16)}`.trim();
        const longTest =
            `Verification steps: ${'Inspect the published pull-request body carefully. '.repeat(14)}`.trim();
        const noteBody = `Evidence log:\n${'Measured steady output across repeated passes.\n'.repeat(75)}`.trimEnd();
        const existingBody =
            `### 🎯 What does this PR do?\n${longSummary}\n\n` +
            `### 🧪 How to test\n${longTest}\n\n` +
            `### 📌 Related tickets & additional notes\nCloses #12\n\n${noteBody}\n`;
        const originalBytes = Buffer.byteLength(existingBody, 'utf8');
        expect(originalBytes).toBeGreaterThan(4000);
        expect(originalBytes).toBeLessThan(5200);

        for (const relationship of [undefined, 'relates'] as const) {
            const { port, calls } = fakePort({ existing: 41, existingBody });
            expect(() => publishLane(12, port, relationship)).toThrow(/4000 bytes.*PR comment/s);
            expect(calls.some((call) => /^(?:push:|create:|edit:|label:|metaEdit:|projectEdit:)/.test(call))).toBe(
                false
            );
        }

        const shortened = fakePort({ existing: 41, existingBody });
        const shortSummary = 'Compact summary preserving notes.';
        const shortTest = 'Inspect the PR body and confirm all notes remain.';
        publishLane(12, shortened.port, 'relates', shortTest, shortSummary);
        const written = shortened.bodies.at(-1) ?? '';
        expect(Buffer.byteLength(written, 'utf8')).toBeLessThanOrEqual(4000);
        expect(written).toContain(`Related #12\n\n${noteBody}\n`);
    });

    it.each([
        [
            'preamble before What',
            `Stray preamble\n\n### 🎯 What does this PR do?\n${DEFAULT_SUMMARY}\n\n` +
                `### 🧪 How to test\n${TEST_INSTRUCTIONS}\n\n### 📌 Related issues & additional notes\nCloses #12\n`,
            undefined,
            undefined,
            undefined,
            /unsupported preamble/,
        ],
        [
            'non-None retired Screenshots content',
            `### 🎯 What does this PR do?\n${DEFAULT_SUMMARY}\n\n` +
                `### 🧪 How to test\n${TEST_INSTRUCTIONS}\n\n` +
                `### 🖼️ Screenshots\nKeep this caption.\n\n### 📌 Related issues & additional notes\nCloses #12\n`,
            undefined,
            undefined,
            undefined,
            /content under retired/,
        ],
        [
            'missing Related section with explicit flags',
            `### 🎯 What does this PR do?\n${DEFAULT_SUMMARY}\n\n### 🧪 How to test\n${TEST_INSTRUCTIONS}\n`,
            'relates',
            TEST_INSTRUCTIONS,
            DEFAULT_SUMMARY,
            /exactly one Related issues section/,
        ],
        [
            'foreign closing keyword inside notes on --relates',
            `### 🎯 What does this PR do?\n${DEFAULT_SUMMARY}\n\n` +
                `### 🧪 How to test\n${TEST_INSTRUCTIONS}\n\n` +
                `### 📌 Related issues & additional notes\nRelated #12\nCloses #99\n`,
            'relates',
            undefined,
            undefined,
            /unexpected issue-closing references/,
        ],
        [
            'inline template heading inside Related notes',
            `### 🎯 What does this PR do?\n${DEFAULT_SUMMARY}\n\n` +
                `### 🧪 How to test\n${TEST_INSTRUCTIONS}\n\n` +
                `### 📌 Related issues & additional notes\nCloses #12\n\nMention \`### 🎯 What does this PR do?\` here.\n`,
            undefined,
            undefined,
            undefined,
            /unsupported content after Related issues section/,
        ],
        [
            'fenced Related line inside Related notes',
            `### 🎯 What does this PR do?\n${DEFAULT_SUMMARY}\n\n` +
                `### 🧪 How to test\n${TEST_INSTRUCTIONS}\n\n` +
                `### 📌 Related issues & additional notes\nCloses #12\n\n\`\`\`text\nRelated #7\n\`\`\`\n`,
            undefined,
            undefined,
            undefined,
            /canonical issue relationship/,
        ],
    ] as const)(
        'refuses unsupported existing body (%s) before any remote mutation',
        (_label, existingBody, relationship, testInstructions, summary, pattern) => {
            const { port, calls } = fakePort({ existing: 41, existingBody });
            expect(() => publishLane(12, port, relationship, testInstructions, summary)).toThrow(pattern);
            expect(calls.some((call) => /^(?:push:|create:|edit:|label:|metaEdit:|projectEdit:)/.test(call))).toBe(
                false
            );
        }
    );

    it('skips recovering a relationship from a body naming a different issue when --relates is explicit', () => {
        const { port, bodies } = fakePort({
            existing: 41,
            existingBody: composePublishBody(7, DEFAULT_SUBJECT, DEFAULT_SUMMARY, TEST_INSTRUCTIONS, 'relates'),
        });

        publishLane(12, port, 'relates');

        const relatedSection = bodies.at(-1)?.split('### 📌 Related issues & additional notes\n')[1]?.trim();
        expect(relatedSection).toBe('Related #12');
    });

    it('still refuses that same body on a flagless update, which must recover the lane-issue relationship', () => {
        const { port, calls } = fakePort({
            existing: 41,
            existingBody: composePublishBody(7, DEFAULT_SUBJECT, DEFAULT_SUMMARY, TEST_INSTRUCTIONS, 'relates'),
        });

        expect(() => publishLane(12, port)).toThrow('pull-request body must contain exactly one relationship to #12');
        expect(calls.some((call) => call.startsWith('push:'))).toBe(false);
        expect(calls.some((call) => call.startsWith('edit:'))).toBe(false);
    });

    it('preserves valid existing test instructions when --test is omitted', () => {
        const existingInstructions = 'Open the settings panel and confirm the new control is visible.';
        const { port, bodies } = fakePort({
            existing: 41,
            existingBody: composePublishBody(12, DEFAULT_SUBJECT, DEFAULT_SUMMARY, existingInstructions),
        });

        publishLane(12, port);

        expect(bodies.at(-1)).toContain(`### 🧪 How to test\n${existingInstructions}`);
    });

    it('preserves a valid existing What section when --summary is omitted', () => {
        const existingSummary = 'Name each authored change so reviewers can see who wrote it.';
        const { port, bodies } = fakePort({
            existing: 41,
            existingBody: composePublishBody(12, DEFAULT_SUBJECT, existingSummary, TEST_INSTRUCTIONS),
        });

        publishLane(12, port);

        expect(bodies.at(-1)).toContain(`### 🎯 What does this PR do?\n${existingSummary}`);
        expect(bodies.at(-1)).not.toContain(DEFAULT_SUMMARY);
    });

    it('updates existing test instructions when --test is supplied', () => {
        const updatedInstructions = 'Run the publisher CLI and confirm the updated instructions appear.';
        const { port, bodies } = fakePort({
            existing: 41,
            existingBody: composePublishBody(12, DEFAULT_SUBJECT, DEFAULT_SUMMARY, TEST_INSTRUCTIONS),
        });

        publishLane(12, port, undefined, updatedInstructions);

        expect(bodies.at(-1)).toContain(`### 🧪 How to test\n${updatedInstructions}`);
        expect(bodies.at(-1)).not.toContain(TEST_INSTRUCTIONS);
    });

    it('updates the existing What section when --summary is supplied', () => {
        const updatedSummary = 'Describe the change for a teammate who was not in the session.';
        const { port, bodies } = fakePort({
            existing: 41,
            existingBody: composePublishBody(12, DEFAULT_SUBJECT, DEFAULT_SUMMARY, TEST_INSTRUCTIONS),
        });

        publishLane(12, port, undefined, undefined, updatedSummary);

        expect(bodies.at(-1)).toContain(`### 🎯 What does this PR do?\n${updatedSummary}`);
        expect(bodies.at(-1)).not.toContain(DEFAULT_SUMMARY);
    });

    it('changes a valid existing relationship only when requested', () => {
        const { port, bodies } = fakePort({
            existing: 41,
            existingBody: composePublishBody(12, DEFAULT_SUBJECT, DEFAULT_SUMMARY, TEST_INSTRUCTIONS),
        });

        publishLane(12, port, 'relates');

        expect(bodies.at(-1)).toContain('Related #12');
        expect(bodies.at(-1)).not.toContain('Closes #12');
    });

    it('validates existing state before an explicit relationship change', () => {
        const { port, calls } = fakePort({ existing: 41, existingBody: 'None.' });

        // --relates is explicit, so nothing recovers a relationship from this body; the update
        // still needs a valid existing How-to-test section to fill in the omitted --test flag.
        expect(() => publishLane(12, port, 'relates')).toThrow(/is missing: ### 🧪 How to test/);
        expect(calls.some((call) => call.startsWith('push:'))).toBe(false);
        expect(calls.some((call) => call.startsWith('edit:'))).toBe(false);
    });

    it('validates existing state before a flagless update', () => {
        const { port, calls } = fakePort({ existing: 41, existingBody: null });

        expect(() => publishLane(12, port)).toThrow(/body is unreadable/);
        expect(calls.some((call) => call.startsWith('push:'))).toBe(false);
        expect(calls.some((call) => call.startsWith('edit:'))).toBe(false);
    });

    it('refuses an existing pull request whose title is unreadable', () => {
        const { port, calls } = fakePort({ existing: 41, existingTitle: null });

        expect(() => publishLane(12, port)).toThrow(/title is unreadable/);
        expect(calls.some((call) => call.startsWith('push:'))).toBe(false);
        expect(calls.some((call) => call.startsWith('edit:'))).toBe(false);
    });

    it('rejects mixed None and issue relationships before mutation', () => {
        const { port, calls } = fakePort({
            existing: 41,
            existingBody: '### 📌 Related issues & additional notes\nNone.\nCloses #12',
        });

        expect(() => publishLane(12, port)).toThrow(/exactly one relationship/);
        expect(calls.some((call) => call.startsWith('push:'))).toBe(false);
        expect(calls.some((call) => call.startsWith('edit:'))).toBe(false);
    });

    it('validates an existing issueless pull request', () => {
        const { port, calls } = fakePort({
            trees: [...otherAuthorLanes(), worktree({ path: CLEANUP_LANE, branch: 'agent/cleanup' })],
            cwd: CLEANUP_LANE,
            existing: 41,
            existingBody: '### 📌 Related issues & additional notes\nCloses #12',
        });

        expect(() => publishLane(undefined, port)).toThrow(/issueless pull-request body/);
        expect(calls.some((call) => call.startsWith('push:'))).toBe(false);
        expect(calls.some((call) => call.startsWith('edit:'))).toBe(false);
    });

    it('preserves None on a later issueless update', () => {
        const { port, bodies } = fakePort({
            trees: [...otherAuthorLanes(), worktree({ path: CLEANUP_LANE, branch: 'agent/cleanup' })],
            cwd: CLEANUP_LANE,
            existing: 41,
            existingBody: composePublishBody(undefined, DEFAULT_SUBJECT, DEFAULT_SUMMARY, TEST_INSTRUCTIONS),
        });

        publishLane(undefined, port);

        expect(bodies.at(-1)).toContain('### 📌 Related issues & additional notes\nNone.');
        expect(bodies.at(-1)).not.toContain('Closes #');
        expect(bodies.at(-1)).not.toContain('Related #');
    });

    it('rejects --relates on an issueless lane', () => {
        const { port } = fakePort({
            trees: [...otherAuthorLanes(), worktree({ path: CLEANUP_LANE, branch: 'agent/cleanup' })],
            cwd: CLEANUP_LANE,
        });

        expect(() => publishLane(undefined, port, 'relates')).toThrow(/requires an issue lane/);
    });
});
