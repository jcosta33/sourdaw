import { expect } from 'vitest';

import { trackStore } from '#/modules/Arrangement/stores';
import { undoHistoryStore } from '#/modules/Command/stores';
import { executeVersionedCommandBatchEnvelope } from '#/modules/Command/useCases';
import { captureProjectRevision } from '#/modules/CrdtDocument/useCases';
import { transportStore } from '#/modules/Transport/stores';

import { aiActionHistoryStore } from '../../stores/aiActionHistoryStore';
import { chatStore } from '../../stores/chatStore';
import { pendingActionConfirmationStore } from '../../stores/pendingActionConfirmationStore';
import { materializePromptCommandPlan } from '../agentRequestOrchestration/materializePromptCommandPlan';
import { persistPromptActionConfirmation } from '../agentRequestOrchestration/persistPromptActionConfirmation';
import { agentRunLifecycle } from '../agentRunLifecycle';
import { confirmPendingChatActions } from '../confirmPendingChatActions';
import { evaluateMetricGoalAdmission } from '../evaluateMetricGoalAdmission';
import { getAgentApprovalView } from '../getAgentApprovalView';
import { metricGoalStateCodec } from '../metricGoalStateCodec';

import { RUN_ID, SECTION_ID, comparativeAudio } from './comparativeRequestsFixture';
import { type ComparativePreviewScenario } from './comparativeRequestsPreviewScenarioFixture';
import {
    assertContainsEqual,
    assertEqualValue,
    assertLength,
    assertMatchesObject,
    assertSameValue,
    objectContainingValue,
    stringContainingValue,
} from './planWithMeasurementsAssertions';

export async function verifyComparativePreviewOutcome(scenario: ComparativePreviewScenario) {
    const audio = comparativeAudio();
    const { mode, planned, outgoing, renders, before, prompt, context, revision, confirmation, matched } = scenario;
    expect(planned.rejectionReason, JSON.stringify(planned.applicationToolReceipts)).toBeUndefined();
    if (mode === 'unsupported-fader') {
        assertMatchesObject(planned.actions[0], {
            type: 'setTrackGain',
            payload: { trackId: 'drums', gain: 0.4 },
        });
        assertContainsEqual(
            planned.applicationToolReceipts,
            objectContainingValue({
                callId: 'comparison-preview',
                status: 'failure',
                error: objectContainingValue({
                    code: 'preview-unavailable',
                    safeMessage:
                        'The proposal could not be previewed: Action cannot execute inside an isolated preview: setTrackGain',
                }),
            })
        );
    } else {
        assertMatchesObject(planned.actions[0], {
            type: 'setDeviceParameter',
            payload: { deviceId: 'drums-trim', paramId: 'gain-level', value: 20 * Math.log10(0.5) },
        });
    }
    expect(planned.actions).toHaveLength(mode === 'reference-changed' ? 2 : 1);
    if (mode === 'reference-changed') {
        assertMatchesObject(planned.actions[1], {
            type: 'setDeviceParameter',
            payload: { deviceId: 'bass-trim', paramId: 'gain-level', value: 20 * Math.log10(0.5) },
        });
    }
    expect(outgoing).toHaveLength(3);
    let expectedRenders = 4;
    if (mode === 'one-sided') {
        expectedRenders = 2;
    }
    if (mode === 'unsupported-fader') {
        expectedRenders = 0;
    }
    expect(renders).toBe(expectedRenders);
    expect({
        tracks: trackStore.value,
        undo: undoHistoryStore.value,
        transport: transportStore.value,
        revision: captureProjectRevision(),
        confirmations: pendingActionConfirmationStore.value,
        history: aiActionHistoryStore.value,
    }).toEqual(before);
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
        result: {
            ...planned,
            requiresConfirmation: confirmation || planned.requiresConfirmation,
            planningOutcome: { kind: 'proposal' },
        },
        actionLabels: planned.actions.map((action) => action.type),
        protectedTargetIds: [],
    });
    if (materialized.status !== 'prepared') {
        await materialized.completion;
        throw new Error('The actual comparison plan must remain visible.');
    }
    const compiled = materialized.compiledActionExecution;
    const state = metricGoalStateCodec(compiled.metricGoalState);
    expect(state?.authorities[0]?.goals[0]).toMatchObject({
        targetIds: ['drums'],
        referenceTargetIds: ['bass'],
        range: { sectionId: SECTION_ID, startBeat: 0, endBeat: 4 },
        tolerance: 0.1,
    });
    if (mode === 'unsupported-fader') {
        assertLength(state?.proofs, 0);
    } else {
        assertSameValue(state?.proofs[0]?.preview.range.sectionId, SECTION_ID);
    }
    const evaluation = evaluateMetricGoalAdmission({
        state,
        commandBatch: compiled.commandBatch,
        currentRevision: revision,
    });
    if (!matched) {
        assertMatchesObject(evaluation, {
            status: 'blocked',
            failure: mode === 'reference-changed' ? 'out-of-tolerance' : 'incomparable',
        });
        assertSameValue(compiled.requiresConfirmation, true);
        if (mode === 'reference-changed') {
            if (compiled.agentApproval === null) {
                throw new Error('Expected approval');
            }
            chatStore.set({
                messages: [{ id: 'comparison-assistant', role: 'assistant', content: 'Comparison plan', timestamp: 1 }],
                isGenerating: false,
                enableReasoning: true,
                chatMode: 'prompt',
            });
            const id = persistPromptActionConfirmation({
                runId: RUN_ID,
                prompt,
                assistantMessageId: 'comparison-assistant',
                actions: planned.actions,
                actionLabels: planned.actions.map((action) => action.type),
                commandEnvelopes: compiled.commandEnvelopes,
                commandBatch: compiled.commandBatch,
                agentApproval: compiled.agentApproval,
                metricGoalState: compiled.metricGoalState,
                affectedIds: ['drums', 'bass'],
                protectedUnchanged: [],
                protectionFacts: planned.protectionFacts,
                executionMode: 'atomic',
                group: materialized.commandGroup,
                projectRevision: revision,
                parsedCommandBatch: materialized.parsedCommandBatch,
                content: 'Compare Drums with Bass',
            });
            if (id === null) {
                throw new Error('Expected persisted comparison');
            }
            assertSameValue(getAgentApprovalView({ confirmationId: id })?.canConfirm, false);
            agentRunLifecycle.transitionPhase({ runId: RUN_ID, phase: 'waiting-for-approval' });
            const writesBefore = audio.updateDeviceParam.mock.calls.length;
            const refused = await confirmPendingChatActions({ confirmationId: id });
            assertMatchesObject(refused, {
                status: 'failed',
                reason: stringContainingValue('This change cannot be applied because'),
            });
            assertMatchesObject(refused, {
                reason: stringContainingValue('Use Re-preview to measure again'),
            });
            assertSameValue(audio.updateDeviceParam.mock.calls.length, writesBefore);
            assertSameValue(captureProjectRevision(), revision);
        } else {
            const refused = await executeVersionedCommandBatchEnvelope(compiled.commandBatch);
            assertSameValue(refused.status, 'rejected');
        }
        assertEqualValue(trackStore.value, before.tracks);
        assertEqualValue(undoHistoryStore.value, before.undo);
        return null;
    }
    expect(evaluation).toMatchObject({
        status: 'verified',
        criteria: [{ unit: 'LUFS', reference: [expect.any(Number)], observed: [expect.any(Number)] }],
    });
    expect(Math.abs(evaluation.criteria[0]!.observed[0]! - evaluation.criteria[0]!.reference[0]!)).toBeLessThanOrEqual(
        0.1
    );
    return { materialized, compiled, state, evaluation };
}

export type ComparativePreviewOutcome = NonNullable<Awaited<ReturnType<typeof verifyComparativePreviewOutcome>>>;
