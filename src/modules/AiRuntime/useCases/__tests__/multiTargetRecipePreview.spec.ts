import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { registerSupportingServicePorts } from '#/app/registerSupportingServicePorts';
import { flushAutomergeStorageWrites } from '#/infra/store/storage/createAutomergeStorage';
import { trackStore } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';
import { type renderTrackSubgraphOffline } from '#/modules/AudioEngine/useCases';
import { clearAgentMeasurementArtifacts, getAgentMeasurementArtifacts } from '#/modules/AudioRendering/useCases';
import { undoHistoryStore } from '#/modules/Command/stores';
import { captureProjectRevision } from '#/modules/CrdtDocument/useCases';

import { aiBackendPreferenceStore } from '../../stores/aiBackendPreferenceStore';
import { chatStore } from '../../stores/chatStore';
import { materializePromptCommandPlan } from '../agentRequestOrchestration/materializePromptCommandPlan';
import { agentRunLifecycle } from '../agentRunLifecycle';
import { agentWorkBudget } from '../agentWorkBudget';
import { evaluateMetricGoalAdmission } from '../evaluateMetricGoalAdmission';
import { getProjectContext } from '../getProjectContext';
import { generateToolPlanningOutcome } from '../llmOrchestration/inference';
import { metricGoalStateCodec } from '../metricGoalStateCodec';
import { parsePromptToActions } from '../parsePromptToActions';

import {
    configureMetricGoalProject,
    metricGoalAudioBuffer,
    metricGoalProviderPlan,
    resetMetricGoalProject,
} from './metricGoalWorkflowFixture';

registerDeviceEnginePorts();
registerSupportingServicePorts();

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

const PROMPT = 'The backing vocals sound harsh in the chorus';
const SECTION_ID = 'private-harsh-chorus-section';
const RUN_ID = 'measured-harsh-backing-vocals';
const LEFT = 'backing-vocals-l';
const RIGHT = 'backing-vocals-r';
const TARGETS = [LEFT, RIGHT];
const METRICS = ['frequencyBandEnergy', 'spectralCentroid'];

/** Each track's own source levels, unequal so a figure read from the wrong target cannot pass for the right one. */
const SOURCE_LEVELS: Readonly<Record<string, { low: number; presence: number; air: number }>> = {
    [LEFT]: { low: 0.2, presence: 0.3, air: 0.1 },
    [RIGHT]: { low: 0.25, presence: 0.2, air: 0.15 },
};

beforeEach(() => {
    configureMetricGoalProject({
        label: 'harsh backing vocals',
        tracks: [
            createTrack({ id: 'master', name: 'Master', kind: 'master' }),
            createTrack({ id: LEFT, name: 'Backing Vocals L', kind: 'audio' }),
            createTrack({ id: RIGHT, name: 'Backing Vocals R', kind: 'audio' }),
        ],
        sections: [{ id: SECTION_ID, name: 'Chorus', startBeat: 0, endBeat: 4, color: '#ffffff' }],
    });
    aiBackendPreferenceStore.set('auto');
    vi.mocked(generateToolPlanningOutcome).mockReset();
    for (const port of Object.values(audio)) {
        port.mockReset();
    }
    audio.renderOffline.mockImplementation(async () => {
        throw new Error('Named backing vocals must use their isolated project render.');
    });
    audio.renderOfflineInput.mockImplementation(async () => {
        throw new Error('Named backing vocals must use their isolated preview render.');
    });
    // The isolated render of one target: its own source, shaped by the equalizers its own track holds.
    audio.renderTrackSubgraphOffline.mockImplementation(
        async (input: Parameters<typeof renderTrackSubgraphOffline>[0]) => {
            const target = input.renderTracks.find((track) => track.id === input.targetTrackId);
            const levels = SOURCE_LEVELS[input.targetTrackId];
            if (target === undefined || levels === undefined) {
                throw new Error('Missing actual isolated target.');
            }
            const gain = (paramId: string) =>
                10 **
                (target.devices
                    .filter((device) => device.type === 'builtin-eq')
                    .reduce((total, device) => total + (device.parameterValues[paramId] ?? 0), 0) /
                    20);
            const presence = levels.presence * gain('eq-mid-gain');
            const air = levels.air * gain('eq-high-gain');
            return metricGoalAudioBuffer(
                (seconds) =>
                    levels.low * Math.sin(2 * Math.PI * 150 * seconds) +
                    presence * Math.sin(2 * Math.PI * 4500 * seconds) +
                    air * Math.sin(2 * Math.PI * 10000 * seconds),
                (input.endBeat - input.startBeat) / 2
            );
        }
    );
});
afterEach(() => {
    vi.restoreAllMocks();
    aiBackendPreferenceStore.set('auto');
    resetMetricGoalProject();
});

type PreviewSource = { recipeCallIds: string[] } | { recipeCallId: string };

/**
 * The three-turn plan: one vocal-dark expansion per backing vocal in one turn, one preview,
 * and a proposal adopting the call ids `adopted` names.
 */
async function planHarshBackingVocals(input: { source: PreviewSource; adopted: string[] }) {
    expect(
        agentRunLifecycle.create({
            runId: RUN_ID,
            request: PROMPT,
            mode: 'apply',
            createdRevision: captureProjectRevision(),
        })
    ).toEqual({ status: 'created' });
    agentRunLifecycle.transitionPhase({ runId: RUN_ID, phase: 'planning' });
    chatStore.set({
        messages: [{ id: 'harsh-assistant', role: 'assistant', content: 'Planning', timestamp: 1 }],
        isGenerating: false,
        enableReasoning: true,
        chatMode: 'prompt',
    });
    flushAutomergeStorageWrites();
    const context = getProjectContext();
    const revision = captureProjectRevision();
    let turns = 0;
    vi.mocked(generateToolPlanningOutcome).mockImplementation(async () => {
        turns += 1;
        if (turns === 1) {
            return {
                status: 'complete',
                proposal: null,
                toolCalls: [
                    { id: 'dark-l', name: 'recipe.expand', arguments: { recipeId: 'vocal-dark', targetId: LEFT } },
                    { id: 'dark-r', name: 'recipe.expand', arguments: { recipeId: 'vocal-dark', targetId: RIGHT } },
                ],
            };
        }
        if (turns === 2) {
            return {
                status: 'complete',
                proposal: null,
                toolCalls: [
                    {
                        id: 'harsh-preview',
                        name: 'analysis.measure',
                        arguments: {
                            subject: 'preview',
                            scope: { kind: 'tracks', ids: TARGETS },
                            range: { startBeat: 0, endBeat: 4 },
                            metrics: METRICS,
                            ...input.source,
                        },
                    },
                ],
            };
        }
        if (turns === 3) {
            return {
                status: 'complete',
                proposal: null,
                toolCalls: [
                    {
                        id: 'harsh-proposal',
                        name: 'command.batch.propose',
                        arguments: {
                            commands: [],
                            compiledCallIds: input.adopted,
                            plan: metricGoalProviderPlan(PROMPT, TARGETS),
                        },
                    },
                ],
            };
        }
        throw new Error('The two-target plan exceeded its three scripted turns.');
    });
    const planned = await parsePromptToActions({
        prompt: PROMPT,
        context,
        projectRevision: revision,
        streamIdentity: { runId: RUN_ID, requestId: 'harsh-request', cancellationGeneration: 0 },
        onMeasurementAttempt: agentWorkBudget.admitMeasurement(RUN_ID),
    });
    expect(planned.rejectionReason, JSON.stringify(planned.applicationToolReceipts)).toBeUndefined();
    expect(turns).toBe(3);
    const materialized = materializePromptCommandPlan({
        userText: PROMPT,
        runId: RUN_ID,
        assistantMessageId: 'harsh-assistant',
        interactionMode: 'apply',
        trustCeiling: undefined,
        resume: undefined,
        onResumedPlanAccepted: undefined,
        projectRevision: revision,
        context,
        result: { ...planned, planningOutcome: { kind: 'proposal' } },
        actionLabels: planned.actions.map((action) => action.type),
        protectedTargetIds: [],
    });
    if (materialized.status === 'terminal') {
        await materialized.completion;
        throw new Error('The measured two-target plan must remain available for approval.');
    }
    const compiled = materialized.compiledActionExecution;
    const state = metricGoalStateCodec(compiled.metricGoalState);
    const evaluation = evaluateMetricGoalAdmission({
        state,
        commandBatch: compiled.commandBatch,
        currentRevision: revision,
    });
    return { planned, state, evaluation };
}

describe('a measured preview of several retained recipes', () => {
    // Listed in either order, the expansions are measured in the order the run admitted them,
    // producing one content-hashed measured preview bound to both targets.
    it.each([[['dark-l', 'dark-r']], [['dark-r', 'dark-l']]])(
        'admits and verifies a two-target request listed as %j against each target’s own figures',
        async (recipeCallIds) => {
            const before = { tracks: structuredClone(trackStore.value), undo: structuredClone(undoHistoryStore.value) };
            const { planned, evaluation } = await planHarshBackingVocals({
                source: { recipeCallIds },
                adopted: ['harsh-preview'],
            });

            expect(planned.actions.filter((action) => action.type === 'addDevice')).toMatchObject([
                { payload: { trackId: LEFT, deviceType: 'builtin-eq' } },
                { payload: { trackId: RIGHT, deviceType: 'builtin-eq' } },
            ]);
            expect(planned.adoptedRecipes).toMatchObject([
                { recipeId: 'vocal-dark', targetId: LEFT },
                { recipeId: 'vocal-dark', targetId: RIGHT },
            ]);
            expect(evaluation, JSON.stringify(evaluation)).toMatchObject({ status: 'not-required', failure: null });
            const targets = planned.measuredPreview?.targets ?? [];
            expect(targets.map((target) => target.targetId)).toEqual([LEFT, RIGHT]);
            const centroids = targets.map((target) => ({
                targetId: target.targetId,
                from: target.baseline.spectralCentroid,
                to: target.preview.spectralCentroid,
            }));
            for (const centroid of centroids) {
                expect(centroid.from).toMatchObject({ status: 'measured', value: expect.any(Number) });
                expect(centroid.to).toMatchObject({ status: 'measured', value: expect.any(Number) });
                const fromVal =
                    centroid.from?.status === 'measured' && typeof centroid.from.value === 'number'
                        ? centroid.from.value
                        : Number.NaN;
                const toVal =
                    centroid.to?.status === 'measured' && typeof centroid.to.value === 'number'
                        ? centroid.to.value
                        : Number.NaN;
                expect(toVal).toBeLessThan(fromVal);
            }
            // Unequal sources: the two targets' figures differ, so neither was read from the other's render.
            expect(centroids[0]?.from).not.toEqual(centroids[1]?.from);
            expect(trackStore.value).toEqual(before.tracks);
            expect(undoHistoryStore.value).toEqual(before.undo);
        }
    );

    it('keeps no audio from a preview that stops after an earlier batch was measured', async () => {
        // The shorter prefix renders each target live and previewed; the whole batch's first render then fails.
        const rendersPerBatch = 2 * TARGETS.length;
        const sounding = audio.renderTrackSubgraphOffline.getMockImplementation();
        if (sounding === undefined) {
            throw new Error('The spec’s render engine is not set up.');
        }
        let renders = 0;
        audio.renderTrackSubgraphOffline.mockImplementation(async (input) => {
            renders += 1;
            if (renders > rendersPerBatch) {
                throw new Error('The render engine stopped.');
            }
            return sounding(input);
        });
        clearAgentMeasurementArtifacts();

        const { planned } = await planHarshBackingVocals({
            source: { recipeCallIds: ['dark-l', 'dark-r'] },
            adopted: ['dark-l', 'dark-r'],
        });

        expect(renders).toBeGreaterThan(rendersPerBatch);
        expect(planned.applicationToolReceipts?.find(({ callId }) => callId === 'harsh-preview')?.status).not.toBe(
            'success'
        );
        expect(getAgentMeasurementArtifacts()).toEqual([]);
    });

    it('drops measuredPreview when a preview covers only one target while the proposal adopts both', async () => {
        const { planned } = await planHarshBackingVocals({
            source: { recipeCallId: 'dark-l' },
            adopted: ['harsh-preview', 'dark-r'],
        });

        expect(planned.actions.filter((action) => action.type === 'addDevice')).toHaveLength(2);
        expect(planned.measuredPreview?.targets).toHaveLength(2);
    });
});
