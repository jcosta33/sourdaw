import { expect, vi } from 'vitest';

import { trackStore } from '#/modules/Arrangement/stores';
import { undoHistoryStore } from '#/modules/Command/stores';
import { captureProjectRevision } from '#/modules/CrdtDocument/useCases';
import { transportStore } from '#/modules/Transport/stores';

import { type ToolCallResult } from '../../models/ToolCallResult';
import { aiActionHistoryStore } from '../../stores/aiActionHistoryStore';
import { pendingActionConfirmationStore } from '../../stores/pendingActionConfirmationStore';
import { matchesJsonSchema } from '../../validators/matchesJsonSchema';
import { agentRunLifecycle } from '../agentRunLifecycle';
import { agentWorkBudget } from '../agentWorkBudget';
import { getProjectContext } from '../getProjectContext';
import { generateToolPlanningOutcome } from '../llmOrchestration/inference';
import { parsePromptToActions } from '../parsePromptToActions';

import { advertisedAnswerCandidateId } from './answerWireFixture';
import {
    PROMPT,
    RUN_ID,
    SECTION_ID,
    type ComparativeAudioMock,
    type RenderInput,
    sine,
} from './comparativeRequestsFixture';
import { readCreativeInterpretationCatalog, selectCreativeInterpretationCall } from './highLevelIntentWorkflowFixture';
import { metricGoalProviderPlan, readMetricPublication } from './metricGoalWorkflowFixture';
import { assertSameValue } from './planWithMeasurementsAssertions';

export const PREVIEW_MODES = [
    'matched',
    'reference-changed',
    'one-sided',
    'unsupported-fader',
    'confirmation-matched',
    'confirmation-replaced-proof',
    'direct-replaced-proof',
    'refinement-literal',
    'scheduled-fresh-proof',
] as const;
export type PreviewMode = (typeof PREVIEW_MODES)[number];

export async function createComparativePreviewScenario(mode: PreviewMode, audio: ComparativeAudioMock) {
    const confirmation = mode.startsWith('confirmation-') || mode === 'refinement-literal';
    const matched =
        mode === 'matched' || confirmation || mode === 'direct-replaced-proof' || mode === 'scheduled-fresh-proof';
    let renders = 0;
    audio.renderTrackSubgraphOffline.mockImplementation(async (input: RenderInput) => {
        renders += 1;
        const track = input.renderTracks.find((candidate) => candidate.id === input.targetTrackId);
        if (track === undefined) {
            throw new Error('Actual renderer target is absent.');
        }
        const levelDb = track.devices.reduce((total, device) => total + (device.parameterValues['gain-level'] ?? 0), 0);
        const gain = track.gain * 10 ** (levelDb / 20);
        return sine(0.5 * gain, (input.endBeat - input.startBeat) / 2);
    });
    let prompt = PROMPT;
    if (mode === 'reference-changed') {
        prompt += ', and lower Bass using Bass Trim';
    }
    const previewItems: Array<Record<string, unknown>> = [
        {
            id: 'match-drums',
            name: 'setDeviceParameter',
            arguments: { paramId: 'gain-level', value: 20 * Math.log10(0.5) },
            selector: {
                targetArgument: 'deviceId',
                entity: 'device',
                where: { name: 'Drums Trim' },
                quantity: { unit: 'targets', exactly: 1 },
            },
        },
    ];
    if (mode === 'reference-changed') {
        previewItems.push({
            id: 'lower-reference',
            name: 'setDeviceParameter',
            arguments: { paramId: 'gain-level', value: 20 * Math.log10(0.5) },
            selector: {
                targetArgument: 'deviceId',
                entity: 'device',
                where: { name: 'Bass Trim' },
                quantity: { unit: 'targets', exactly: 1 },
            },
        });
    }
    if (mode === 'unsupported-fader') {
        previewItems.splice(0, previewItems.length, {
            id: 'unsupported-fader',
            name: 'setTrackGain',
            arguments: { gain: 0.4 },
            selector: {
                targetArgument: 'trackId',
                entity: 'track',
                where: { name: 'Drums' },
                quantity: { unit: 'targets', exactly: 1 },
            },
        });
    }
    const context = getProjectContext();
    const revision = captureProjectRevision();
    expect(
        agentRunLifecycle.create({ runId: RUN_ID, request: prompt, mode: 'apply', createdRevision: revision })
    ).toEqual({ status: 'created' });
    agentRunLifecycle.transitionPhase({ runId: RUN_ID, phase: 'planning' });

    const before = {
        tracks: structuredClone(trackStore.value),
        undo: structuredClone(undoHistoryStore.value),
        transport: structuredClone(transportStore.value),
        revision,
        confirmations: structuredClone(pendingActionConfirmationStore.value),
        history: structuredClone(aiActionHistoryStore.value),
    };
    const outgoing: string[] = [];
    vi.mocked(generateToolPlanningOutcome).mockImplementation(async (_system, userMessage, schemas) => {
        outgoing.push(userMessage);
        expect(userMessage).not.toContain(SECTION_ID);
        const turn = outgoing.length;
        if (turn === 1) {
            const catalog = readCreativeInterpretationCatalog(userMessage, schemas);
            const base = selectCreativeInterpretationCall({
                catalog,
                modeId: 'edit',
                targetObjectIds: mode === 'reference-changed' ? ['drums', 'bass'] : ['drums'],
                dimensions: ['processing'],
            });
            const schema = schemas.find(
                (candidate: Parameters<typeof generateToolPlanningOutcome>[2][number]) =>
                    candidate.function.name === base.name
            );
            if (schema === undefined) {
                throw new Error('Expected actual joint selector.');
            }
            const objective = readMetricPublication(schema).find((candidate) =>
                candidate.goals.some((goal) => goal.policyId === 'integrated-loudness-match-v1')
            );
            if (objective === undefined) {
                throw new Error('Expected app-owned loudness criterion.');
            }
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
                                scopeCandidateId: advertisedAnswerCandidateId([schemas, userMessage], 'drums'),
                                referenceScopeCandidateId: advertisedAnswerCandidateId([schemas, userMessage], 'bass'),
                                rangeCandidateId: advertisedAnswerCandidateId(
                                    [schemas, userMessage],
                                    'Chorus',
                                    'ranges'
                                ),
                            },
                        ],
                    },
                },
            };
            assertSameValue(matchesJsonSchema(call.arguments, schema.function.parameters), true);
            return { status: 'complete', proposal: null, toolCalls: [call] };
        }
        if (turn === 2) {
            const calls: ToolCallResult[] = [
                {
                    id: 'comparison-preview',
                    name: 'analysis.measure',
                    arguments: {
                        subject: 'preview',
                        scope: { kind: 'tracks', ids: mode === 'one-sided' ? ['drums'] : ['drums', 'bass'] },
                        range: { startBeat: 0, endBeat: 4 },
                        metrics: ['integratedLoudness'],
                        proposal: { schemaVersion: 1, items: previewItems },
                    },
                },
            ];
            if (mode === 'unsupported-fader') {
                calls.push({
                    id: 'fader-discovery',
                    name: 'agent.catalog.discover',
                    arguments: { category: 'command', names: ['setTrackGain'] },
                });
            }
            return { status: 'complete', proposal: null, toolCalls: calls };
        }
        if (turn === 3) {
            let argumentsValue: Record<string, unknown> = {
                commands: [],
                compiledCallIds: ['comparison-preview'],
            };
            let targetIds = ['drums-trim'];
            if (mode === 'unsupported-fader') {
                argumentsValue = {
                    commands: [{ name: 'setTrackGain', arguments: { trackId: 'drums', gain: 0.4 } }],
                };
                targetIds = ['drums'];
            } else if (mode === 'reference-changed') {
                targetIds = ['drums-trim', 'bass-trim'];
            }
            return {
                status: 'complete',
                proposal: null,
                toolCalls: [
                    {
                        id: 'comparison-proposal',
                        name: 'command.batch.propose',
                        arguments: {
                            ...argumentsValue,
                            plan: metricGoalProviderPlan(prompt, targetIds),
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
    return {
        mode,
        confirmation,
        matched,
        prompt,
        previewItems,
        context,
        revision,
        before,
        outgoing,
        renders,
        planned,
    };
}

export type ComparativePreviewScenario = Awaited<ReturnType<typeof createComparativePreviewScenario>>;
