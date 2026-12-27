import { expect, vi } from 'vitest';

import { flushAutomergeStorageWrites } from '#/infra/store/storage/createAutomergeStorage';
import { trackStore } from '#/modules/Arrangement/stores';
import { type renderTrackSubgraphOffline } from '#/modules/AudioEngine/useCases';
import { undoHistoryStore } from '#/modules/Command/stores';
import { captureProjectRevision } from '#/modules/CrdtDocument/useCases';
import { transportStore } from '#/modules/Transport/stores';

import { chatStore } from '../../stores/chatStore';
import { matchesJsonSchema } from '../../validators/matchesJsonSchema';
import { agentRunLifecycle } from '../agentRunLifecycle';
import { agentWorkBudget } from '../agentWorkBudget';
import { getProjectContext } from '../getProjectContext';
import { generateToolPlanningOutcome } from '../llmOrchestration/inference';
import { parsePromptToActions } from '../parsePromptToActions';

import { advertisedAnswerCandidateId } from './answerWireFixture';
import {
    isRecord,
    readCreativeInterpretationCatalog,
    selectCreativeInterpretationCall,
} from './highLevelIntentWorkflowFixture';
import { metricGoalAudioBuffer, metricGoalProviderPlan, readMetricPublication } from './metricGoalWorkflowFixture';
import {
    assertSameValue,
    assertMatchesObject,
    assertLength,
    assertLessThanOrEqualValue,
} from './planWithMeasurementsAssertions';
import { PROMPT, RUN_ID, SECTION_ID, type MeasuredPlanAudioMock, type Mode } from './planWithMeasurementsFixture';
import { seedSavableProject } from './projectSaveFixture';
import { decodeReceiptContext, readReceiptSummary } from './receiptContextFixture';

export async function planWarmVocalCase(mode: Mode, audio: MeasuredPlanAudioMock) {
    const multipleRecipes = mode.startsWith('two-recipes');
    const lateRepreview = mode.endsWith('repreview');
    const matchedSingle = mode === 'matched' || lateRepreview;
    const targets = ['vocal'];
    const recipeIds = multipleRecipes ? ['vocal-warm', 'vocal-dark'] : ['vocal-warm'];
    const expectedCommands = multipleRecipes ? 11 : 5;
    let prompt = PROMPT;
    if (multipleRecipes) {
        prompt = 'Make Lead Vocal warmer and darker over Chorus';
    }
    const savedRepreview = mode === 'project-saved-repreview' || mode === 'project-edited-saved-repreview';
    if (savedRepreview) {
        seedSavableProject();
    }
    flushAutomergeStorageWrites();
    let renderStarts = 0;
    audio.renderTrackSubgraphOffline.mockImplementation(
        async (input: Parameters<typeof renderTrackSubgraphOffline>[0]) => {
            renderStarts += 1;
            const vocal = input.renderTracks.find((track) => track.id === input.targetTrackId);
            if (vocal === undefined) {
                throw new Error('Missing actual isolated target.');
            }
            const equalizers = vocal.devices.filter((device) => device.type === 'builtin-eq');
            const eq = equalizers[0];
            if (eq !== undefined && mode === 'render-failed') {
                throw new Error('Controlled preview renderer unavailable.');
            }
            let lowDb = 0;
            let highDb = 0;
            if (mode !== 'contradicted') {
                lowDb = equalizers.reduce((total, device) => total + (device.parameterValues['eq-low-gain'] ?? 0), 0);
                highDb = equalizers.reduce((total, device) => total + (device.parameterValues['eq-high-gain'] ?? 0), 0);
            }
            const low = 0.2 * 10 ** (lowDb / 20);
            const high = (multipleRecipes ? 0.1 : 0.2) * 10 ** (highDb / 20);
            const midDb = equalizers.reduce((total, device) => total + (device.parameterValues['eq-mid-gain'] ?? 0), 0);
            const mid = multipleRecipes ? 0.3 * 10 ** (midDb / 20) : 0;
            return metricGoalAudioBuffer(
                (seconds) =>
                    low * Math.sin(2 * Math.PI * 150 * seconds) +
                    high * Math.sin(2 * Math.PI * 10000 * seconds) +
                    mid * Math.sin(2 * Math.PI * 4500 * seconds),
                (input.endBeat - input.startBeat) / 2
            );
        }
    );
    expect(
        agentRunLifecycle.create({
            runId: RUN_ID,
            request: prompt,
            mode: 'apply',
            createdRevision: captureProjectRevision(),
        })
    ).toEqual({ status: 'created' });
    agentRunLifecycle.transitionPhase({ runId: RUN_ID, phase: 'planning' });
    chatStore.set({
        messages: [{ id: 'warm-assistant', role: 'assistant', content: 'Planning', timestamp: 1 }],
        isGenerating: false,
        enableReasoning: true,
        chatMode: 'prompt',
    });
    const context = getProjectContext();
    const revision = captureProjectRevision();
    const before = {
        revision,
        tracks: structuredClone(trackStore.value),
        undo: structuredClone(undoHistoryStore.value),
        transport: structuredClone(transportStore.value),
    };
    const turns: string[] = [];
    vi.mocked(generateToolPlanningOutcome).mockImplementation(async (_system, userMessage, schemas) => {
        turns.push(userMessage);
        expect(JSON.stringify(schemas)).not.toContain(SECTION_ID);
        expect(userMessage).not.toContain(SECTION_ID);
        expect(userMessage).not.toContain('recipeDigest');
        const turn = turns.length;
        if (turn === 1) {
            const catalog = readCreativeInterpretationCatalog(userMessage, schemas);
            const base = selectCreativeInterpretationCall({
                catalog,
                modeId: 'edit',
                targetObjectIds: targets,
                dimensions: ['processing'],
                creationSlotObjectTypes: ['device'],
            });
            const schema = schemas.find(
                (candidate: Parameters<typeof generateToolPlanningOutcome>[2][number]) =>
                    candidate.function.name === base.name
            );
            if (schema === undefined) {
                throw new Error('Missing actual joint schema.');
            }
            const objective = readMetricPublication(schema).find((candidate) => candidate.recipeId === 'vocal-warm');
            if (objective === undefined) {
                throw new Error('Missing actual authored vocal criterion.');
            }
            const call = {
                ...base,
                id: 'warm-intake',
                arguments: {
                    ...base.arguments,
                    creationSlotIds: catalog.creationSlots
                        .filter(
                            (slot) =>
                                slot.objectType === 'device' &&
                                catalog.targets.some(
                                    (target) =>
                                        target.candidateId === slot.parentCandidateId &&
                                        target.objectIds.length === 1 &&
                                        targets.includes(target.objectIds[0]!)
                                )
                        )
                        .map((slot) => slot.candidateId),
                    answer: null,
                    metricIntent: {
                        kind: 'perceptual',
                        uncertainty: 'none',
                        objectives: recipeIds.map((recipeId) => {
                            const selected = readMetricPublication(schema).find(
                                (candidate) => candidate.recipeId === recipeId
                            );
                            if (selected === undefined) {
                                throw new Error('Missing actual authored objective.');
                            }
                            return {
                                objectiveId: selected.id,
                                scopeCandidateId: advertisedAnswerCandidateId([schemas, userMessage], 'vocal'),
                                referenceScopeCandidateId: null,
                                rangeCandidateId: advertisedAnswerCandidateId(
                                    [schemas, userMessage],
                                    'Chorus',
                                    'ranges'
                                ),
                            };
                        }),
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
                        id: 'warm-baseline',
                        name: 'analysis.measure',
                        arguments: {
                            scope: { kind: 'tracks', ids: ['vocal'] },
                            range: { startBeat: 0, endBeat: 4 },
                            metrics: ['frequencyBandEnergy', 'spectralCentroid'],
                        },
                    },
                    {
                        id: 'warm-discovery',
                        name: 'recipe.discover',
                        arguments: {
                            descriptors: multipleRecipes ? ['warm', 'dark'] : ['warm'],
                            targetId: 'vocal',
                            limit: 2,
                        },
                    },
                ].filter((call) => !multipleRecipes || call.id !== 'warm-baseline'),
            };
        }
        if (turn === 3) {
            const receipt = decodeReceiptContext(readReceiptSummary(userMessage).value).find(
                (entry) => isRecord(entry) && entry.callId === 'warm-discovery'
            );
            assertMatchesObject(receipt, { status: 'success' });
            return {
                status: 'complete',
                proposal: null,
                toolCalls: recipeIds.map((recipeId, index) => ({
                    id: index === 0 ? 'warm-expansion' : 'warm-backing-expansion',
                    name: 'recipe.expand',
                    arguments: { recipeId, targetId: 'vocal' },
                })),
            };
        }
        if (turn === 4) {
            if (multipleRecipes) {
                const summary = readReceiptSummary(userMessage);
                assertSameValue(summary.truncated, false);
                const expansions = decodeReceiptContext(summary.value).filter(
                    (entry) => isRecord(entry) && entry.toolName === 'recipe.expand'
                );
                assertLength(expansions, 2);
                const items = expansions.flatMap((receipt, expansion) => {
                    if (!isRecord(receipt) || !isRecord(receipt.data) || !Array.isArray(receipt.data.commands)) {
                        throw new TypeError('Missing actual successful expansion commands.');
                    }
                    assertSameValue(receipt.status, 'success');
                    return receipt.data.commands.map((command: unknown, index: number) => {
                        if (!isRecord(command) || typeof command.name !== 'string' || !isRecord(command.arguments)) {
                            throw new TypeError('Malformed published compiler command.');
                        }
                        if (command.name === 'addDevice') {
                            const { trackId: _trackId, ...argumentsValue } = command.arguments;
                            return {
                                id: `recipe-${String(expansion)}-${String(index)}`,
                                name: command.name,
                                arguments: argumentsValue,
                                selector: {
                                    targetArgument: 'trackId',
                                    entity: 'track',
                                    where: { name: 'Lead Vocal' },
                                    quantity: { unit: 'targets', exactly: 1 },
                                },
                            };
                        }
                        let argumentsValue = command.arguments;
                        if (
                            mode === 'two-recipes-parameter-drift' &&
                            expansion === 0 &&
                            argumentsValue.paramId === 'eq-low-gain'
                        ) {
                            argumentsValue = { ...argumentsValue, value: 2.5 };
                        }
                        return {
                            id: `recipe-${String(expansion)}-${String(index)}`,
                            name: command.name,
                            arguments: argumentsValue,
                            dependsOn: [`recipe-${String(expansion)}-0`],
                        };
                    });
                });
                if (mode === 'two-recipes-order-drift') {
                    const firstParameter = items[1];
                    const lastParameter = items[4];
                    if (firstParameter === undefined || lastParameter === undefined) {
                        throw new Error('Missing actual first recipe parameter commands.');
                    }
                    items[1] = lastParameter;
                    items[4] = firstParameter;
                }
                return {
                    status: 'complete',
                    proposal: null,
                    toolCalls: [
                        {
                            id: 'warm-preview',
                            name: 'analysis.measure',
                            arguments: {
                                subject: 'preview',
                                scope: { kind: 'tracks', ids: targets },
                                range: { startBeat: 0, endBeat: 4 },
                                metrics: ['frequencyBandEnergy', 'spectralCentroid'],
                                proposal: { schemaVersion: 1, items },
                            },
                        },
                    ],
                };
            }
            return {
                status: 'complete',
                proposal: null,
                toolCalls: [
                    {
                        id: 'warm-preview',
                        name: 'analysis.measure',
                        arguments: {
                            subject: 'preview',
                            recipeCallId: 'warm-expansion',
                            scope: { kind: 'tracks', ids: ['vocal'] },
                            range: { startBeat: 0, endBeat: 4 },
                            metrics: ['frequencyBandEnergy', 'spectralCentroid'],
                        },
                    },
                ],
            };
        }
        if (turn === 5) {
            if (multipleRecipes) {
                const summary = readReceiptSummary(userMessage);
                assertSameValue(summary.truncated, false);
                assertLessThanOrEqualValue(summary.value.length, 8192);
                assertLength(decodeReceiptContext(summary.value), 5);
            }
            let adopted = 'warm-preview';
            if (mode === 'render-failed') {
                adopted = 'warm-expansion';
            }
            return {
                status: 'complete',
                proposal: null,
                toolCalls: [
                    {
                        id: 'warm-proposal',
                        name: 'command.batch.propose',
                        arguments: {
                            commands: [],
                            compiledCallIds: [adopted],
                            plan: metricGoalProviderPlan(prompt, ['vocal']),
                        },
                    },
                ],
            };
        }
        throw new Error('Mix plan exceeded the earned fifth turn.');
    });
    const planned = await parsePromptToActions({
        prompt,
        context,
        projectRevision: revision,
        streamIdentity: { runId: RUN_ID, requestId: 'warm-request', cancellationGeneration: 0 },
        onMeasurementAttempt: agentWorkBudget.admitMeasurement(RUN_ID),
    });
    return {
        mode,
        prompt,
        targets,
        recipeIds,
        multipleRecipes,
        lateRepreview,
        matchedSingle,
        savedRepreview,
        expectedCommands,
        context,
        revision,
        before,
        turns,
        planned,
        renderStarts,
    };
}

export type WarmPlanCase = Awaited<ReturnType<typeof planWarmVocalCase>>;
