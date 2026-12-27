import { describe, expect, it, vi } from 'vitest';

import { createTrack } from '#/modules/Arrangement/useCases';
import { captureProjectRevision } from '#/modules/CrdtDocument/useCases';

import { agentRunLifecycle } from '../agentRunLifecycle';
import { agentWorkBudget } from '../agentWorkBudget';
import { getProjectContext } from '../getProjectContext';
import { generateToolPlanningOutcome } from '../llmOrchestration/inference';
import { parsePromptToActions } from '../parsePromptToActions';

import { advertisedAnswerSchema } from './answerWireFixture';
import { RUN_ID, SECTION_ID, registerComparativeRequestsHooks } from './comparativeRequestsFixture';
import { QUALITIES, expectConfirmRefused, planComparison } from './comparativeRequestsQualityFixture';
import { configureMetricGoalProject, readMetricPublication } from './metricGoalWorkflowFixture';

const audio = vi.hoisted(() => ({
    renderTrackSubgraphOffline: vi.fn(),
    renderOffline: vi.fn(),
    renderOfflineInput: vi.fn(),
    updateDeviceParam: vi.fn(),
}));
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    ...audio,
}));
vi.mock('../llmOrchestration/inference', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../llmOrchestration/inference')>()),
    generateToolPlanningOutcome: vi.fn(async () => {
        throw new Error('Unscripted comparison provider request.');
    }),
}));

registerComparativeRequestsHooks(audio);

describe('comparisons by loudness, brightness, width, dynamics and punch', () => {
    it.each(QUALITIES)(
        'measures both subjects and states $word against the reference ($metricId, $relation)',
        async (quality) => {
            const plan = await planComparison({
                quality,
                reference: 'bass',
                measured: ['drums', 'bass'],
                value: quality.passing,
            });
            expect(plan.state?.authorities[0]?.goals[0]).toMatchObject({
                metricId: quality.metricId,
                relation: quality.relation,
                targetIds: ['drums'],
                referenceTargetIds: ['bass'],
                source: { kind: 'policy', policyId: quality.policyId },
            });
            expect(plan.state?.proofs[0]?.preview.targets.map((target) => target.targetId).sort()).toEqual([
                'bass',
                'drums',
            ]);
            expect(new Set(plan.rendered)).toEqual(new Set(['drums', 'bass']));
            expect(plan.evaluation).toMatchObject({ status: 'verified' });
            expect(plan.evaluation.criteria[0]?.reference).toHaveLength(1);
        }
    );

    it.each(QUALITIES)('refuses Confirm for $word when only the subject was measured', async (quality) => {
        const plan = await planComparison({ quality, reference: 'bass', measured: ['drums'], value: quality.passing });
        expect(new Set(plan.rendered)).toEqual(new Set(['drums']));
        expect(plan.evaluation).toMatchObject({ status: 'blocked', failure: 'incomparable' });
        await expectConfirmRefused(plan);
    });

    it.each(QUALITIES)(
        'refuses Confirm for $word when the subject rises but stays on the wrong side of the reference',
        async (quality) => {
            const plan = await planComparison({
                quality,
                reference: 'bass',
                measured: ['drums', 'bass'],
                value: quality.wrongSide,
            });
            expect(plan.evaluation).toMatchObject({ status: 'blocked', failure: 'out-of-tolerance' });
            await expectConfirmRefused(plan);
        }
    );

    describe('against a reference of several tracks', () => {
        const brightness = QUALITIES.find((quality) => quality.word === 'brightness')!;

        function configureGuitars(): void {
            configureMetricGoalProject({
                label: 'metric comparison guitars test',
                tracks: [
                    createTrack({ id: 'master', name: 'Master', kind: 'master' }),
                    {
                        ...createTrack({ id: 'drums', name: 'Drums', kind: 'audio' }),
                        devices: [
                            {
                                id: 'drums-trim',
                                name: 'Drums Trim',
                                type: 'builtin-gain',
                                bypassed: false,
                                parameterValues: { 'gain-level': 0 },
                            },
                        ],
                    },
                    createTrack({ id: 'guitar-a', name: 'Lead Guitar', kind: 'audio' }),
                    createTrack({ id: 'guitar-b', name: 'Rhythm Guitar', kind: 'audio' }),
                ],
                sections: [{ id: SECTION_ID, name: 'Chorus', startBeat: 0, endBeat: 4, color: '#ffffff' }],
            });
        }

        it('passes only when the subject is brighter than every guitar', async () => {
            configureGuitars();
            const plan = await planComparison({
                quality: brightness,
                prompt: 'Make Drums brighter than the guitars over Chorus',
                reference: 'guitars',
                measured: ['drums', 'guitar-a', 'guitar-b'],
                value: 12,
            });
            expect(plan.state?.authorities[0]?.goals[0]?.referenceTargetIds.slice().sort()).toEqual([
                'guitar-a',
                'guitar-b',
            ]);
            expect(plan.evaluation).toMatchObject({ status: 'verified' });
        });

        it('refuses Confirm when the subject clears one guitar but not the other', async () => {
            configureGuitars();
            const plan = await planComparison({
                quality: brightness,
                prompt: 'Make Drums brighter than the guitars over Chorus',
                reference: 'guitars',
                measured: ['drums', 'guitar-a', 'guitar-b'],
                value: 7,
            });
            expect(plan.evaluation).toMatchObject({ status: 'blocked', failure: 'out-of-tolerance' });
            await expectConfirmRefused(plan);
        });
    });

    describe('named qualities, names and quotations', () => {
        async function offeredPolicies(prompt: string, extraTrack: string | null): Promise<string[]> {
            if (extraTrack !== null) {
                configureMetricGoalProject({
                    label: 'metric comparison named track test',
                    tracks: [
                        createTrack({ id: 'master', name: 'Master', kind: 'master' }),
                        createTrack({ id: 'drums', name: 'Drums', kind: 'audio' }),
                        createTrack({ id: 'named', name: extraTrack, kind: 'audio' }),
                    ],
                    sections: [],
                });
            }
            const policies = new Set<string>();
            let published = false;
            vi.mocked(generateToolPlanningOutcome).mockImplementation(async (_system, userMessage, schemas) => {
                const intake = advertisedAnswerSchema([schemas, userMessage]);
                published = true;
                for (const objective of readMetricPublication({
                    function: { description: intake.description, parameters: intake.parameters },
                })) {
                    for (const goal of objective.goals) {
                        if (goal.policyId !== null) {
                            policies.add(goal.policyId);
                        }
                    }
                }
                throw new Error('Publication read; planning stops here.');
            });
            const revision = captureProjectRevision();
            expect(
                agentRunLifecycle.create({ runId: RUN_ID, request: prompt, mode: 'apply', createdRevision: revision })
            ).toEqual({ status: 'created' });
            agentRunLifecycle.transitionPhase({ runId: RUN_ID, phase: 'planning' });
            await parsePromptToActions({
                prompt,
                context: getProjectContext(),
                projectRevision: revision,
                streamIdentity: { runId: RUN_ID, requestId: 'comparison-request', cancellationGeneration: 0 },
                onMeasurementAttempt: agentWorkBudget.admitMeasurement(RUN_ID),
            });
            expect(published).toBe(true);
            return [...policies].sort();
        }

        const CENTROID = 'spectral-centroid-comparison-v1';
        const MATCH = 'integrated-loudness-match-v1';
        const LOUDNESS_HIGHER_LOWER = 'integrated-loudness-comparison-v1';
        const SIDE_ENERGY = 'side-energy-fraction-comparison-v1';
        const CREST = 'crest-factor-comparison-v1';

        /** The sorted policy ids a request offers: main's always-published ones plus those it adds. */
        function offers(...ids: string[]): string[] {
            return ids.sort();
        }
        const LEGACY = [MATCH, CENTROID];

        it.each([
            [
                'a track named with a comparative: no loudness policy, the quality outside it',
                'Make Louder Than Bombs darker',
                'Louder Than Bombs',
                offers(...LEGACY),
            ],
            [
                'a track named with a width comparative: no side-energy policy',
                'Make Drums thicker, like Wider Than Pictures',
                'Wider Than Pictures',
                offers(...LEGACY),
            ],
            [
                'a quoted punch word: no crest-factor policy',
                'Make Drums thicker, as the note says "punchy"',
                null,
                offers(...LEGACY),
            ],
            [
                'quoted text: the quoted quality adds nothing, the legacy objectives stand',
                'Make Drums darker, as the note says "wider than the keys"',
                null,
                offers(...LEGACY),
            ],
            [
                'a request that names no quality: the legacy objectives only',
                'Make Drums thicker',
                null,
                offers(...LEGACY),
            ],
            ['a bare direction', 'Make Drums louder', null, offers(...LEGACY, LOUDNESS_HIGHER_LOWER)],
            ['a negated bare direction', "Don't make Drums brighter", null, offers(...LEGACY)],
            [
                'an as-as superlative of loudness',
                'Make Drums as loud as possible',
                null,
                offers(...LEGACY, LOUDNESS_HIGHER_LOWER),
            ],
            ['an as-as superlative of width', 'Make Drums as wide as you can', null, offers(...LEGACY, SIDE_ENERGY)],
            ['an as-as superlative of brightness', 'Make Drums as bright as it gets', null, offers(...LEGACY)],
            ['an as-as superlative of punch', 'Make Drums as punchy as it can be', null, offers(...LEGACY, CREST)],
            ['a match with no quality word', 'Match Drums to Bass over Chorus', null, offers(...LEGACY)],
            ['a synonym the word list lacks', 'Make the vocal sharper than the guitars', null, offers(...LEGACY)],
        ])('offers exactly the right policies for %s', async (_name, prompt, track, policies) => {
            expect(await offeredPolicies(prompt, track)).toEqual(policies);
        });

        it.each([
            ['a match of volume', 'Match Drums volume to Bass over Chorus', offers(...LEGACY, LOUDNESS_HIGHER_LOWER)],
            ['the same volume', 'Make Drums the same volume as Bass', offers(...LEGACY, LOUDNESS_HIGHER_LOWER)],
            ['as loud as a subject', 'Make Drums as loud as Bass', offers(...LEGACY, LOUDNESS_HIGHER_LOWER)],
            ['as wide as a subject', 'Make Drums as wide as the keys', offers(...LEGACY, SIDE_ENERGY)],
            ['compared to', 'The guitar is too bright compared to the bass, turn it down', offers(...LEGACY)],
            ['relative to', 'Make Drums louder relative to Bass', offers(...LEGACY, LOUDNESS_HIGHER_LOWER)],
            ['versus', 'Drums vs Bass: make Drums wider', offers(...LEGACY, SIDE_ENERGY)],
            ['compared with', 'Make Drums punchy compared with the snare', offers(...LEGACY, CREST)],
            ['compare to', "Compare the vocal's brightness to Guitar A", offers(...LEGACY)],
            ['equal to', "Make the vocal's loudness equal to Guitar A", offers(...LEGACY, LOUDNESS_HIGHER_LOWER)],
            ['in comparison to', 'In comparison to Guitar A, make the vocal brighter', offers(...LEGACY)],
        ])('offers its quality for %s', async (_name, prompt, policies) => {
            expect(await offeredPolicies(prompt, null)).toEqual(policies);
        });

        it.each([
            ['a track name that holds a brightness word', 'Make Dark Side thicker', 'Dark Side'],
            [
                'a closed quotation that holds the only brightness word',
                'Make Drums thicker, as the note says "bright"',
                null,
            ],
        ])('still offers the centroid pair when %s alone names brightness', async (_name, prompt, track) => {
            expect(await offeredPolicies(prompt, track)).toEqual(offers(...LEGACY));
        });

        it.each([
            ['an elision that opens no quotation', "Make 'em brighter than Bass", offers(...LEGACY)],
            [
                'a later elision after a loudness word',
                "Make Drums louder, 'cause the mix is dull",
                offers(...LEGACY, LOUDNESS_HIGHER_LOWER),
            ],
        ])(
            'offers the centroid pair for %s: the unclosed apostrophe masks nothing',
            async (_name, prompt, policies) => {
                expect(await offeredPolicies(prompt, null)).toEqual(policies);
            }
        );

        it('keeps the legacy objectives for a comparative track name', async () => {
            expect(await offeredPolicies('Make Drums brighter than Louder Than Bombs', 'Louder Than Bombs')).toEqual(
                offers(...LEGACY)
            );
        });

        it('keeps the loudness match when the quote scanner misreads an elision', async () => {
            expect(
                await offeredPolicies(
                    "Make the drums punchier, 'cause the mix is soft and the 'Keys' track is bright",
                    null
                )
            ).toContain(MATCH);
        });
    });
});
