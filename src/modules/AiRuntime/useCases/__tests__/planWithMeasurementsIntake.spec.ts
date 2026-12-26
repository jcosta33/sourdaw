import { describe, expect, it, vi } from 'vitest';

import { flushAutomergeStorageWrites } from '#/infra/store/storage/createAutomergeStorage';
import { trackStore } from '#/modules/Arrangement/stores';
import { type renderTrackSubgraphOffline } from '#/modules/AudioEngine/useCases';
import { undoHistoryStore } from '#/modules/Command/stores';
import { captureProjectRevision } from '#/modules/CrdtDocument/useCases';
import { tempoMapStore, transportStore } from '#/modules/Transport/stores';

import { matchesJsonSchema } from '../../validators/matchesJsonSchema';
import { agentRunLifecycle } from '../agentRunLifecycle';
import { generateToolPlanningOutcome } from '../llmOrchestration/inference';
import { planPromptActions } from '../planPromptActions';

import { advertisedAnswerCandidateId } from './answerWireFixture';
import {
    isRecord,
    readCreativeInterpretationCatalog,
    selectCreativeInterpretationCall,
} from './highLevelIntentWorkflowFixture';
import { metricGoalAudioBuffer, metricGoalProviderPlan, readMetricPublication } from './metricGoalWorkflowFixture';
import {
    assertSameValue,
    assertEqualValue,
    assertMatchesObject,
    assertLength,
    assertNotSameValue,
    assertNotCalled,
    assertRejectsAsInvalidatedProposal,
    arrayContainingValue,
    objectContainingValue,
} from './planWithMeasurementsAssertions';
import { registerPlanWithMeasurementsHooks, RUN_ID } from './planWithMeasurementsFixture';
import { moveTrackFader, seedSavableProject, writeProjectSave } from './projectSaveFixture';
import { decodeReceiptContext, readReceiptSummary } from './receiptContextFixture';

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
        throw new Error('Unscripted measured plan provider request.');
    }),
}));

registerPlanWithMeasurementsHooks(audio);

describe('configured mixing plan with actual measurements', () => {
    it.each(['save', 'unflushed edit', 'flushed edit', 'saved edit', 'edit and revert'] as const)(
        'handles %s during a required measurement intake',
        async (write) => {
            const prompt = 'Make Lead Vocal warmer over Chorus and set its fader to 70%';
            tempoMapStore.set({ changes: [] });
            expect(transportStore.value?.tempo).toBe(120);
            seedSavableProject();
            flushAutomergeStorageWrites();
            const revision = captureProjectRevision();
            const before = { tracks: structuredClone(trackStore.value), undo: structuredClone(undoHistoryStore.value) };
            expect(
                agentRunLifecycle.create({ runId: RUN_ID, request: prompt, mode: 'apply', createdRevision: revision })
            ).toEqual({ status: 'created' });
            agentRunLifecycle.transitionPhase({ runId: RUN_ID, phase: 'planning' });
            audio.renderTrackSubgraphOffline.mockImplementation(
                async (input: Parameters<typeof renderTrackSubgraphOffline>[0]) =>
                    metricGoalAudioBuffer(
                        (seconds) => 0.2 * Math.sin(2 * Math.PI * 150 * seconds),
                        (input.endBeat - input.startBeat) / 2
                    )
            );
            const entered = Promise.withResolvers<void>();
            const resume = Promise.withResolvers<void>();
            const turns: string[] = [];
            vi.mocked(generateToolPlanningOutcome).mockImplementation(
                async (_system, message, schemas, _signal, _prompt, _result, _identity, _attempt, directive) => {
                    turns.push(message);
                    const turn = turns.length;
                    if (turn === 1) {
                        entered.resolve();
                        await resume.promise;
                        const catalog = readCreativeInterpretationCatalog(message, schemas);
                        const base = selectCreativeInterpretationCall({
                            catalog,
                            modeId: 'edit',
                            targetObjectIds: ['vocal'],
                            dimensions: ['processing'],
                            creationSlotObjectTypes: ['device'],
                        });
                        const schema = schemas.find(
                            (candidate: Parameters<typeof generateToolPlanningOutcome>[2][number]) =>
                                candidate.function.name === base.name
                        );
                        if (schema === undefined) {
                            throw new Error('Missing intake schema');
                        }
                        const objective = readMetricPublication(schema).find(
                            (candidate) => candidate.recipeId === 'vocal-warm'
                        );
                        if (objective === undefined) {
                            throw new Error('Missing warm objective');
                        }
                        const call = {
                            ...base,
                            id: 'warm-intake',
                            arguments: {
                                ...base.arguments,
                                answer: null,
                                metricIntent: {
                                    kind: 'perceptual',
                                    uncertainty: 'none',
                                    objectives: [
                                        {
                                            objectiveId: objective.id,
                                            scopeCandidateId: advertisedAnswerCandidateId([schemas, message], 'vocal'),
                                            referenceScopeCandidateId: null,
                                            rangeCandidateId: advertisedAnswerCandidateId(
                                                [schemas, message],
                                                'Chorus',
                                                'ranges'
                                            ),
                                        },
                                    ],
                                },
                            },
                        };
                        assertSameValue(matchesJsonSchema(call.arguments, schema.function.parameters), true);
                        return { status: 'complete', toolCalls: [call], proposal: null };
                    }
                    if (turn === 2) {
                        return {
                            status: 'complete',
                            proposal: null,
                            toolCalls: [
                                {
                                    id: 'discovery',
                                    name: 'agent.catalog.discover',
                                    arguments: { category: 'command', names: ['setTrackGain'] },
                                },
                            ],
                        };
                    }
                    if (turn === 3) {
                        const receipt = decodeReceiptContext(readReceiptSummary(message).value).find(
                            (entry) => isRecord(entry) && entry.callId === 'discovery'
                        );
                        assertMatchesObject(receipt, { status: 'success' });
                        const call = {
                            id: 'proposal',
                            name: 'command.batch.propose',
                            arguments: {
                                commands: [{ name: 'setTrackGain', arguments: { trackId: 'vocal', gain: 0.7 } }],
                                plan: metricGoalProviderPlan(prompt, ['vocal']),
                            },
                        };
                        const schema = schemas.find(
                            (candidate: Parameters<typeof generateToolPlanningOutcome>[2][number]) =>
                                candidate.function.name === call.name
                        );
                        if (schema === undefined) {
                            throw new Error('Missing proposal schema');
                        }
                        assertSameValue(matchesJsonSchema(call.arguments, schema.function.parameters), true);
                        return { status: 'complete', toolCalls: [call], proposal: null };
                    }
                    if (turn === 4) {
                        assertMatchesObject(directive, {
                            mode: 'required',
                            toolNames: ['analysis.measure'],
                            parallelToolCalls: false,
                        });
                        const receipts = decodeReceiptContext(readReceiptSummary(message).value);
                        assertEqualValue(
                            receipts,
                            arrayContainingValue([
                                objectContainingValue({
                                    callId: 'proposal',
                                    error: objectContainingValue({ code: 'measurement-required' }),
                                }),
                            ])
                        );
                        const call = {
                            id: 'measurement',
                            name: 'analysis.measure',
                            arguments: {
                                scope: { kind: 'tracks', ids: ['vocal'] },
                                range: { startBeat: 0, endBeat: 4 },
                                metrics: ['frequencyBandEnergy', 'spectralCentroid'],
                            },
                        };
                        const schema = schemas.find(
                            (candidate: Parameters<typeof generateToolPlanningOutcome>[2][number]) =>
                                candidate.function.name === call.name
                        );
                        if (schema === undefined) {
                            throw new Error('Missing measurement schema');
                        }
                        assertSameValue(matchesJsonSchema(call.arguments, schema.function.parameters), true);
                        return { status: 'complete', toolCalls: [call], proposal: null };
                    }
                    throw new Error('Unexpected additional provider turn');
                }
            );
            const planning = planPromptActions({
                prompt,
                streamIdentity: { runId: RUN_ID, requestId: 'save-request', cancellationGeneration: 0 },
            });
            await entered.promise;
            const initialGain = trackStore.value?.tracks.find((track) => track.id === 'vocal')?.gain;
            if (initialGain === undefined) {
                throw new Error('Missing vocal gain');
            }
            if (write === 'unflushed edit') {
                const state = trackStore.value;
                if (state === null) {
                    throw new Error('Missing tracks');
                }
                trackStore.set({
                    ...state,
                    tracks: state.tracks.map((track) => (track.id === 'vocal' ? { ...track, gain: 0.5 } : track)),
                });
                assertSameValue(captureProjectRevision(), revision);
            } else if (write !== 'save') {
                moveTrackFader('vocal', 0.5);
                if (write === 'edit and revert') {
                    moveTrackFader('vocal', initialGain);
                }
            }
            if (write === 'save' || write === 'saved edit') {
                await writeProjectSave();
            }
            if (write !== 'unflushed edit') {
                assertNotSameValue(captureProjectRevision(), revision);
            }
            const afterWrite = {
                tracks: structuredClone(trackStore.value),
                undo: structuredClone(undoHistoryStore.value),
            };
            resume.resolve();
            if (write !== 'save') {
                await assertRejectsAsInvalidatedProposal(planning);
                assertLength(turns, 3);
                assertNotCalled(audio.renderTrackSubgraphOffline);
                assertEqualValue(trackStore.value, afterWrite.tracks);
                assertEqualValue(undoHistoryStore.value, afterWrite.undo);
                return;
            }
            const outer = await planning;
            expect(outer.projectRevision).toBe(revision);
            const planned = outer.result;
            expect(planned.rejectionReason, JSON.stringify(planned.applicationToolReceipts)).toBeUndefined();
            expect(planned.actions, JSON.stringify(planned.applicationToolReceipts)).toMatchObject([
                { type: 'setTrackGain', payload: { trackId: 'vocal', gain: 0.7 } },
            ]);
            expect(turns, JSON.stringify(planned.applicationToolReceipts)).toHaveLength(4);
            expect(planned.applicationToolReceipts).toEqual(
                arrayContainingValue([
                    objectContainingValue({
                        callId: 'measurement',
                        status: 'success',
                        turn: 4,
                        revision,
                        data: objectContainingValue({
                            kind: 'analysis-measurement',
                            scope: { kind: 'tracks', ids: ['vocal'] },
                            range: objectContainingValue({ startBeat: 0, endBeat: 4 }),
                            metrics: ['spectralCentroid', 'frequencyBandEnergy'],
                            targets: arrayContainingValue([objectContainingValue({ targetId: 'vocal' })]),
                        }),
                    }),
                ])
            );
            expect(audio.renderTrackSubgraphOffline).toHaveBeenCalledTimes(1);
            expect(
                agentRunLifecycle.get(RUN_ID)?.budgetAttempts.filter((attempt) => attempt.category === 'localAnalysis')
            ).toHaveLength(1);
            expect(trackStore.value).toEqual(before.tracks);
            expect(undoHistoryStore.value).toEqual(before.undo);
        }
    );
});
