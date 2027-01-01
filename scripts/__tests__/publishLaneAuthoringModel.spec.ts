import { describe, expect, it } from 'vitest';

import { AUTHOR_MODEL_PATTERN as OPEN_LANE_MODEL_PATTERN, AUTHOR_MODEL_RULE } from '../openLane.ts';
import {
    AUTHOR_MODEL_PATTERN,
    canonicalMilestoneTitle,
    ensureModelLabelArgs,
    issueTrackerMetadataArgs,
    labelListArgs,
    modelLabelName,
    openMilestoneTitlesArgs,
    parsePublishLaneArgs,
    publishLane,
    pullRequestMetadataArgs,
} from '../publishLane.ts';

import { DEFAULT_SUMMARY, TEST_INSTRUCTIONS, fakePort, refusalMessage } from './helpers/publishLaneFixtures.ts';

describe('lane publish', () => {
    describe('authoring model and tracker metadata', () => {
        it('refuses a bare family --model with the same rule and pattern lane:open enforces', () => {
            // The rule and pattern are mirrored in publishLane rather than imported (the trusted
            // publish snapshot's dependency graph is closed), so these pins hold the two spellings
            // to one contract: the quoted message alone would let a diverging pattern through.
            const message = refusalMessage(() => parsePublishLaneArgs(['12', '--model', 'kimi']));
            expect(message).toBe(`--model must be ${AUTHOR_MODEL_RULE}`);
            expect(AUTHOR_MODEL_PATTERN).toEqual(OPEN_LANE_MODEL_PATTERN);
        });

        it.each(['kimi-k2.5', 'glm-5.3-flash', 'claude-sonnet-4.5', 'gpt-5.2-codex', 'kimi-thinking'])(
            'accepts qualified public model %s',
            (model) => {
                expect(parsePublishLaneArgs(['12', '--model', model])).toEqual({ issue: 12, model, help: false });
            }
        );

        it('builds the idempotent model label creation command under the bare model name', () => {
            expect(ensureModelLabelArgs('glm-5.3')).toEqual([
                'label',
                'create',
                'glm-5.3',
                '--repo',
                'jcosta33/sourdaw',
                '--color',
                '8250df',
                '--description',
                'Authored by glm-5.3',
                '--force',
            ]);
            expect(modelLabelName('kimi-k2.5')).toBe('kimi-k2.5');
        });

        it('builds the metadata reads against the required repository', () => {
            expect(issueTrackerMetadataArgs(12)).toEqual([
                'issue',
                'view',
                '12',
                '--repo',
                'jcosta33/sourdaw',
                '--json',
                'labels,milestone',
            ]);
            expect(openMilestoneTitlesArgs()).toEqual(['api', 'repos/jcosta33/sourdaw/milestones?state=open']);
            // gh's default page is 30; the limit keeps a growing label set from being truncated,
            // and the description is what the authorship fence reads.
            expect(labelListArgs()).toEqual([
                'label',
                'list',
                '--repo',
                'jcosta33/sourdaw',
                '--limit',
                '200',
                '--json',
                'name,description',
            ]);
            expect(pullRequestMetadataArgs(41)).toEqual([
                'pr',
                'view',
                '41',
                '--repo',
                'jcosta33/sourdaw',
                '--json',
                'labels,milestone',
            ]);
        });

        it('backfills an explicit --model into the branch config and lets it override the recorded one', () => {
            const { port, calls } = fakePort({ currentMetadata: { labels: [] } });

            publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY, undefined, { model: 'kimi-k2.5' });

            expect(calls).toContain('saveModel:agent/12/work:kimi-k2.5');
            expect(calls).toContain('label:kimi-k2.5');
            expect(calls).toContain('metaEdit:88:kimi-k2.5:-:-');
            expect(calls.some((call) => call.startsWith('label:glm-5.3'))).toBe(false);
        });

        it('fails closed on a lane with no model on record, naming the backfill', () => {
            const { port, calls } = fakePort({ authorModel: null });

            expect(() => publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toThrow(
                /agent\/12\/work has no authoring model on record; backfill it with pnpm lane:publish --model <model>, the lowercase public name of the model itself, e.g. glm-5.3-flash/
            );
            expect(calls.some((call) => call.startsWith('push:'))).toBe(false);
            expect(calls.some((call) => call.startsWith('create:'))).toBe(false);
            expect(calls.some((call) => call.startsWith('label:'))).toBe(false);
        });

        it('skips an inherited milestone that is no longer open', () => {
            const { port, calls, logs } = fakePort({
                issueTracker: { milestone: { title: 'v1.2' } },
                openMilestoneTitles: ['v1.1'],
                currentMetadata: { labels: [] },
            });

            publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY);

            expect(calls).toContain('milestones');
            expect(logs).toContain(
                'milestone "v1.2" on the lane\'s issue is no longer open; leaving the pull request milestone unset'
            );
            expect(calls).toContain('metaEdit:88:glm-5.3:-:-');
        });

        it('carries an open inherited milestone onto the pull request', () => {
            const { port, calls } = fakePort({
                issueTracker: { milestone: { title: 'v1.2' } },
                openMilestoneTitles: ['V1.2'],
                currentMetadata: { labels: [] },
            });

            publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY);

            expect(calls).toContain('metaEdit:88:glm-5.3:v1.2:-');
        });

        it('lets --milestone override what the issue carries', () => {
            const { port, calls } = fakePort({
                issueTracker: { milestone: { title: 'v1.2' } },
                openMilestoneTitles: ['v1.2', 'v1.3'],
                currentMetadata: { labels: [] },
            });

            publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY, undefined, {
                milestone: 'v1.3',
            });

            expect(calls).toContain('metaEdit:88:glm-5.3:v1.3:-');
        });

        it('resolves flag titles to the canonical spelling the tracker reports', () => {
            expect(canonicalMilestoneTitle('V1.2', ['v1.1', 'v1.2'])).toBe('v1.2');
            expect(() => canonicalMilestoneTitle('v9.9', ['v1.2'])).toThrow(/matches no open milestone/);
        });

        it('carries the canonical milestone spelling so a case-variant flag converges', () => {
            const { port, calls } = fakePort({
                openMilestoneTitles: ['v1.2'],
                currentMetadata: { labels: [] },
            });

            publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY, undefined, {
                milestone: 'V1.2',
            });

            // The edit carries the canonical 'v1.2', so a pull request that already stores it is
            // complete and the second publish issues no metadata edit at all.
            expect(calls).toContain('metaEdit:88:glm-5.3:v1.2:-');
            const afterFirst = calls.length;
            port.readPullRequestMetadata = () => ({
                labels: ['glm-5.3'],
                fencedAuthorLabels: ['glm-5.3'],
                milestoneTitle: 'v1.2',
            });

            publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY, undefined, {
                milestone: 'V1.2',
            });

            expect(calls.slice(afterFirst).some((call) => call.startsWith('metaEdit:'))).toBe(false);
        });

        it('does not persist the model when a metadata validation refuses the run', () => {
            const { port, calls } = fakePort({ openMilestoneTitles: ['v1.2'] });

            expect(() =>
                publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY, undefined, {
                    model: 'kimi-k2.5',
                    milestone: 'v9.9',
                })
            ).toThrow(/matches no open milestone/);
            expect(calls.some((call) => call.startsWith('saveModel:'))).toBe(false);
            expect(calls.some((call) => call.startsWith('push:'))).toBe(false);
            expect(calls.some((call) => call.startsWith('label:'))).toBe(false);
        });
    });
});
