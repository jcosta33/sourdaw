import { describe, expect, it, vi } from 'vitest';

import { flushAutomergeStorageWrites } from '#/infra/store/storage/createAutomergeStorage';
import { trackStore } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';
import {
    configureOfflinePpqEndpointProjection,
    type renderOfflineInput,
    type captureOfflineRenderInput,
} from '#/modules/AudioEngine/useCases';
import { undoHistoryStore } from '#/modules/Command/stores';
import { captureProjectRevision } from '#/modules/CrdtDocument/useCases';
import { transportStore } from '#/modules/Transport/stores';
import { projectPpqEndpoints, resolveTempoAtBeat } from '#/modules/Transport/useCases';

import { matchesJsonSchema } from '../../validators/matchesJsonSchema';
import { agentRunLifecycle } from '../agentRunLifecycle';
import { agentWorkBudget } from '../agentWorkBudget';
import { compileAgentActionExecution } from '../compileAgentActionExecution';
import { evaluateMetricGoalAdmission } from '../evaluateMetricGoalAdmission';
import { getProjectContext } from '../getProjectContext';
import { generateToolPlanningOutcome } from '../llmOrchestration/inference';
import { metricGoalStateCodec } from '../metricGoalStateCodec';
import { parsePromptToActions } from '../parsePromptToActions';

import { advertisedAnswerCandidateId } from './answerWireFixture';
import { SECTION_ID, registerComparativeRequestsHooks, type RenderInput } from './comparativeRequestsFixture';
import { readCreativeInterpretationCatalog, selectCreativeInterpretationCall } from './highLevelIntentWorkflowFixture';
import { metricGoalAudioBuffer, readMetricPublication } from './metricGoalWorkflowFixture';
import { assertMatchesObject, assertSameValue } from './planWithMeasurementsAssertions';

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

describe('compatible three-kind comparison inside the existing turn ceiling', () => {
    it('earns exactly five turns and requires actual track, bus and full-preview master observations', async () => {
        configureOfflinePpqEndpointProjection({ project: projectPpqEndpoints, resolveTempoAtBeat });
        const live = trackStore.value;
        if (live === null) {
            throw new Error('Expected the real project fixture.');
        }
        trackStore.set({
            ...live,
            tracks: [
                ...live.tracks.map((track) => {
                    if (track.id === 'drums') {
                        return {
                            ...track,
                            devices: [
                                ...track.devices,
                                {
                                    id: 'drums-tone',
                                    name: 'Drums Tone',
                                    type: 'builtin-eq',
                                    bypassed: false,
                                    parameterValues: { 'eq-high-freq': 1000, 'eq-high-gain': 0 },
                                },
                            ],
                        };
                    }
                    if (track.id === 'bass') {
                        return { ...track, outputId: 'reference-bus' };
                    }
                    return track;
                }),
                createTrack({ id: 'reference-bus', name: 'Reference Bus', kind: 'bus' }),
            ],
        });
        flushAutomergeStorageWrites();
        const prompt = 'Make Drums brighter than Reference Bus and the Master output over Chorus';
        const runId = 'cross-kind-comparison';
        expect(
            agentRunLifecycle.create({
                runId,
                request: prompt,
                mode: 'apply',
                createdRevision: captureProjectRevision(),
            })
        ).toEqual({ status: 'created' });
        agentRunLifecycle.transitionPhase({ runId, phase: 'planning' });
        const context = getProjectContext();
        const revision = captureProjectRevision();
        const before = {
            tracks: structuredClone(trackStore.value),
            undo: structuredClone(undoHistoryStore.value),
            transport: structuredClone(transportStore.value),
            revision,
        };
        const starts: string[] = [];
        type Tracks = NonNullable<typeof trackStore.value>['tracks'];
        function components(tracks: readonly Tracks[number][]) {
            const drums = tracks.find((track) => track.id === 'drums');
            const bass = tracks.find((track) => track.id === 'bass');
            if (drums === undefined || bass === undefined) {
                throw new Error('Expected actual mix contributors.');
            }
            const highDb =
                drums.devices.find((device) => device.id === 'drums-tone')?.parameterValues['eq-high-gain'] ?? 0;
            return { low: 0.2 * drums.gain, high: 0.2 * drums.gain * 10 ** (highDb / 20), bass: 0.5 * bass.gain };
        }
        function mix(tracks: readonly Tracks[number][], seconds: number) {
            const value = components(tracks);
            return metricGoalAudioBuffer(
                (time) =>
                    value.low * Math.sin(2 * Math.PI * 150 * time) +
                    value.high * Math.sin(2 * Math.PI * 2000 * time) +
                    value.bass * Math.sin(2 * Math.PI * 1200 * time),
                seconds
            );
        }
        audio.renderTrackSubgraphOffline.mockImplementation(async (input: RenderInput) => {
            starts.push(input.targetTrackId);
            const tracks = input.source?.project.tracks?.tracks ?? trackStore.value?.tracks ?? [];
            const values = components(tracks);
            if (input.targetTrackId === 'reference-bus') {
                return metricGoalAudioBuffer(
                    (time) => values.bass * Math.sin(2 * Math.PI * 1200 * time),
                    (input.endBeat - input.startBeat) / 2
                );
            }
            if (input.targetTrackId !== 'drums') {
                throw new Error('Unexpected isolated comparison target.');
            }
            return metricGoalAudioBuffer(
                (time) =>
                    values.low * Math.sin(2 * Math.PI * 150 * time) + values.high * Math.sin(2 * Math.PI * 2000 * time),
                (input.endBeat - input.startBeat) / 2
            );
        });
        audio.renderOffline.mockImplementation(async (options: Parameters<typeof captureOfflineRenderInput>[0]) => {
            starts.push('master');
            return mix(trackStore.value?.tracks ?? [], options.durationBeats / 2);
        });
        audio.renderOfflineInput.mockImplementation(async (input: Parameters<typeof renderOfflineInput>[0]) => {
            starts.push('master');
            return mix(input.renderContext.tracks?.tracks ?? [], input.outputDurationSeconds);
        });
        const proposal = {
            schemaVersion: 1,
            items: [
                {
                    id: 'brighten-drums',
                    name: 'setDeviceParameter',
                    arguments: { paramId: 'eq-high-gain', value: 6 },
                    selector: {
                        targetArgument: 'deviceId',
                        entity: 'device',
                        where: { name: 'Drums Tone' },
                        quantity: { unit: 'targets', exactly: 1 },
                    },
                },
            ],
        };
        const observedTurns: number[] = [];
        vi.mocked(generateToolPlanningOutcome).mockImplementation(
            async (_system, userMessage, schemas, _signal, _prompt, _observer, _identity, _admission, directive) => {
                const turn = observedTurns.length + 1;
                observedTurns.push(turn);
                expect(userMessage).not.toContain(SECTION_ID);
                if (turn === 1) {
                    const catalog = readCreativeInterpretationCatalog(userMessage, schemas);
                    const base = selectCreativeInterpretationCall({
                        catalog,
                        modeId: 'edit',
                        targetObjectIds: ['drums'],
                        dimensions: ['processing'],
                    });
                    const schema = schemas.find(
                        (candidate: Parameters<typeof generateToolPlanningOutcome>[2][number]) =>
                            candidate.function.name === base.name
                    );
                    if (schema === undefined) {
                        throw new Error('Missing published joint intake.');
                    }
                    const objective = readMetricPublication(schema).find((candidate) =>
                        candidate.goals.some((goal) => goal.relation === 'greater-than-current')
                    );
                    if (objective === undefined) {
                        throw new Error('Missing actual comparison policy.');
                    }
                    const target = advertisedAnswerCandidateId([schemas, userMessage], 'drums');
                    const range = advertisedAnswerCandidateId([schemas, userMessage], 'Chorus', 'ranges');
                    const call = {
                        ...base,
                        id: 'cross-kind-intake',
                        arguments: {
                            ...base.arguments,
                            answer: null,
                            metricIntent: {
                                kind: 'comparative',
                                uncertainty: 'none',
                                objectives: ['reference-bus', 'master'].map((id) => ({
                                    objectiveId: objective.id,
                                    scopeCandidateId: target,
                                    referenceScopeCandidateId: advertisedAnswerCandidateId([schemas, userMessage], id),
                                    rangeCandidateId: range,
                                })),
                            },
                        },
                    };
                    assertSameValue(matchesJsonSchema(call.arguments, schema.function.parameters), true);
                    return { status: 'complete', proposal: null, toolCalls: [call] };
                }
                if (turn >= 2 && turn <= 4) {
                    let scope: { kind: 'master' } | { kind: 'tracks' | 'buses'; ids: string[] } = {
                        kind: 'tracks',
                        ids: ['drums'],
                    };
                    if (turn === 3) {
                        scope = { kind: 'buses', ids: ['reference-bus'] };
                    }
                    if (turn === 4) {
                        scope = { kind: 'master' };
                    }
                    return {
                        status: 'complete',
                        proposal: null,
                        toolCalls: [
                            {
                                id: `cross-kind-preview-${String(turn)}`,
                                name: 'analysis.measure',
                                arguments: {
                                    subject: 'preview',
                                    scope,
                                    range: { startBeat: 0, endBeat: 4 },
                                    metrics: ['spectralCentroid'],
                                    proposal,
                                },
                            },
                        ],
                    };
                }
                expect(turn).toBe(5);
                expect(directive).toMatchObject({ mode: 'required' });
                return {
                    status: 'complete',
                    proposal: null,
                    toolCalls: [
                        {
                            id: 'cross-kind-proposal',
                            name: 'command.batch.propose',
                            arguments: { commands: [], compiledCallIds: ['cross-kind-preview-2'] },
                        },
                    ],
                };
            }
        );
        const planned = await parsePromptToActions({
            prompt,
            context,
            projectRevision: revision,
            streamIdentity: { runId, requestId: 'cross-kind-request', cancellationGeneration: 0 },
            onMeasurementAttempt: agentWorkBudget.admitMeasurement(runId),
        });
        expect(planned.rejectionReason, JSON.stringify(planned.applicationToolReceipts)).toBeUndefined();
        expect(observedTurns).toEqual([1, 2, 3, 4, 5]);
        expect(starts).toEqual(['drums', 'drums', 'reference-bus', 'reference-bus', 'master', 'master']);
        expect(planned.actions).toHaveLength(1);
        const compiled = compileAgentActionExecution({
            actions: planned.actions,
            actionLabels: ['Brighten Drums'],
            context,
            group: { groupId: 'cross-kind-group', groupLabel: prompt },
            intent: prompt,
            projectRevision: revision,
            requiresConfirmation: false,
            runId,
            metricGoalState: planned.metricGoalState,
        });
        const state = metricGoalStateCodec(compiled.metricGoalState);
        if (state === null) {
            throw new Error('Expected actual retained metric state.');
        }
        expect(state.proofs).toHaveLength(3);
        expect(new Set(state.proofs.map((proof) => proof.preview.batchContentHash)).size).toBe(1);
        expect(
            evaluateMetricGoalAdmission({ state, commandBatch: compiled.commandBatch, currentRevision: revision })
        ).toMatchObject({
            status: 'verified',
            criteria: [
                { referenceTargetIds: ['reference-bus'], unit: 'hertz' },
                { referenceTargetIds: ['master'], unit: 'hertz' },
            ],
        });
        for (const missingKind of ['buses', 'master']) {
            const incomplete = {
                ...state,
                proofs: state.proofs.filter((proof) => proof.preview.scope.kind !== missingKind),
            };
            assertMatchesObject(
                evaluateMetricGoalAdmission({
                    state: incomplete,
                    commandBatch: compiled.commandBatch,
                    currentRevision: revision,
                }),
                { status: 'blocked', failure: 'incomparable' }
            );
        }
        expect({
            tracks: trackStore.value,
            undo: undoHistoryStore.value,
            transport: transportStore.value,
            revision: captureProjectRevision(),
        }).toEqual(before);
    });
});
