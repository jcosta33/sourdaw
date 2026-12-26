import { expect, vi } from 'vitest';

import { trackStore } from '#/modules/Arrangement/stores';
import { captureProjectRevision } from '#/modules/CrdtDocument/useCases';

import { chatStore } from '../../stores/chatStore';
import { matchesJsonSchema } from '../../validators/matchesJsonSchema';
import { materializePromptCommandPlan } from '../agentRequestOrchestration/materializePromptCommandPlan';
import { persistPromptActionConfirmation } from '../agentRequestOrchestration/persistPromptActionConfirmation';
import { agentRunLifecycle } from '../agentRunLifecycle';
import { agentWorkBudget } from '../agentWorkBudget';
import { confirmPendingChatActions } from '../confirmPendingChatActions';
import { evaluateMetricGoalAdmission } from '../evaluateMetricGoalAdmission';
import { getAgentApprovalView } from '../getAgentApprovalView';
import { getProjectContext } from '../getProjectContext';
import { generateToolPlanningOutcome } from '../llmOrchestration/inference';
import { metricGoalStateCodec } from '../metricGoalStateCodec';
import { parsePromptToActions } from '../parsePromptToActions';

import { advertisedAnswerCandidateId, advertisedAnswerSchema } from './answerWireFixture';
import { RUN_ID, comparativeAudio, type RenderInput } from './comparativeRequestsFixture';
import {
    isRecord,
    readCreativeInterpretationCatalog,
    selectCreativeInterpretationCall,
} from './highLevelIntentWorkflowFixture';
import { metricGoalAudioBuffer, metricGoalProviderPlan, readMetricPublication } from './metricGoalWorkflowFixture';
import { assertSameValue } from './planWithMeasurementsAssertions';

export type Quality = {
    word: string;
    prompt: string;
    metricId: string;
    policyId: string;
    relation: string;
    /** The mix-knob value on Drums Trim that carries the subject past the reference. */
    passing: number;
    /** A value that raises the subject from its own baseline but leaves it on the wrong side of Bass. */
    wrongSide: number;
    shape: (level: number, seconds: number) => AudioBuffer;
};

export const TONE_HZ = 1000;

export function tone(amplitude: number, hz: number) {
    return (time: number) => amplitude * Math.sin(2 * Math.PI * hz * time);
}

/** A stereo buffer whose channels differ, which the mono-duplicating fixture cannot build. */
export function stereoBuffer(
    left: (time: number) => number,
    right: (time: number) => number,
    seconds: number
): AudioBuffer {
    const buffer = metricGoalAudioBuffer(left, seconds);
    const data = buffer.getChannelData(1);
    for (let frame = 0; frame < buffer.length; frame++) {
        data[frame] = right(frame / buffer.sampleRate);
    }
    return buffer;
}

/** Each shape makes its metric rise with the level, so the measured figures decide every verdict. */
export const SHAPES = {
    loudness: (level: number, seconds: number) =>
        metricGoalAudioBuffer(tone(0.1 * 10 ** (level / 20), TONE_HZ), seconds),
    brightness: (level: number, seconds: number) => metricGoalAudioBuffer(tone(0.3, 500 * 2 ** (level / 6)), seconds),
    width: (level: number, seconds: number) => {
        const side = Math.min(1, Math.max(0, level / 12));
        const left = tone(0.3, TONE_HZ);
        const right = tone(0.3 * (1 - 2 * side), TONE_HZ);
        return stereoBuffer(left, right, seconds);
    },
    // A gated tone keeps its peak and loses rms as the gate narrows, so crest factor rises with the level.
    dynamics: (level: number, seconds: number) => {
        const duty = 10 ** (-level / 10);
        const wave = tone(0.3, TONE_HZ);
        return metricGoalAudioBuffer((time) => (time % 0.1 < 0.1 * duty ? wave(time) : 0), seconds);
    },
};

export const QUALITIES: Quality[] = [
    {
        word: 'loudness higher',
        prompt: 'Make Drums louder than Bass over Chorus',
        metricId: 'integratedLoudness',
        policyId: 'integrated-loudness-comparison-v1',
        relation: 'greater-than-current',
        passing: 12,
        wrongSide: 3,
        shape: SHAPES.loudness,
    },
    {
        word: 'loudness as loud as',
        prompt: 'Make Drums as loud as Bass over Chorus',
        metricId: 'integratedLoudness',
        policyId: 'integrated-loudness-match-v1',
        relation: 'match-current',
        passing: 6,
        wrongSide: 3,
        shape: SHAPES.loudness,
    },
    {
        word: 'brightness',
        prompt: 'Make Drums brighter than Bass over Chorus',
        metricId: 'spectralCentroid',
        policyId: 'spectral-centroid-comparison-v1',
        relation: 'greater-than-current',
        passing: 12,
        wrongSide: 3,
        shape: SHAPES.brightness,
    },
    {
        word: 'width',
        prompt: 'Make Drums wider than Bass over Chorus',
        metricId: 'sideEnergyFraction',
        policyId: 'side-energy-fraction-comparison-v1',
        relation: 'greater-than-current',
        passing: 12,
        wrongSide: 3,
        shape: SHAPES.width,
    },
    {
        word: 'dynamics',
        prompt: 'Make Drums more dynamic than Bass over Chorus',
        metricId: 'crestFactor',
        policyId: 'crest-factor-comparison-v1',
        relation: 'greater-than-current',
        passing: 12,
        wrongSide: 3,
        shape: SHAPES.dynamics,
    },
    {
        word: 'punch',
        prompt: 'Make Drums punchier than Bass over Chorus',
        metricId: 'crestFactor',
        policyId: 'crest-factor-comparison-v1',
        relation: 'greater-than-current',
        passing: 12,
        wrongSide: 3,
        shape: SHAPES.dynamics,
    },
];

/** The level each track's own metric starts at before any mix knob moves it. */
const BASE_LEVEL: Record<string, number> = { drums: 0, bass: 6, 'guitar-a': 4, 'guitar-b': 9 };

export type ComparisonRun = {
    quality: Quality;
    prompt?: string;
    /** The reference track ids the scripted provider names; two make the reference a group. */
    reference: 'bass' | 'guitars';
    measured: string[];
    value: number;
};

export function renderQuality(quality: Quality, rendered: string[]): void {
    const audio = comparativeAudio();
    audio.renderTrackSubgraphOffline.mockImplementation(async (input: RenderInput) => {
        rendered.push(input.targetTrackId);
        const track = input.renderTracks.find((candidate) => candidate.id === input.targetTrackId);
        if (track === undefined) {
            throw new Error('Actual renderer target is absent.');
        }
        const trim = track.devices.reduce((total, device) => total + (device.parameterValues['gain-level'] ?? 0), 0);
        return quality.shape((BASE_LEVEL[track.id] ?? 0) + trim, (input.endBeat - input.startBeat) / 2);
    });
}

export function readIntakeSchema(userMessage: string, schemas: Parameters<typeof generateToolPlanningOutcome>[2]) {
    const catalog = readCreativeInterpretationCatalog(userMessage, schemas);
    const base = selectCreativeInterpretationCall({
        catalog,
        modeId: 'edit',
        targetObjectIds: ['drums'],
        dimensions: ['processing'],
    });
    const schema = schemas.find(
        (candidate: Parameters<typeof generateToolPlanningOutcome>[2][number]) => candidate.function.name === base.name
    );
    if (schema === undefined) {
        throw new Error('Expected actual joint selector.');
    }
    return { base, schema, catalog };
}

/** The candidate id of the published scope that groups exactly two tracks. */
export function groupScopeCandidateId(value: unknown): string {
    const schema = advertisedAnswerSchema(value);
    const parsedView: unknown = JSON.parse(schema.description.slice(schema.description.indexOf('View: {') + 6));
    if (!isRecord(parsedView) || !Array.isArray(parsedView.scopes)) {
        throw new Error('Expected the published schema description to carry a view with scopes.');
    }
    const scopes = parsedView.scopes.map((scope: unknown): [string, string[]] => {
        if (!Array.isArray(scope) || scope.length !== 2) {
            throw new Error('Expected each published scope to pair its id with track ids.');
        }
        const [scopeId, trackIds] = scope;
        if (
            typeof scopeId !== 'string' ||
            !Array.isArray(trackIds) ||
            !trackIds.every((trackId: unknown) => typeof trackId === 'string')
        ) {
            throw new Error('Expected each published scope to pair its id with track ids.');
        }
        return [scopeId, trackIds];
    });
    const properties = schema.parameters.properties as {
        answer: { anyOf: Array<{ properties?: Record<string, { items?: { enum: string[] } }> }> };
    };
    const ids = properties.answer.anyOf.find((branch) => branch.properties !== undefined)?.properties?.scopeCandidateIds
        ?.items?.enum;
    const id = ids?.[scopes.findIndex((row) => row[1].length === 2)];
    if (id === undefined) {
        throw new Error('Expected a published two-track scope.');
    }
    return id;
}

/** Plans one comparative request through the scripted provider, rendering with the quality's shape. */
export async function planComparison(input: ComparisonRun) {
    const prompt = input.prompt ?? input.quality.prompt;
    const rendered: string[] = [];
    renderQuality(input.quality, rendered);
    const context = getProjectContext();
    const revision = captureProjectRevision();
    expect(
        agentRunLifecycle.create({ runId: RUN_ID, request: prompt, mode: 'apply', createdRevision: revision })
    ).toEqual({ status: 'created' });
    agentRunLifecycle.transitionPhase({ runId: RUN_ID, phase: 'planning' });
    const before = structuredClone(trackStore.value);
    const offered: Array<{ metric: string | null; policyId: string | null; relation: string }> = [];
    let turns = 0;
    vi.mocked(generateToolPlanningOutcome).mockImplementation(async (_system, userMessage, schemas) => {
        turns += 1;
        if (turns === 1) {
            const { base, schema } = readIntakeSchema(userMessage, schemas);
            const publication = readMetricPublication(schema);
            for (const objective of publication) {
                for (const goal of objective.goals) {
                    offered.push({ metric: goal.metricName, policyId: goal.policyId, relation: goal.relation });
                }
            }
            const objective = publication.find((candidate) =>
                candidate.goals.some(
                    (goal) => goal.policyId === input.quality.policyId && goal.relation === input.quality.relation
                )
            );
            if (objective === undefined) {
                throw new Error(`Expected a published ${input.quality.policyId} ${input.quality.relation} objective.`);
            }
            const wire = [schemas, userMessage];
            const referenceScopeCandidateId =
                input.reference === 'bass' ? advertisedAnswerCandidateId(wire, 'bass') : groupScopeCandidateId(wire);
            const call = {
                ...base,
                id: 'comparison-intake',
                arguments: {
                    ...base.arguments,
                    answer: null,
                    metricIntent: {
                        kind: 'comparative',
                        uncertainty: 'none',
                        objectives: [
                            {
                                objectiveId: objective.id,
                                scopeCandidateId: advertisedAnswerCandidateId(wire, 'drums'),
                                referenceScopeCandidateId,
                                rangeCandidateId: advertisedAnswerCandidateId(wire, 'Chorus', 'ranges'),
                            },
                        ],
                    },
                },
            };
            assertSameValue(matchesJsonSchema(call.arguments, schema.function.parameters), true);
            return { status: 'complete', proposal: null, toolCalls: [call] };
        }
        if (turns === 2) {
            return {
                status: 'complete',
                proposal: null,
                toolCalls: [
                    {
                        id: 'comparison-preview',
                        name: 'analysis.measure',
                        arguments: {
                            subject: 'preview',
                            scope: { kind: 'tracks', ids: input.measured },
                            range: { startBeat: 0, endBeat: 4 },
                            metrics: [input.quality.metricId],
                            proposal: {
                                schemaVersion: 1,
                                items: [
                                    {
                                        id: 'move-drums',
                                        name: 'setDeviceParameter',
                                        arguments: { paramId: 'gain-level', value: input.value },
                                        selector: {
                                            targetArgument: 'deviceId',
                                            entity: 'device',
                                            where: { name: 'Drums Trim' },
                                            quantity: { unit: 'targets', exactly: 1 },
                                        },
                                    },
                                ],
                            },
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
                        id: 'comparison-proposal',
                        name: 'command.batch.propose',
                        arguments: {
                            commands: [],
                            compiledCallIds: ['comparison-preview'],
                            plan: metricGoalProviderPlan(prompt, ['drums-trim']),
                        },
                    },
                ],
            };
        }
        throw new Error('Comparison exceeded its scripted route.');
    });
    const planned = await parsePromptToActions({
        prompt,
        context,
        projectRevision: revision,
        streamIdentity: { runId: RUN_ID, requestId: 'comparison-request', cancellationGeneration: 0 },
        onMeasurementAttempt: agentWorkBudget.admitMeasurement(RUN_ID),
    });
    expect(planned.rejectionReason, JSON.stringify(planned.applicationToolReceipts)).toBeUndefined();
    const materialized = materializePromptCommandPlan({
        userText: prompt,
        runId: RUN_ID,
        assistantMessageId: 'comparison-assistant',
        interactionMode: 'apply',
        trustCeiling: undefined,
        resume: undefined,
        onResumedPlanAccepted: undefined,
        projectRevision: revision,
        context,
        result: { ...planned, requiresConfirmation: true, planningOutcome: { kind: 'proposal' } },
        actionLabels: planned.actions.map((action) => action.type),
        protectedTargetIds: [],
    });
    if (materialized.status !== 'prepared') {
        await materialized.completion;
        throw new Error('The actual comparison plan must remain visible.');
    }
    const compiled = materialized.compiledActionExecution;
    const state = metricGoalStateCodec(compiled.metricGoalState);
    const evaluation = evaluateMetricGoalAdmission({
        state,
        commandBatch: compiled.commandBatch,
        currentRevision: revision,
    });
    return { planned, materialized, compiled, state, evaluation, rendered, offered, before, prompt, revision };
}

type ComparisonPlan = Awaited<ReturnType<typeof planComparison>>;

/** Persists the actual approval card and proves Confirm is refused with nothing written. */
export async function expectConfirmRefused(plan: ComparisonPlan): Promise<void> {
    const audio = comparativeAudio();
    const { planned, materialized, compiled, prompt, revision } = plan;
    if (compiled.agentApproval === null) {
        throw new Error('Expected an approval card.');
    }
    chatStore.set({
        messages: [{ id: 'comparison-assistant', role: 'assistant', content: 'Comparison plan', timestamp: 1 }],
        isGenerating: false,
        enableReasoning: true,
        chatMode: 'prompt',
    });
    const confirmationId = persistPromptActionConfirmation({
        runId: RUN_ID,
        prompt,
        assistantMessageId: 'comparison-assistant',
        actions: planned.actions,
        actionLabels: planned.actions.map((action) => action.type),
        commandEnvelopes: compiled.commandEnvelopes,
        commandBatch: compiled.commandBatch,
        agentApproval: compiled.agentApproval,
        metricGoalState: compiled.metricGoalState,
        affectedIds: ['drums'],
        protectedUnchanged: [],
        protectionFacts: planned.protectionFacts,
        executionMode: 'atomic',
        group: materialized.commandGroup,
        projectRevision: revision,
        parsedCommandBatch: materialized.parsedCommandBatch,
        content: prompt,
    });
    if (confirmationId === null) {
        throw new Error('Expected the pending confirmation to persist.');
    }
    expect(getAgentApprovalView({ confirmationId })?.canConfirm).toBe(false);
    agentRunLifecycle.transitionPhase({ runId: RUN_ID, phase: 'waiting-for-approval' });
    const writesBefore = audio.updateDeviceParam.mock.calls.length;
    expect(await confirmPendingChatActions({ confirmationId })).toMatchObject({ status: 'failed' });
    expect(audio.updateDeviceParam.mock.calls.length).toBe(writesBefore);
    expect(trackStore.value).toEqual(plan.before);
    expect(captureProjectRevision()).toBe(revision);
}
