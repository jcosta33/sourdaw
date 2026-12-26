import { expect, vi } from 'vitest';

import { trackStore } from '#/modules/Arrangement/stores';
import { undoHistoryStore } from '#/modules/Command/stores';
import { executeVersionedCommandBatchEnvelope, undo } from '#/modules/Command/useCases';
import { captureProjectIdentity, captureProjectRevision } from '#/modules/CrdtDocument/useCases';
import { transportStore } from '#/modules/Transport/stores';

import { readAgentRunState, persistAgentRunState } from '../../stores/agentRunStore';
import { chatStore } from '../../stores/chatStore';
import { proposePendingActionConfirmation } from '../../stores/pendingActionConfirmationStore';
import { materializePromptCommandPlan } from '../agentRequestOrchestration/materializePromptCommandPlan';
import { persistPromptActionConfirmation } from '../agentRequestOrchestration/persistPromptActionConfirmation';
import { agentRunLifecycle } from '../agentRunLifecycle';
import { agentWorkBudget } from '../agentWorkBudget';
import { compileAgentActionExecution } from '../compileAgentActionExecution';
import { confirmPendingChatActions } from '../confirmPendingChatActions';
import { evaluateMetricGoalAdmission } from '../evaluateMetricGoalAdmission';
import { getAgentApprovalView } from '../getAgentApprovalView';
import { generateToolPlanningOutcome } from '../llmOrchestration/inference';
import { metricGoalStateCodec } from '../metricGoalStateCodec';
import { parsePromptToActions } from '../parsePromptToActions';
import { readChatThreadContext } from '../readChatThreadContext';
import { reproposePendingChatActions } from '../reproposePendingChatActions';

import { RUN_ID, comparativeAudio } from './comparativeRequestsFixture';
import { type ComparativePreviewOutcome } from './comparativeRequestsPreviewOutcomeFixture';
import { type ComparativePreviewScenario } from './comparativeRequestsPreviewScenarioFixture';
import { verifyScheduledFreshProof } from './comparativeRequestsScheduledProofFixture';
import { metricGoalProviderPlan, literalMetricIntakeTurn } from './metricGoalWorkflowFixture';
import {
    assertEqualValue,
    assertLength,
    assertMatchesObject,
    assertSameValue,
    assertUndefinedValue,
    stringContainingValue,
} from './planWithMeasurementsAssertions';

export async function verifyComparativePreviewBranches(
    scenario: ComparativePreviewScenario,
    outcome: ComparativePreviewOutcome
): Promise<void> {
    const { mode, planned, prompt, context, revision, before, confirmation, previewItems } = scenario;
    const audio = comparativeAudio();
    const { materialized, compiled, state } = outcome;
    if (state === null) {
        throw new Error('Expected actual retained comparison proof.');
    }
    function replaceRecordedProof(): void {
        const stored = readAgentRunState();
        persistAgentRunState({
            ...stored,
            runs: stored.runs.map((run) => {
                if (run.runId !== RUN_ID || run.plan === null) {
                    return run;
                }
                return { ...run, plan: { ...run.plan, metricGoalState: JSON.stringify({ ...state, proofs: [] }) } };
            }),
        });
    }
    if (mode === 'scheduled-fresh-proof') {
        await verifyScheduledFreshProof(scenario);
        return;
    }
    if (mode === 'refinement-literal') {
        if (compiled.agentApproval === null) {
            throw new Error('Expected the real comparative confirmation binding.');
        }
        chatStore.set({
            messages: [
                {
                    id: 'comparison-user',
                    role: 'user',
                    content: prompt,
                    timestamp: 1,
                    projectId: captureProjectIdentity(),
                },
                {
                    id: 'comparison-assistant',
                    role: 'assistant',
                    content: 'Comparison plan',
                    timestamp: 2,
                    agentRunId: RUN_ID,
                    projectId: captureProjectIdentity(),
                },
            ],
            isGenerating: false,
            enableReasoning: true,
            chatMode: 'prompt',
        });
        const originalId = persistPromptActionConfirmation({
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
            content: 'Compare Drums with Bass',
        });
        if (originalId === null) {
            throw new Error('Expected the actual original card to be persisted.');
        }
        const thread = readChatThreadContext();
        assertSameValue(thread?.pendingProposal?.confirmationId, originalId);
        const refinedPrompt = 'Set device drums-trim gain-level to -6.020599913279624 over Chorus';
        const refinedRun = 'metric-refinement-run';
        assertEqualValue(
            agentRunLifecycle.create({
                runId: refinedRun,
                request: refinedPrompt,
                mode: 'apply',
                createdRevision: revision,
            }),
            { status: 'created' }
        );
        agentRunLifecycle.transitionPhase({ runId: refinedRun, phase: 'planning' });
        let requests = 0;
        vi.mocked(generateToolPlanningOutcome).mockImplementation(async (_system, message, schemas) => {
            requests += 1;
            if (requests === 1) {
                return {
                    status: 'complete',
                    proposal: null,
                    toolCalls: literalMetricIntakeTurn(message, schemas).map((call) => ({
                        ...call,
                        id: 'refinement-intake',
                    })),
                };
            }
            if (requests === 2) {
                return {
                    status: 'complete',
                    proposal: null,
                    toolCalls: [
                        {
                            id: 'refinement-discovery',
                            name: 'agent.catalog.discover',
                            arguments: { category: 'command', names: ['setDeviceParameter'] },
                        },
                    ],
                };
            }
            if (requests === 3) {
                return {
                    status: 'complete',
                    proposal: null,
                    toolCalls: [
                        {
                            id: 'refinement-proposal',
                            name: 'command.batch.propose',
                            arguments: {
                                list: { schemaVersion: 1, items: previewItems },
                                refines: originalId,
                                plan: metricGoalProviderPlan(refinedPrompt, ['drums-trim']),
                            },
                        },
                    ],
                };
            }
            throw new Error('Refinement exceeded its three actual provider turns.');
        });
        const refined = await parsePromptToActions({
            prompt: refinedPrompt,
            context,
            projectRevision: revision,
            thread,
            streamIdentity: { runId: refinedRun, requestId: 'metric-refinement', cancellationGeneration: 0 },
            onMeasurementAttempt: agentWorkBudget.admitMeasurement(refinedRun),
        });
        assertUndefinedValue(refined.rejectionReason, JSON.stringify(refined.applicationToolReceipts));
        assertLength(refined.actions, 1);
        assertSameValue(refined.refines, originalId);
        const admitted = metricGoalStateCodec(refined.metricGoalState);
        assertEqualValue(admitted?.authorities[0], state.authorities[0]);
        assertMatchesObject(admitted?.authorities[1], { kind: 'literal', goals: [] });
        assertEqualValue(admitted?.proofs, []);
        const next = materializePromptCommandPlan({
            userText: refinedPrompt,
            runId: refinedRun,
            assistantMessageId: 'refinement-assistant',
            interactionMode: 'apply',
            trustCeiling: undefined,
            resume: undefined,
            onResumedPlanAccepted: undefined,
            projectRevision: revision,
            context,
            result: { ...refined, planningOutcome: { kind: 'proposal' } },
            actionLabels: refined.actions.map((action) => action.type),
            protectedTargetIds: [],
        });
        if (next.status !== 'prepared' || next.compiledActionExecution.agentApproval === null) {
            throw new Error('Expected a visible unverified refined comparison.');
        }
        const execution = next.compiledActionExecution;
        assertSameValue(execution.requiresConfirmation, true);
        assertMatchesObject(
            evaluateMetricGoalAdmission({
                state: metricGoalStateCodec(execution.metricGoalState),
                commandBatch: execution.commandBatch,
            }),
            { status: 'blocked' }
        );
        const nextId = persistPromptActionConfirmation({
            runId: refinedRun,
            prompt: refinedPrompt,
            assistantMessageId: 'refinement-assistant',
            actions: refined.actions,
            actionLabels: refined.actions.map((action) => action.type),
            commandEnvelopes: execution.commandEnvelopes,
            commandBatch: execution.commandBatch,
            agentApproval: next.compiledActionExecution.agentApproval,
            metricGoalState: execution.metricGoalState,
            affectedIds: ['drums'],
            protectedUnchanged: [],
            protectionFacts: refined.protectionFacts,
            executionMode: 'atomic',
            group: next.commandGroup,
            projectRevision: revision,
            parsedCommandBatch: next.parsedCommandBatch,
            content: 'Refined comparison',
            supersedes: originalId,
        });
        if (nextId === null) {
            throw new Error('Expected the real refined proposal to be retained.');
        }
        assertSameValue(getAgentApprovalView({ confirmationId: nextId })?.canConfirm, false);
        const refreshed = await reproposePendingChatActions({ confirmationId: nextId });
        assertMatchesObject(refreshed, { status: 'reproposed' });
        if (refreshed.status !== 'reproposed') {
            throw new Error('Expected actual fresh comparison measurements for the refined batch.');
        }
        assertSameValue(getAgentApprovalView({ confirmationId: refreshed.confirmationId })?.canConfirm, true);
        assertSameValue(requests, 3);
        assertEqualValue(trackStore.value, before.tracks);
        assertEqualValue(undoHistoryStore.value, before.undo);
        return;
    }
    if (confirmation) {
        if (compiled.agentApproval === null) {
            throw new Error('Expected a real explicit approval binding.');
        }
        chatStore.set({
            messages: [{ id: 'comparison-assistant', role: 'assistant', content: 'Comparison plan', timestamp: 1 }],
            isGenerating: false,
            enableReasoning: true,
            chatMode: 'prompt',
        });
        const entered = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<void>();
        const resourceRelease = vi.fn();
        const proposed = proposePendingActionConfirmation({
            id: 'comparison-confirmation',
            runId: RUN_ID,
            prompt,
            assistantMessageId: 'comparison-assistant',
            actions: planned.actions,
            actionLabels: planned.actions.map((action) => action.type),
            commandBatch: compiled.commandBatch,
            commandEnvelopes: compiled.commandEnvelopes,
            agentApproval: compiled.agentApproval,
            metricGoalState: compiled.metricGoalState,
            projectRevision: revision,
            executionMode: 'atomic',
            groupId: materialized.commandGroup.groupId,
            groupLabel: materialized.commandGroup.groupLabel,
            resourceLease: {
                bytes: 1,
                prepareForCommit: async () => {
                    entered.resolve();
                    await resume.promise;
                },
                release: resourceRelease,
            },
        });
        assertSameValue(proposed?.id, 'comparison-confirmation');
        agentRunLifecycle.transitionPhase({ runId: RUN_ID, phase: 'waiting-for-approval' });
        const writesBefore = audio.updateDeviceParam.mock.calls.length;
        const execution = confirmPendingChatActions({ confirmationId: 'comparison-confirmation' });
        await Promise.race([
            entered.promise,
            execution.then((result) => {
                throw new Error(
                    `Execution never reached actual awaited resource preparation: ${JSON.stringify(result)}`
                );
            }),
        ]);
        assertEqualValue(trackStore.value, before.tracks);
        assertEqualValue(undoHistoryStore.value, before.undo);
        if (mode === 'confirmation-replaced-proof') {
            replaceRecordedProof();
        }
        resume.resolve();
        const outcome = await execution;
        if (mode === 'confirmation-replaced-proof') {
            assertMatchesObject(outcome, {
                status: 'invalidated',
                reason: 'The project changed after this proposal was created. Review and submit the command again.',
            });
            assertSameValue(audio.updateDeviceParam.mock.calls.length, writesBefore);
            assertEqualValue(trackStore.value, before.tracks);
            assertEqualValue(undoHistoryStore.value, before.undo);
            assertEqualValue(transportStore.value, before.transport);
            assertSameValue(captureProjectRevision(), revision);
        } else {
            assertMatchesObject(outcome, { status: 'executed' });
            assertSameValue(
                trackStore.value?.tracks
                    .find((track) => track.id === 'drums')
                    ?.devices.find((device) => device.id === 'drums-trim')?.parameterValues['gain-level'],
                20 * Math.log10(0.5)
            );
            assertMatchesObject(await undo(), { headConsumed: true });
            assertSameValue(
                trackStore.value?.tracks
                    .find((track) => track.id === 'drums')
                    ?.devices.find((device) => device.id === 'drums-trim')?.parameterValues['gain-level'],
                0
            );
        }
        return;
    }
    if (mode === 'direct-replaced-proof') {
        const entered = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<void>();
        const digest = crypto.subtle.digest.bind(crypto.subtle);
        let held = false;
        vi.spyOn(crypto.subtle, 'digest').mockImplementation(async (algorithm, data) => {
            if (!held) {
                held = true;
                entered.resolve();
                await resume.promise;
            }
            return digest(algorithm, data);
        });
        const writesBefore = audio.updateDeviceParam.mock.calls.length;
        const execution = executeVersionedCommandBatchEnvelope(compiled.commandBatch);
        await Promise.race([
            entered.promise,
            execution.then((result) => {
                throw new Error(`Direct execution never awaited its actual content hash: ${JSON.stringify(result)}`);
            }),
        ]);
        replaceRecordedProof();
        resume.resolve();
        assertMatchesObject(await execution, {
            status: 'rejected',
            reason: stringContainingValue('metric goal or proof changed'),
        });
        assertSameValue(audio.updateDeviceParam.mock.calls.length, writesBefore);
        assertEqualValue(trackStore.value, before.tracks);
        assertEqualValue(undoHistoryStore.value, before.undo);
        assertEqualValue(transportStore.value, before.transport);
        assertSameValue(captureProjectRevision(), revision);
        return;
    }
    const invalidProofs = [
        [
            'wrong-scope',
            (proof: (typeof state.proofs)[number]) => ({
                ...proof,
                preview: { ...proof.preview, scope: { kind: 'buses', ids: ['drums', 'bass'] } },
            }),
        ],
        [
            'wrong-range',
            (proof: (typeof state.proofs)[number]) => ({
                ...proof,
                preview: { ...proof.preview, range: { ...proof.preview.range, endBeat: 8 } },
            }),
        ],
        [
            'stale-revision',
            (proof: (typeof state.proofs)[number]) => ({
                ...proof,
                preview: { ...proof.preview, revision: 'another-revision' },
            }),
        ],
        ['missing-receipt', (proof: (typeof state.proofs)[number]) => ({ ...proof, receiptDigest: '' })],
        [
            'missing-artifact',
            (proof: (typeof state.proofs)[number]) => ({
                ...proof,
                preview: { ...proof.preview, provenance: { ...proof.preview.provenance, targets: [] } },
            }),
        ],
        [
            'wrong-run',
            (proof: (typeof state.proofs)[number]) => ({
                ...proof,
                preview: {
                    ...proof.preview,
                    provenance: { ...proof.preview.provenance, runId: 'another-run' },
                },
            }),
        ],
        [
            'wrong-unit',
            (proof: (typeof state.proofs)[number]) => ({
                ...proof,
                preview: {
                    ...proof.preview,
                    targets: proof.preview.targets.map((target) => ({
                        ...target,
                        preview: {
                            integratedLoudness: {
                                status: 'measured',
                                metricVersion: 1,
                                unit: 'hertz',
                                value: -12,
                                confidence: 'estimated',
                            },
                        },
                    })),
                },
            }),
        ],
        [
            'wrong-version',
            (proof: (typeof state.proofs)[number]) => ({
                ...proof,
                preview: {
                    ...proof.preview,
                    targets: proof.preview.targets.map((target) => ({
                        ...target,
                        preview: {
                            integratedLoudness: {
                                status: 'measured',
                                metricVersion: 2,
                                unit: 'LUFS',
                                value: -12,
                                confidence: 'estimated',
                            },
                        },
                    })),
                },
            }),
        ],
        [
            'map-value',
            (proof: (typeof state.proofs)[number]) => ({
                ...proof,
                preview: {
                    ...proof.preview,
                    targets: proof.preview.targets.map((target) => ({
                        ...target,
                        preview: {
                            integratedLoudness: {
                                status: 'measured',
                                metricVersion: 1,
                                unit: 'LUFS',
                                value: { mean: -12 },
                                confidence: 'estimated',
                            },
                        },
                    })),
                },
            }),
        ],
        [
            'nonfinite-value',
            (proof: (typeof state.proofs)[number]) => ({
                ...proof,
                preview: {
                    ...proof.preview,
                    targets: proof.preview.targets.map((target) => ({
                        ...target,
                        preview: {
                            integratedLoudness: {
                                status: 'measured',
                                metricVersion: 1,
                                unit: 'LUFS',
                                value: Number.POSITIVE_INFINITY,
                                confidence: 'estimated',
                            },
                        },
                    })),
                },
            }),
        ],
        [
            'unavailable-value',
            (proof: (typeof state.proofs)[number]) => ({
                ...proof,
                preview: {
                    ...proof.preview,
                    targets: proof.preview.targets.map((target) => ({
                        ...target,
                        preview: { integratedLoudness: { status: 'unavailable', reason: 'No measurement.' } },
                    })),
                },
            }),
        ],
    ] as const;
    for (const [label, projectProof] of invalidProofs) {
        const rejected = compileAgentActionExecution({
            actions: planned.actions,
            actionLabels: ['Match Drums loudness'],
            context,
            group: { groupId: `invalid-${label}`, groupLabel: prompt },
            intent: prompt,
            projectRevision: revision,
            requiresConfirmation: false,
            runId: RUN_ID,
            metricGoalState: JSON.stringify({
                ...state,
                proofs: state.proofs.map((proof) => projectProof(proof)),
            }),
        });
        assertSameValue(rejected.requiresConfirmation, true, label);
        assertSameValue((await executeVersionedCommandBatchEnvelope(rejected.commandBatch)).status, 'rejected', label);
        assertEqualValue(trackStore.value, before.tracks, label);
        assertEqualValue(undoHistoryStore.value, before.undo, label);
    }
    expect(compiled.requiresConfirmation).toBe(false);
    const committed = await executeVersionedCommandBatchEnvelope(compiled.commandBatch);
    expect(committed.status).toBe('committed');
    expect(
        trackStore.value?.tracks
            .find((track) => track.id === 'drums')
            ?.devices.find((device) => device.id === 'drums-trim')?.parameterValues['gain-level']
    ).toBe(20 * Math.log10(0.5));
    expect(await undo()).toMatchObject({ headConsumed: true });
    expect(
        trackStore.value?.tracks
            .find((track) => track.id === 'drums')
            ?.devices.find((device) => device.id === 'drums-trim')?.parameterValues['gain-level']
    ).toBe(0);
}
