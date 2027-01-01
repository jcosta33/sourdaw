import { describe, expect, it } from 'vitest';

import { composePublishBody } from '../prContract.ts';
import { PRODUCT_SCOPE_PREFIXES, isProductScopeChange, publishLane } from '../publishLane.ts';

import {
    COMMAND_ONLY_TEST,
    DEFAULT_SUBJECT,
    DEFAULT_SUMMARY,
    PRODUCT_SCOPE_PATH,
    PRODUCT_SCOPE_PREFIXES_UNDER_TEST,
    fakePort,
} from './helpers/publishLaneFixtures.ts';

import type { ReviewChangedPath } from '../reviewDiffSummary.ts';

describe('lane publish', () => {
    it('publishes a product-scope change when --test contains command-like prose', () => {
        const { port, calls, bodies } = fakePort({ changedPaths: [PRODUCT_SCOPE_PATH] });

        expect(publishLane(12, port, undefined, COMMAND_ONLY_TEST, DEFAULT_SUMMARY)).toBe(88);

        expect(calls).toContain('push:agent/12/work');
        expect(bodies.at(-1)).toContain(`### 🧪 How to test\n${COMMAND_ONLY_TEST}`);
    });

    it('publishes a product-scope change whose --test teaches an observable step', () => {
        const { port, calls, bodies } = fakePort({ changedPaths: [PRODUCT_SCOPE_PATH] });
        const observable = 'Open the arrangement view and confirm the new clip handle renders.';

        expect(publishLane(12, port, undefined, observable, DEFAULT_SUMMARY)).toBe(88);

        expect(calls).toContain('push:agent/12/work');
        expect(bodies.at(-1)).toContain(`### 🧪 How to test\n${observable}`);
    });

    describe('screenshots in --test', () => {
        const attachment = 'https://github.com/user-attachments/assets/12345678-1234-4abc-89ab-123456789abc';
        const screenshot = `![Mixer showing output meters for the tracks Kick and CI.](${attachment})`;
        const pastedScreenshot = `<img width="540" alt="Mixer output meters" src="${attachment}">`;
        const instructions = [
            '1. Open the mixer and confirm the left and right output meters are visible.',
            '',
            `   ${screenshot}`,
            '',
            '2. Start playback and confirm both meters move.',
        ].join('\n');

        it('publishes an attachment with its alt text and placement intact', () => {
            const { port, bodies } = fakePort({ changedPaths: [PRODUCT_SCOPE_PATH] });

            expect(publishLane(12, port, undefined, instructions, DEFAULT_SUMMARY)).toBe(88);

            expect(bodies.at(-1)).toContain(
                `### 🧪 How to test\n${instructions}\n\n### 📌 Related issues & additional notes`
            );
        });

        it.each([
            ['Markdown', instructions],
            ['HTML from GitHub paste', instructions.replace(screenshot, pastedScreenshot)],
        ])('preserves an existing %s screenshot when --test is omitted', (_format, savedInstructions) => {
            const { port, bodies } = fakePort({
                existing: 41,
                existingBody: composePublishBody(12, DEFAULT_SUBJECT, DEFAULT_SUMMARY, savedInstructions),
                changedPaths: [PRODUCT_SCOPE_PATH],
            });

            expect(publishLane(12, port)).toBe(41);

            expect(bodies.at(-1)).toContain(
                `### 🧪 How to test\n${savedInstructions}\n\n### 📌 Related issues & additional notes`
            );
        });

        it.each([
            ['numbered list', `1. ![Mixer output meters](${attachment})\n2. ![Track controls](${attachment})`],
            ['linked image', `[![Mixer output meters](${attachment})](${attachment})`],
        ])('refuses an image-only %s before any branch push', (_format, imagesOnly) => {
            const { port, calls } = fakePort({ changedPaths: [PRODUCT_SCOPE_PATH] });

            expect(() => publishLane(12, port, undefined, imagesOnly, DEFAULT_SUMMARY)).toThrow(/written test steps/);
            expect(calls.some((call) => call.startsWith('push:'))).toBe(false);
        });

        it('preserves ordinary links and quoted examples in its written steps', () => {
            const { port, bodies } = fakePort({ changedPaths: [PRODUCT_SCOPE_PATH] });
            const steps =
                'Open the [mixer](https://example.org/help/mixer) and confirm the track named `![Lead](lead.png)` appears.';

            expect(publishLane(12, port, undefined, steps, DEFAULT_SUMMARY)).toBe(88);

            expect(bodies.at(-1)).toContain(steps);
        });

        it('accepts a valid screenshot alongside written steps that mention a command', () => {
            const { port, bodies } = fakePort({ changedPaths: [PRODUCT_SCOPE_PATH] });
            const steps = `\`pnpm typecheck\` ${screenshot}`;

            expect(publishLane(12, port, undefined, steps, DEFAULT_SUMMARY)).toBe(88);
            expect(bodies.at(-1)).toContain(steps);
        });

        it.each([
            ['empty alt text', `![](${attachment})`],
            ['HTML from GitHub paste', pastedScreenshot],
            ['a Markdown reference', `![Mixer output meters][mixer]\n\n[mixer]: ${attachment}`],
            ['an external image host', '![Output meters](https://example.org/meter.png)'],
            [
                'a host that resembles GitHub',
                `![Output meters](${attachment.replace('github.com', 'github.com.example.org')})`,
            ],
        ])('refuses a screenshot with %s before any branch push', (_case, image) => {
            const { port, calls } = fakePort({ changedPaths: [PRODUCT_SCOPE_PATH] });
            const steps = `Open the mixer and confirm both meters appear.\n\n${image}`;

            expect(() => publishLane(12, port, undefined, steps, DEFAULT_SUMMARY)).toThrow(
                /alt text.*GitHub attachment URL/
            );
            expect(calls.some((call) => call.startsWith('push:'))).toBe(false);
        });
    });

    it('accepts an explicit command-like --test on a product-scope update of an existing pull request', () => {
        const { port, calls, bodies } = fakePort({ existing: 41, changedPaths: [PRODUCT_SCOPE_PATH] });

        expect(publishLane(12, port, undefined, COMMAND_ONLY_TEST)).toBe(41);

        expect(calls).toContain('edit:41');
        expect(bodies.at(-1)).toContain(`### 🧪 How to test\n${COMMAND_ONLY_TEST}`);
    });

    it('preserves a body verbatim through a product-scope update without re-judging it', () => {
        // The preserved body is command-only on purpose: keying the gate on the resolved value
        // instead of the flag would re-judge it and redden this update, which must succeed with
        // the in-flight pull request's How-to-test carried through untouched.
        const { port, calls, bodies } = fakePort({
            existing: 41,
            existingBody: composePublishBody(12, DEFAULT_SUBJECT, DEFAULT_SUMMARY, COMMAND_ONLY_TEST),
            changedPaths: [PRODUCT_SCOPE_PATH],
        });

        expect(publishLane(12, port)).toBe(41);

        expect(calls).toContain('edit:41');
        expect(bodies.at(-1)).toContain(`### 🧪 How to test\n${COMMAND_ONLY_TEST}`);
    });

    it('drops the retired Screenshots block when it re-composes an older body', () => {
        const preservedTest = 'Open the arrangement view and confirm the new clip handle renders.';
        const legacyBody =
            `### 🎯 What does this PR do?\n${DEFAULT_SUMMARY}\n\n### 🧪 How to test\n${preservedTest}\n\n` +
            '### 🖼️ Screenshots\nNone.\n\n### 📌 Related issues & additional notes\nCloses #12\n';
        const { port, calls, bodies } = fakePort({ existing: 41, existingBody: legacyBody });
        const summary = 'Keep VCS identity records so every authored change names its writer.';

        expect(publishLane(12, port, undefined, undefined, summary)).toBe(41);

        expect(calls).toContain('edit:41');
        expect(bodies.at(-1)).toBe(
            `### 🎯 What does this PR do?\n${summary}\n\n### 🧪 How to test\n${preservedTest}\n\n` +
                '### 📌 Related issues & additional notes\nCloses #12\n'
        );
    });

    it('pins the product-scope prefix inventory the gate classifies by', () => {
        expect([...PRODUCT_SCOPE_PREFIXES]).toEqual(PRODUCT_SCOPE_PREFIXES_UNDER_TEST);
    });

    it('skips the gate for test files under a product tree', () => {
        const { port, calls } = fakePort({
            changedPaths: [
                { path: 'src/modules/AiRuntime/x.spec.ts', group: 'tests', added: 1, deleted: 0, binary: false },
            ],
        });

        expect(publishLane(12, port, undefined, COMMAND_ONLY_TEST, DEFAULT_SUMMARY)).toBe(88);
        expect(calls).toContain('push:agent/12/work');
    });

    it('skips the gate for docs under a product tree', () => {
        const { port, calls } = fakePort({
            changedPaths: [{ path: 'electron/README.md', group: 'docs', added: 1, deleted: 0, binary: false }],
        });

        expect(publishLane(12, port, undefined, COMMAND_ONLY_TEST, DEFAULT_SUMMARY)).toBe(88);
        expect(calls).toContain('push:agent/12/work');
    });

    it('publishes a command-only --test when a rename touches no product tree on either side', () => {
        const { port } = fakePort({
            changedPaths: [
                {
                    path: 'src/utils/relay.ts',
                    group: 'handwritten',
                    added: 2,
                    deleted: 1,
                    binary: false,
                    previous: { path: 'src/helpers/relay.ts', group: 'handwritten' },
                },
            ],
        });

        expect(publishLane(12, port, undefined, COMMAND_ONLY_TEST, DEFAULT_SUMMARY)).toBe(88);
    });

    it('fires the gate on an unedited rename’s product source, and not on its destination alone', () => {
        const moved: ReviewChangedPath = {
            path: 'scripts/router.ts',
            group: 'handwritten',
            added: 0,
            deleted: 0,
            binary: false,
            previous: { path: 'electron/ipc/router.ts', group: 'handwritten' },
        };

        expect(isProductScopeChange([moved])).toBe(true);
        // The destination-only view of the same record must not fire: the source path is what the
        // fix adds, so this contrast is what a reverted fix reddens.
        expect(isProductScopeChange([{ ...moved, previous: undefined }])).toBe(false);
    });
});
