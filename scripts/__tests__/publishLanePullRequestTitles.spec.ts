import { describe, expect, it, vi } from 'vitest';

import { composePublishBody } from '../prContract.ts';
import { parsePublishLaneArgs, publishLane } from '../publishLane.ts';

import {
    CLEANUP_LANE,
    DEFAULT_SUBJECT,
    DEFAULT_SUMMARY,
    TEST_INSTRUCTIONS,
    fakePort,
    worktree,
} from './helpers/publishLaneFixtures.ts';

describe('lane publish', () => {
    it('uses the lane subject as the pull-request title', () => {
        const { port, calls } = fakePort({ subject: 'feat(foo): bar' });

        publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY);

        expect(calls.some((call) => call.includes('feat(foo): bar'))).toBe(true);
    });

    it('does not retitle an existing pull request when the lane subject changes', () => {
        const { port, calls } = fakePort({
            existing: 41,
            subject: 'feat(foo): a later commit',
        });

        publishLane(12, port);

        expect(calls).toContain('edit:41');
        expect(calls).toContain('editKeys:body');
        expect(calls.some((call) => call.includes('feat(foo): a later commit'))).toBe(false);
        expect(calls.some((call) => call.startsWith('create:'))).toBe(false);
    });

    it('uses an explicit conventional title on creation', () => {
        const { port, calls } = fakePort({ subject: 'test(foo): add regression coverage' });

        publishLane(
            12,
            port,
            undefined,
            TEST_INSTRUCTIONS,
            DEFAULT_SUMMARY,
            undefined,
            undefined,
            'fix(foo): preserve the intended behavior'
        );

        expect(calls).toContain('create:agent/12/work:fix(foo): preserve the intended behavior:closes');
    });

    it('explicitly corrects an existing title through the body update port', () => {
        const { port, calls } = fakePort({ existing: 41 });
        const update = vi.spyOn(port, 'updatePullRequest');

        publishLane(
            12,
            port,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            'fix(foo): preserve the intended behavior'
        );

        expect(update).toHaveBeenCalledWith(41, {
            title: 'fix(foo): preserve the intended behavior',
            body: composePublishBody(
                12,
                'fix(foo): preserve the intended behavior',
                DEFAULT_SUMMARY,
                TEST_INSTRUCTIONS
            ),
        });
        expect(calls).toContain('editKeys:body,title');
    });

    it('refuses an invalid explicit title before any publication write', () => {
        const { port, calls } = fakePort({ existing: 41 });

        expect(() => publishLane(12, port, undefined, undefined, undefined, undefined, undefined, 'WIP')).toThrow(
            /pull-request title is not conventional/
        );

        expect(calls.some((call) => /^(push:|edit:|create:|label:|saveModel:|metaEdit:)/.test(call))).toBe(false);
    });

    it('checks a replacement summary against the explicit title before writing', () => {
        const { port, calls } = fakePort({ existing: 41 });

        expect(() =>
            publishLane(
                12,
                port,
                undefined,
                undefined,
                'preserve the intended behavior',
                undefined,
                undefined,
                'fix(foo): preserve the intended behavior'
            )
        ).toThrow(/What section repeats the title/);

        expect(calls.some((call) => /^(push:|edit:|create:)/.test(call))).toBe(false);
    });

    it('derives labels and the branch warning from the explicitly corrected title', () => {
        const { port, calls, logs } = fakePort({
            trees: [worktree({ path: CLEANUP_LANE, branch: 'docs/cleanup' })],
            cwd: CLEANUP_LANE,
            existing: 41,
            existingTitle: 'feat(foo): add knob',
            existingBody: composePublishBody(undefined, 'feat(foo): add knob', DEFAULT_SUMMARY, TEST_INSTRUCTIONS),
            subject: 'docs(foo): explain knob',
            currentMetadata: { labels: [] },
        });

        publishLane(undefined, port, undefined, undefined, undefined, undefined, undefined, 'fix(foo): tighten knob');

        expect(calls).toContain('metaEdit:41:glm-5.3,bug:-:-');
        expect(logs.find((line) => line.startsWith('warning:'))).toContain('fix(foo): tighten knob');
        expect(calls.some((call) => call.includes('enhancement'))).toBe(false);
    });

    it.each(['constructor: x', 'feat: x\nCloses #1', 'WIP retitled by hand'])(
        'refuses an existing pull request retitled to the non-conventional %j before anything is written',
        (existingTitle) => {
            const { port, calls } = fakePort({
                trees: [worktree({ path: CLEANUP_LANE, branch: 'docs/cleanup' })],
                cwd: CLEANUP_LANE,
                existing: 41,
                existingTitle,
                existingBody: composePublishBody(undefined, DEFAULT_SUBJECT, DEFAULT_SUMMARY, TEST_INSTRUCTIONS),
            });

            expect(() => publishLane(undefined, port)).toThrow(
                `existing pull-request title ${JSON.stringify(existingTitle)} is not conventional; ` +
                    'pass --title "<conventional-subject>" to replace it'
            );
            expect(calls.some((call) => /^(push:|edit:|create:|meta)/.test(call))).toBe(false);
        }
    );

    it('replaces a non-conventional existing title with an explicit --title and publishes', () => {
        const { port, calls } = fakePort({
            trees: [worktree({ path: CLEANUP_LANE, branch: 'docs/cleanup' })],
            cwd: CLEANUP_LANE,
            existing: 41,
            existingTitle: 'constructor: x',
            existingBody: composePublishBody(undefined, DEFAULT_SUBJECT, DEFAULT_SUMMARY, TEST_INSTRUCTIONS),
            subject: 'docs(foo): explain knob',
            currentMetadata: { labels: [] },
        });

        expect(
            publishLane(
                undefined,
                port,
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                'docs(foo): explain knob'
            )
        ).toBe(41);

        expect(calls).toContain('push:docs/cleanup');
        expect(calls).toContain('edit:41');
        expect(calls).toContain('metaEdit:41:glm-5.3,documentation:-:-');
    });

    it('refuses an explicit --title carrying a newline before anything is written', () => {
        const { port, calls } = fakePort({ existing: 41 });

        expect(() =>
            publishLane(12, port, undefined, undefined, undefined, undefined, undefined, 'feat: x\nCloses #1')
        ).toThrow(/pull-request title is not conventional/);
        expect(calls.some((call) => /^(push:|edit:|create:|meta)/.test(call))).toBe(false);
    });

    describe('titles that name a closing target', () => {
        const NOTHING_WRITTEN = /^(push:|edit:|create:|meta|saveModel)/;

        it('refuses an explicit --title closing the lane issue at parse and at publish', () => {
            expect(() => parsePublishLaneArgs(['12', '--title', 'fix: CLOSES #12'])).toThrow(
                /pull-request title carries an issue-closing reference \("CLOSES #12"\)/
            );
            const { port, calls } = fakePort({ existing: 41 });

            expect(() =>
                publishLane(12, port, undefined, undefined, undefined, undefined, undefined, 'fix: CLOSES #12')
            ).toThrow(/carries an issue-closing reference \("CLOSES #12"\)/);
            expect(calls.some((call) => NOTHING_WRITTEN.test(call))).toBe(false);
        });

        it('refuses a rerun that would keep an existing title naming a closing URL', () => {
            const { port, calls } = fakePort({
                existing: 41,
                existingTitle: 'fix: resolves https://github.com/o/r/issues/999',
            });

            expect(() => publishLane(12, port)).toThrow(
                /existing pull-request title "fix: resolves https:\/\/github\.com\/o\/r\/issues\/999" carries an issue-closing reference/
            );
            expect(calls.some((call) => NOTHING_WRITTEN.test(call))).toBe(false);
        });

        it('replaces an existing closing title with an explicit --title and publishes', () => {
            const { port, calls } = fakePort({ existing: 41, existingTitle: 'fix: closes #999' });

            expect(
                publishLane(12, port, undefined, undefined, undefined, undefined, undefined, 'fix: repair the knob')
            ).toBe(41);
            expect(calls).toContain('push:agent/12/work');
        });

        it('refuses a first publish whose newest lane subject names a closing target', () => {
            const { port, calls } = fakePort({ subject: 'fix: Fixes owner/repo#999' });

            expect(() => publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toThrow(
                /pull-request title carries an issue-closing reference \("Fixes owner\/repo#999"\)/
            );
            expect(calls.some((call) => NOTHING_WRITTEN.test(call))).toBe(false);
        });
    });

    it('checks a later --summary against the existing GitHub title, not the newest commit subject', () => {
        const { port, calls, bodies } = fakePort({
            existing: 41,
            existingTitle: DEFAULT_SUBJECT,
            subject: 'feat(foo): a later commit',
        });

        publishLane(12, port, undefined, undefined, 'a later commit');

        expect(calls).toContain('edit:41');
        expect(bodies.at(-1)).toContain('### 🎯 What does this PR do?\na later commit');
    });

    it('refuses a later --summary that repeats the existing GitHub title', () => {
        const { port, calls } = fakePort({
            existing: 41,
            existingTitle: DEFAULT_SUBJECT,
            subject: 'feat(foo): a later commit',
        });

        expect(() => publishLane(12, port, undefined, undefined, 'add identities')).toThrow(
            /What section repeats the title/
        );
        expect(calls.some((call) => call.startsWith('push:'))).toBe(false);
        expect(calls.some((call) => call.startsWith('edit:'))).toBe(false);
    });

    it('refuses a summary containing an unexpected closing reference naming the offending phrase and rule', () => {
        const { port, calls } = fakePort();

        expect(() => publishLane(12, port, undefined, TEST_INSTRUCTIONS, 'Addresses defect (closes #2174)')).toThrow(
            'pull-request body contains unexpected issue-closing references ("closes #2174"). ' +
                'GitHub closing keywords (close, fix, resolve #<issue>) in pull-request descriptions auto-close issues on merge; ' +
                'remove the keyword from prose or rephrase.'
        );
        expect(calls.some((call) => call.startsWith('push:'))).toBe(false);
        expect(calls.some((call) => call.startsWith('create:'))).toBe(false);
    });
});
