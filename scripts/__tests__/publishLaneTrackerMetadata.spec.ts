import { describe, expect, it } from 'vitest';

import { composePublishBody } from '../prContract.ts';
import {
    applyPullRequestMetadataArgs,
    canonicalLabelName,
    conflictingPathsFromMergeTree,
    derivedLabelFromSubject,
    descriptiveLabelNames,
    labelRowsFromListing,
    mergeabilityFromPullRequestRow,
    metadataEditPlan,
    openMilestoneTitlesFromRows,
    publishLane,
    pullRequestLabelMetadataFromRow,
    trackerMetadataFromIssueRow,
    type LabelRow,
} from '../publishLane.ts';

import {
    CLEANUP_LANE,
    DEFAULT_SUMMARY,
    TEST_INSTRUCTIONS,
    fakePort,
    otherAuthorLanes,
    worktree,
    type FakeInput,
} from './helpers/publishLaneFixtures.ts';

describe('lane publish', () => {
    describe('authoring model and tracker metadata', () => {
        it('parses tracker, milestone, label, and pull-request rows defensively', () => {
            expect(
                trackerMetadataFromIssueRow({
                    labels: [
                        { name: 'bug', description: "Something isn't working" },
                        'enhancement',
                        { name: 'kimi-k2.5', description: 'Authored by kimi-k2.5' },
                        {},
                        7,
                    ],
                    milestone: { title: 'v1.2' },
                })
            ).toEqual({
                milestoneTitle: 'v1.2',
                labels: [
                    { name: 'bug', description: "Something isn't working" },
                    { name: 'enhancement' },
                    { name: 'kimi-k2.5', description: 'Authored by kimi-k2.5' },
                ],
            });
            expect(trackerMetadataFromIssueRow({ milestone: null })).toEqual({ labels: [] });
            expect(openMilestoneTitlesFromRows([{ title: 'v1.2' }, { title: 3 }, 'bare'])).toEqual(['v1.2']);
            expect(() => openMilestoneTitlesFromRows({})).toThrow(/malformed/);
            expect(
                labelRowsFromListing([
                    { name: 'bug', description: "Something isn't working" },
                    { name: 'glm-5.3', description: 'Authored by glm-5.3' },
                    { name: 3 },
                    'enhancement',
                    {},
                ])
            ).toEqual([
                { name: 'bug', description: "Something isn't working" },
                { name: 'glm-5.3', description: 'Authored by glm-5.3' },
                { name: 'enhancement' },
            ]);
            expect(() => labelRowsFromListing({})).toThrow(/malformed/);
            expect(
                pullRequestLabelMetadataFromRow({
                    labels: [{ name: 'glm-5.3' }, 'bug', {}],
                    milestone: { title: 'v1.2' },
                })
            ).toEqual({
                labels: ['glm-5.3', 'bug'],
                fencedAuthorLabels: [],
                milestoneTitle: 'v1.2',
            });
            expect(pullRequestLabelMetadataFromRow({ labels: undefined, milestone: null })).toEqual({
                labels: [],
                fencedAuthorLabels: [],
            });
            expect(mergeabilityFromPullRequestRow({ mergeable: 'CONFLICTING' })).toBe('conflicting');
            expect(mergeabilityFromPullRequestRow({ mergeable: 'MERGEABLE' })).toBe('mergeable');
            expect(mergeabilityFromPullRequestRow({ mergeable: 'UNKNOWN' })).toBe('unknown');
            expect(mergeabilityFromPullRequestRow({ mergeable: 3 })).toBe('unknown');
            expect(mergeabilityFromPullRequestRow({})).toBe('unknown');
            expect(
                conflictingPathsFromMergeTree(
                    'tree-oid\na.ts\nb.ts\n\nAuto-merging a.ts\nCONFLICT (content): Merge conflict in a.ts\n'
                )
            ).toEqual(['a.ts', 'b.ts']);
            expect(conflictingPathsFromMergeTree('tree-oid\n')).toEqual([]);
        });

        it('drops the issue-workflow namespaces and authored-by labels from inherited labels', () => {
            expect(
                descriptiveLabelNames([
                    { name: 'bug' },
                    { name: 'priority:P2' },
                    { name: 'status:ready' },
                    { name: 'kimi-k2.5', description: 'Authored by kimi-k2.5' },
                    { name: 'enhancement' },
                ])
            ).toEqual(['bug', 'enhancement']);
            expect(descriptiveLabelNames([])).toEqual([]);
        });

        it('derives one type label from the conventional subject and nothing beyond the map', () => {
            expect(derivedLabelFromSubject('feat(vcs): add identities')).toBe('enhancement');
            expect(derivedLabelFromSubject('fix(audio): repair dropout')).toBe('bug');
            expect(derivedLabelFromSubject('docs: explain lanes')).toBe('documentation');
            // TITLE_PATTERN's breaking-change marker derives like the plain type.
            expect(derivedLabelFromSubject('feat!: change the storage format')).toBe('enhancement');
            expect(derivedLabelFromSubject('fix(ui)!: urgent regression')).toBe('bug');
            expect(derivedLabelFromSubject('chore(build): bump')).toBeUndefined();
            expect(derivedLabelFromSubject('test(delivery): cover publish')).toBeUndefined();
            expect(derivedLabelFromSubject('refactor: simplify')).toBeUndefined();
            expect(derivedLabelFromSubject('Knob polishing pass')).toBeUndefined();
        });

        it.each(['constructor: x', 'toString: x', '__proto__: x', 'hasOwnProperty: x', 'valueOf(scope): x'])(
            'derives no label from an object-prototype key posing as a type: %s',
            (subject) => {
                expect(derivedLabelFromSubject(subject)).toBeUndefined();
            }
        );

        it('resolves --label values to the canonical live spelling', () => {
            const known: LabelRow[] = [
                { name: 'bug', description: "Something isn't working" },
                { name: 'enhancement' },
            ];
            expect(canonicalLabelName('ENHANCEMENT', known)).toBe('enhancement');
            expect(() => canonicalLabelName('Nope', known)).toThrow(/--label "Nope" matches no label in gh label list/);
        });

        it('refuses a --label that resolves to an authored-by label, in every casing', () => {
            // The fence is the `Authored by ` description of the resolved label, and resolution
            // is case-insensitive, so every casing of the bare model token lands on the
            // repository's authorship label and refuses.
            const known: LabelRow[] = [
                { name: 'bug' },
                { name: 'glm-5.3', description: 'Authored by glm-5.3' },
                { name: 'model:glm-5.3', description: 'Authored by glm-5.3' },
            ];
            expect(canonicalLabelName('BUG', known)).toBe('bug');
            for (const spelling of ['glm-5.3', 'GLM-5.3', 'Glm-5.3']) {
                expect(() => canonicalLabelName(spelling, known)).toThrow(
                    `--label "${spelling}" names an authoring model; the authoring model is set with --model <model>, never --label`
                );
            }
            // A pre-change `model:`-prefixed label carries the same Authored-by description, so
            // the description fence still catches the legacy spelling now that no prefix check runs.
            expect(() => canonicalLabelName('MODEL:GLM-5.3', known)).toThrow(/names an authoring model/);
        });

        it('removes exactly the fenced authorship labels a model change supersedes', () => {
            const target = { model: 'glm-5.3', labels: ['glm-5.3'], projectTitles: [] };
            // A republish with a different --model leaves the previous fence behind (the old
            // add-only plan accumulated them); only the current model's fence may stay.
            const plan = metadataEditPlan(target, {
                labels: ['glm-5.3', 'glm-5.3-flash'],
                fencedAuthorLabels: ['glm-5.3', 'glm-5.3-flash'],
            });
            expect(plan).toEqual({ addLabels: [], removeLabels: ['glm-5.3-flash'], addProjectTitles: [] });
            // Every stale fence goes, not just the first.
            expect(
                metadataEditPlan(target, {
                    labels: ['glm-5.3', 'glm-5.3-flash', 'claude-opus-5'],
                    fencedAuthorLabels: ['glm-5.3', 'glm-5.3-flash', 'claude-opus-5'],
                })?.removeLabels
            ).toEqual(['glm-5.3-flash', 'claude-opus-5']);
            if (plan === undefined) {
                throw new Error('expected a metadata edit plan');
            }
            expect(applyPullRequestMetadataArgs(42, plan)).toEqual([
                'pr',
                'edit',
                '42',
                '--repo',
                'jcosta33/sourdaw',
                '--remove-label',
                'glm-5.3-flash',
            ]);
            // The current fence survives a case-variant spelling, and a label outside the fence
            // list is never a removal candidate even when it shares a model's name.
            expect(
                metadataEditPlan(target, {
                    labels: ['glm-5.3'],
                    fencedAuthorLabels: ['GLM-5.3'],
                })
            ).toBeUndefined();
            // Matching fences alone produce no edit at all.
            expect(
                metadataEditPlan(target, {
                    labels: ['glm-5.3'],
                    fencedAuthorLabels: ['glm-5.3'],
                })
            ).toBeUndefined();
        });

        it('reads fenced authorship labels from the pull-request row', () => {
            expect(
                pullRequestLabelMetadataFromRow({
                    labels: [
                        { name: 'bug', description: 'Something is broken' },
                        { name: 'glm-5.3', description: 'Authored by glm-5.3' },
                        { name: 'glm-5.3-flash', description: 'Authored by glm-5.3-flash' },
                    ],
                }).fencedAuthorLabels
            ).toEqual(['glm-5.3', 'glm-5.3-flash']);
        });

        it('inherits the bound issue labels minus the workflow namespaces and authored-by labels', () => {
            const { port, calls } = fakePort({
                issueTracker: {
                    labels: [
                        { name: 'bug' },
                        { name: 'priority:P2' },
                        { name: 'status:ready' },
                        { name: 'kimi-k2.5', description: 'Authored by kimi-k2.5' },
                        { name: 'glm-5.3', description: 'Authored by glm-5.3' },
                    ],
                    milestone: null,
                },
                currentMetadata: { labels: [] },
            });

            expect(publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toBe(88);

            // Exactly bug joins the model label — once: the retired workflow namespaces stay on the issue,
            // and an authorship label is this lane's own record, never inherited, so the issue's
            // authorship labels contribute nothing and the head of the list is not duplicated.
            expect(calls).toContain('metaEdit:88:glm-5.3,bug:-:-');
            expect(calls.some((call) => call.includes('priority:'))).toBe(false);
            expect(calls.some((call) => call.includes('status:'))).toBe(false);
            expect(calls.some((call) => call.includes('kimi'))).toBe(false);
        });

        it('derives the type label from the lane subject on an issueless lane without flags', () => {
            const { port, calls } = fakePort({
                trees: [...otherAuthorLanes(), worktree({ path: CLEANUP_LANE, branch: 'agent/cleanup' })],
                cwd: CLEANUP_LANE,
                currentMetadata: { labels: [] },
            });

            expect(publishLane(undefined, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toBe(88);

            expect(calls.some((call) => call.startsWith('issueView:'))).toBe(false);
            expect(calls).toContain('metaEdit:88:glm-5.3,enhancement:-:-');
        });

        it('derives from the frozen existing title on a republish, not the newest subject', () => {
            // lane:publish never retitles: the PR keeps the feat title it opened with, so a
            // fix-typed follow-up commit must not smuggle bug in next to enhancement.
            const { port, calls } = fakePort({
                trees: [...otherAuthorLanes(), worktree({ path: CLEANUP_LANE, branch: 'agent/cleanup' })],
                cwd: CLEANUP_LANE,
                existing: 41,
                existingTitle: 'feat(foo): add knob',
                existingBody: composePublishBody(undefined, 'feat(foo): add knob', DEFAULT_SUMMARY, TEST_INSTRUCTIONS),
                subject: 'fix(foo): tighten knob',
                currentMetadata: { labels: [] },
            });

            expect(publishLane(undefined, port)).toBe(41);

            expect(calls).toContain('metaEdit:41:glm-5.3,enhancement:-:-');
            expect(calls.some((call) => call.includes('bug'))).toBe(false);
        });

        it('refuses a manually retitled pull request, and derives nothing from an unmapped corrected title', () => {
            const input: FakeInput = {
                trees: [...otherAuthorLanes(), worktree({ path: CLEANUP_LANE, branch: 'agent/cleanup' })],
                cwd: CLEANUP_LANE,
                existing: 41,
                existingTitle: 'Knob polishing pass',
                existingBody: composePublishBody(undefined, 'Knob polishing pass', DEFAULT_SUMMARY, TEST_INSTRUCTIONS),
                currentMetadata: { labels: [] },
            };
            const refused = fakePort(input);
            expect(() => publishLane(undefined, refused.port)).toThrow(/pass --title "<conventional-subject>"/);
            expect(refused.calls.some((call) => /^(push:|edit:|meta)/.test(call))).toBe(false);

            const { port, calls } = fakePort(input);
            expect(
                publishLane(
                    undefined,
                    port,
                    undefined,
                    undefined,
                    undefined,
                    undefined,
                    undefined,
                    'chore: polish knobs'
                )
            ).toBe(41);

            expect(calls).toContain('metaEdit:41:glm-5.3:-:-');
        });

        it('refuses a --label that resolves to an authored-by label before any write', () => {
            // The fence is the `Authored by ` description of the resolved label, and resolution
            // is case-insensitive, so every casing of the bare model token lands on the
            // repository's authorship label and refuses — it cannot sit next to a different
            // recorded model, and the refusal lands before the flagged model record persists.
            for (const spelling of ['glm-5.3', 'GLM-5.3', 'Glm-5.3']) {
                const { port, calls } = fakePort({
                    repositoryLabels: [{ name: 'bug' }, { name: 'glm-5.3', description: 'Authored by glm-5.3' }],
                });

                expect(() =>
                    publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY, undefined, {
                        model: 'kimi-k2.5',
                        labels: [spelling],
                    })
                ).toThrow(/names an authoring model; the authoring model is set with --model <model>, never --label/);
                expect(calls).toContain('labelList');
                expect(calls.some((call) => call.startsWith('saveModel:'))).toBe(false);
                expect(calls.some((call) => call.startsWith('push:'))).toBe(false);
                expect(calls.some((call) => call.startsWith('create:'))).toBe(false);
                expect(calls.some((call) => call.startsWith('label:'))).toBe(false);
                expect(calls.some((call) => call.startsWith('metaEdit:'))).toBe(false);
            }
        });

        it('refuses a model token that collides with a repository label before any write', () => {
            // `gh label create --force` would rewrite the color and description of whatever
            // label already owns the name, so a token naming a descriptive label must refuse
            // while nothing is written — in every casing, because GitHub holds label names
            // unique case-insensitively and the update would find the descriptive label anyway.
            for (const existing of ['security', 'Security']) {
                const { port, calls } = fakePort({
                    repositoryLabels: [{ name: existing, description: 'Something is not working' }],
                });

                expect(() =>
                    publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY, undefined, {
                        model: 'security',
                    })
                ).toThrow(
                    'the model token "security" collides with an existing repository label; ' +
                        "authorship labels never overwrite one; pick the model's exact public name"
                );
                expect(calls).toContain('labelList');
                expect(calls.some((call) => call.startsWith('saveModel:'))).toBe(false);
                expect(calls.some((call) => call.startsWith('push:'))).toBe(false);
                expect(calls.some((call) => call.startsWith('create:'))).toBe(false);
                expect(calls.some((call) => call.startsWith('label:'))).toBe(false);
                expect(calls.some((call) => call.startsWith('metaEdit:'))).toBe(false);
            }
        });

        it("publishes when the model's own label exists or the name is free", () => {
            // The guard's other two outcomes: a same-named label carrying the Authored-by
            // description is this mechanism's own output (the --force update lands on it), and a
            // name no label holds creates fresh.
            const own = fakePort({
                repositoryLabels: [{ name: 'glm-5.3', description: 'Authored by glm-5.3' }],
                currentMetadata: { labels: [] },
            });

            expect(publishLane(12, own.port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toBe(88);
            expect(own.calls).toContain('label:glm-5.3');
            expect(own.calls).toContain('metaEdit:88:glm-5.3:-:-');

            const fresh = fakePort({
                repositoryLabels: [{ name: 'security', description: 'Something is not working' }],
                currentMetadata: { labels: [] },
            });

            expect(publishLane(12, fresh.port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toBe(88);
            expect(fresh.calls).toContain('label:glm-5.3');
            expect(fresh.calls).toContain('metaEdit:88:glm-5.3:-:-');
        });

        it('refuses an unknown --label before writing anything, naming the live list', () => {
            const { port, calls } = fakePort({
                repositoryLabels: [{ name: 'bug', description: "Something isn't working" }, { name: 'enhancement' }],
            });

            expect(() =>
                publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY, undefined, {
                    model: 'kimi-k2.5',
                    labels: ['Nope'],
                })
            ).toThrow(/--label "Nope" matches no label in gh label list for jcosta33\/sourdaw/);
            expect(calls).toContain('labelList');
            expect(calls.some((call) => call.startsWith('saveModel:'))).toBe(false);
            expect(calls.some((call) => call.startsWith('push:'))).toBe(false);
            expect(calls.some((call) => call.startsWith('create:'))).toBe(false);
            expect(calls.some((call) => call.startsWith('metaEdit:'))).toBe(false);
        });

        it('unions canonical --label flags with inheritance, deduped, in one edit', () => {
            const { port, calls } = fakePort({
                issueTracker: { labels: [{ name: 'bug' }, { name: 'enhancement' }] },
                repositoryLabels: [{ name: 'bug' }, { name: 'enhancement' }, { name: 'security' }],
                currentMetadata: { labels: [] },
            });

            publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY, undefined, {
                labels: ['ENHANCEMENT', 'security'],
            });

            expect(calls).toContain('labelList');
            // bug is inherited, enhancement arrives as a case-variant flag and dedupes against the
            // inherited spelling, security comes from the flag: all missing labels in ONE edit.
            expect(calls).toContain('metaEdit:88:glm-5.3,bug,enhancement,security:-:-');
            expect(calls.filter((call) => call.startsWith('metaEdit:'))).toHaveLength(1);
        });

        it('issues no metadata edit when the pull request already carries every label', () => {
            const { port, calls } = fakePort({
                issueTracker: { labels: [{ name: 'bug' }] },
                currentMetadata: { labels: ['glm-5.3', 'bug'] },
            });

            expect(publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toBe(88);

            expect(calls).toContain('prMeta:88');
            expect(calls.some((call) => call.startsWith('metaEdit:'))).toBe(false);
        });
    });
});
