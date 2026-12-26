import { expect } from 'vitest';

import { flushAutomergeStorageWrites } from '#/infra/store/storage/createAutomergeStorage';
import { trackStore } from '#/modules/Arrangement/stores';
import { undoHistoryStore } from '#/modules/Command/stores';
import {
    executeAppAction,
    executeVersionedCommandBatchEnvelope,
    parseVersionedCommandBatchEnvelope,
} from '#/modules/Command/useCases';
import { captureProjectRevision } from '#/modules/CrdtDocument/useCases';
import { transportStore } from '#/modules/Transport/stores';

import { readAgentRunState, sanitizeAgentRunState } from '../../stores/agentRunStore';
import { aiBackendPreferenceStore } from '../../stores/aiBackendPreferenceStore';
import { chatStore } from '../../stores/chatStore';
import { getPendingActionConfirmation } from '../../stores/pendingActionConfirmationStore';
import { materializePromptCommandPlan } from '../agentRequestOrchestration/materializePromptCommandPlan';
import { persistPromptActionConfirmation } from '../agentRequestOrchestration/persistPromptActionConfirmation';
import { agentRunLifecycle } from '../agentRunLifecycle';
import { agentRunCancellation } from '../cancelAgentRun';
import { collectMetricGoalProof } from '../collectMetricGoalProof';
import { compileAgentActionExecution } from '../compileAgentActionExecution';
import { confirmPendingChatActions } from '../confirmPendingChatActions';
import { evaluateMetricGoalAdmission } from '../evaluateMetricGoalAdmission';
import { getAgentApprovalView } from '../getAgentApprovalView';
import { metricGoalStateCodec } from '../metricGoalStateCodec';
import { prepareMetricGoalPreview } from '../prepareMetricGoalPreview';
import { reproposePendingChatActions } from '../reproposePendingChatActions';

import {
    assertSameValue,
    assertEqualValue,
    assertMatchesObject,
    assertLength,
    assertLessThanValue,
    assertNullValue,
    assertUndefinedValue,
    assertNotSameValue,
    objectContainingValue,
    stringMatchingValue,
} from './planWithMeasurementsAssertions';
import {
    EXPECTED_OBSERVED,
    EXPECTED_VERIFICATION,
    RISK_POLICY_MISMATCH,
    RUN_ID,
    SECTION_ID,
    type MeasuredPlanAudioMock,
    movedFiguresOnCard,
    planAudible,
} from './planWithMeasurementsFixture';
import { type WarmPlanCase } from './planWithMeasurementsWarmPlanFixture';
import { writeProjectSave } from './projectSaveFixture';

export async function settleWarmVocalPlan(plan: WarmPlanCase, audio: MeasuredPlanAudioMock): Promise<void> {
    const {
        mode,
        prompt,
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
    } = plan;
    expect(planned.rejectionReason, JSON.stringify(planned.applicationToolReceipts)).toBeUndefined();
    expect(turns).toHaveLength(5);
    expect(planned.actions).toHaveLength(expectedCommands);
    expect(planned.actions[0]).toMatchObject({
        type: 'addDevice',
        payload: { trackId: 'vocal', deviceType: 'builtin-eq' },
    });
    expect(renderStarts).toBe(multipleRecipes ? 2 : 3);
    expect({
        revision: captureProjectRevision(),
        tracks: trackStore.value,
        undo: undoHistoryStore.value,
        transport: transportStore.value,
    }).toEqual(before);
    const materialized = materializePromptCommandPlan({
        userText: prompt,
        runId: RUN_ID,
        assistantMessageId: 'warm-assistant',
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
        throw new Error('The real measured plan must remain available for approval.');
    }
    const compiled = materialized.compiledActionExecution;
    expect(agentRunLifecycle.get(RUN_ID)?.plan?.metricGoalState).toBe(compiled.metricGoalState);
    const state = metricGoalStateCodec(compiled.metricGoalState);
    // Before any card is persisted the plan already states what the frozen goals predict, unverified.
    const stated = planAudible();
    if (stated?.status !== 'predicted') {
        throw new Error(`Expected the perceptual plan to state its predictions, got: ${JSON.stringify(stated)}`);
    }
    expect(stated.predictions.map((prediction) => prediction.goalId)).toEqual(
        state?.authorities.flatMap((authority) => authority.goals.map((goal) => goal.goalId))
    );
    expect(stated.verification).toBeNull();
    expect(stated.predictions.every((prediction) => prediction.outcome === null)).toBe(true);
    if (multipleRecipes) {
        assertLength(
            state?.binding?.prefixes,
            mode === 'two-recipes' || mode === 'two-recipes-subset' ? 2 : 0,
            JSON.stringify({ steps: state?.steps, binding: state?.binding })
        );
    }
    expect(state?.authorities[0]?.goals.slice(0, 2)).toMatchObject([
        {
            metricId: 'frequencyBandEnergy',
            band: 'bass',
            relation: 'increase',
            targetIds: ['vocal'],
            range: { sectionId: SECTION_ID },
            source: { kind: 'recipe', recipeId: 'vocal-warm', recipeDigest: expect.any(String) },
        },
        { metricId: 'spectralCentroid', relation: 'decrease', targetIds: ['vocal'] },
    ]);
    expect(state?.authorities[0]?.goals).toHaveLength(multipleRecipes ? 4 : 2);
    if (multipleRecipes) {
        assertMatchesObject(state?.authorities[0]?.goals.slice(2), [
            { metricId: 'spectralCentroid', relation: 'decrease', source: { recipeId: 'vocal-dark' } },
            {
                metricId: 'frequencyBandEnergy',
                band: 'presence',
                relation: 'decrease',
                source: { recipeId: 'vocal-dark' },
            },
        ]);
    }
    const evaluation = evaluateMetricGoalAdmission({
        state,
        commandBatch: compiled.commandBatch,
        currentRevision: revision,
    });
    if (matchedSingle) {
        assertMatchesObject(evaluation, {
            status: 'verified',
            criteria: [
                { status: 'verified', unit: 'ratio' },
                { status: 'verified', unit: 'hertz' },
            ],
        });
        assertLength(state?.proofs, 1);
    } else {
        assertSameValue(evaluation.status, 'blocked');
        assertLength(state?.proofs, mode === 'render-failed' ? 0 : 1);
    }
    expect(compiled.requiresConfirmation).toBe(true);
    if (compiled.agentApproval === null) {
        throw new Error('Expected real recipe approval.');
    }
    const parsed = parseVersionedCommandBatchEnvelope(
        compiled.commandBatch.serialized,
        compiled.commandBatch.authority
    );
    if (parsed.status !== 'valid') {
        throw new Error('Expected actual bound command batch.');
    }
    const confirmationId = persistPromptActionConfirmation({
        runId: RUN_ID,
        prompt,
        assistantMessageId: 'warm-assistant',
        actions: planned.actions,
        actionLabels: planned.actions.map((action) => action.type),
        commandEnvelopes: compiled.commandEnvelopes,
        commandBatch: compiled.commandBatch,
        agentApproval: compiled.agentApproval,
        metricGoalState: compiled.metricGoalState,
        affectedIds: ['vocal'],
        protectedUnchanged: [],
        measuredPreview: planned.measuredPreview,
        adoptedRecipes: planned.adoptedRecipes,
        executionMode: 'atomic',
        group: materialized.commandGroup,
        projectRevision: revision,
        parsedCommandBatch: parsed,
        content: 'Warm vocal proposal',
    });
    if (confirmationId === null) {
        throw new Error('Expected visible retained proposal.');
    }
    const view = getAgentApprovalView({ confirmationId });
    expect(view).not.toBeNull();
    expect(view?.actionLabels).toHaveLength(expectedCommands);
    expect(view?.canConfirm).toBe(matchedSingle);
    const claim = planAudible();
    if (claim?.status !== 'predicted') {
        throw new Error(`Expected the perceptual plan to keep its predictions, got: ${JSON.stringify(claim)}`);
    }
    const observed = claim.observed.status === 'listed' ? claim.observed.metrics : [];
    expect(observed.length > 0 ? 'measured' : 'not-claimed').toBe(EXPECTED_OBSERVED[mode]);
    expect(observed).toEqual(movedFiguresOnCard(confirmationId));
    // The claim's verdict is the card's own: a prediction the card refuses is shown as unmet, never as held.
    expect(claim.verification?.status ?? null).toBe(
        EXPECTED_VERIFICATION[mode] === null ? null : view?.metricGoals.status
    );
    expect(claim.verification?.failure ?? null).toBe(
        EXPECTED_VERIFICATION[mode] === null ? null : view?.metricGoals.failure
    );
    if (mode === 'render-failed') {
        // Confirm is refused for the missing measurement, not for a policy mismatch.
        const refused = await confirmPendingChatActions({ confirmationId });
        assertMatchesObject(refused, {
            status: 'failed',
            reason: stringMatchingValue(/measurement/iu),
        });
        assertNotSameValue(refused.status === 'failed' ? refused.reason : '', RISK_POLICY_MISMATCH);
        assertEqualValue(trackStore.value, before.tracks);
        assertEqualValue(undoHistoryStore.value, before.undo);
    }
    expect(view?.metricGoals.criteria[0]?.criterionText).toContain('frequency-band energy');
    expect(view?.metricGoals.criteria[0]?.criterionText).toContain('Lead Vocal');
    expect(view?.metricGoals.criteria[0]?.criterionText).not.toContain('recipeDigest');
    expect(agentRunLifecycle.get(RUN_ID)?.budgetAttempts.some((attempt) => attempt.category === 'localAnalysis')).toBe(
        true
    );
    if (lateRepreview) {
        const entered = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<void>();
        const renderer = audio.renderTrackSubgraphOffline.getMockImplementation();
        if (renderer === undefined) {
            throw new Error('Missing the actual configured audio port.');
        }
        audio.renderTrackSubgraphOffline.mockImplementationOnce(async (input) => {
            entered.resolve();
            await resume.promise;
            return renderer(input);
        });
        const refreshing = reproposePendingChatActions({ confirmationId });
        await entered.promise;
        if (mode === 'stopped-repreview') {
            await agentRunCancellation.cancel({ runId: RUN_ID, reason: 'Musician pressed Stop.' });
        } else if (mode === 'project-edited-repreview' || mode === 'project-edited-saved-repreview') {
            await executeAppAction({ type: 'renameTrack', payload: { trackId: 'vocal', name: 'Edited Vocal' } });
            flushAutomergeStorageWrites();
        }
        if (savedRepreview) {
            await writeProjectSave();
        } else if (mode === 'configuration-replaced-repreview') {
            aiBackendPreferenceStore.set('cloud');
        }
        const settledBeforeResume = {
            tracks: structuredClone(trackStore.value),
            undo: structuredClone(undoHistoryStore.value),
            messages: structuredClone(chatStore.value?.messages),
        };
        resume.resolve();
        if (mode === 'project-saved-repreview') {
            // A save changes nothing the preview measured, so its refreshed proof is kept.
            const replaced = await refreshing;
            assertMatchesObject(replaced, { status: 'reproposed' }, JSON.stringify(replaced));
            if (replaced.status !== 'reproposed') {
                throw new Error('Expected the re-preview to survive the save.');
            }
            assertSameValue(getAgentApprovalView({ confirmationId: replaced.confirmationId })?.canConfirm, true);
            const replacedClaim = planAudible();
            if (replacedClaim?.status !== 'predicted' || replacedClaim.observed.status !== 'listed') {
                throw new Error('Expected the refreshed measurement to be listed beside the predictions.');
            }
            assertMatchesObject(replacedClaim.verification, { status: 'verified', failure: null });
            assertEqualValue(replacedClaim.observed.metrics, movedFiguresOnCard(replaced.confirmationId));
            assertEqualValue(trackStore.value, settledBeforeResume.tracks);
            assertEqualValue(undoHistoryStore.value, settledBeforeResume.undo);
            return;
        }
        const refused = await refreshing;
        assertNullValue(getPendingActionConfirmation(confirmationId)?.supersededBy);
        assertEqualValue(trackStore.value, settledBeforeResume.tracks);
        assertEqualValue(undoHistoryStore.value, settledBeforeResume.undo);
        // The refusal leaves the chat as it was beside one line stating why.
        if (refused.status !== 'rejected' || settledBeforeResume.messages === undefined) {
            throw new Error('Expected a refused re-preview and the chat as it settled.');
        }
        assertEqualValue(chatStore.value?.messages, [
            ...settledBeforeResume.messages,
            objectContainingValue({ role: 'assistant', content: `Re-preview refused: ${refused.reason}` }),
        ]);
        assertLength(turns, 5);
        return;
    }
    if (mode === 'two-recipes-subset') {
        const selected = view?.intentGroups[0];
        if (selected === undefined || state === null) {
            throw new Error('Missing actual dependency-closed recipe group.');
        }
        const replacement = await reproposePendingChatActions({
            confirmationId,
            selectedIntentGroupIds: [selected.id],
        });
        assertMatchesObject(replacement, { status: 'reproposed' });
        if (replacement.status !== 'reproposed') {
            throw new Error('Expected the real partial acceptance compiler to produce a visible subset.');
        }
        const subset = getPendingActionConfirmation(replacement.confirmationId);
        const subsetState = metricGoalStateCodec(subset?.approvalSnapshot.metricGoalState);
        assertEqualValue(subsetState?.authorities, state.authorities);
        assertEqualValue(subsetState?.steps, state.steps);
        assertLessThanValue(subset?.actions.length, expectedCommands);
        assertSameValue(getAgentApprovalView({ confirmationId: replacement.confirmationId })?.canConfirm, false);
        assertEqualValue(subsetState?.binding?.prefixes, []);
        assertEqualValue(trackStore.value, before.tracks);
        assertEqualValue(undoHistoryStore.value, before.undo);
        return;
    }
    if (multipleRecipes) {
        assertEqualValue(
            state?.steps.map((step) => step.stepId),
            ['recipe:vocal-warm:vocal', 'recipe:vocal-dark:vocal']
        );
        assertSameValue(
            state?.steps.every((step) => step.recipePrefixHash !== null),
            true
        );
        assertLength(state?.binding?.prefixes, mode === 'two-recipes' ? 2 : 0);
        assertUndefinedValue(planned.measuredPreview?.recipeSource);
        // A complete final preview cannot substitute for the first independent recipe prefix.
        assertMatchesObject(evaluation, {
            status: 'blocked',
            failure: mode === 'two-recipes' ? 'incomparable' : 'missing',
        });
        if (state === null) {
            throw new Error('Missing actual bound goal state.');
        }
        const replacement = await reproposePendingChatActions({ confirmationId });
        assertMatchesObject(replacement, { status: 'reproposed' });
        if (replacement.status !== 'reproposed') {
            throw new Error('Expected real explicit Re-preview to replace the visible proposal.');
        }
        const refreshed = getPendingActionConfirmation(replacement.confirmationId);
        const refreshedState = metricGoalStateCodec(refreshed?.approvalSnapshot.metricGoalState);
        assertEqualValue(refreshedState?.steps, state.steps);
        assertSameValue(
            new Set(refreshedState?.proofs.map((proof) => proof.preview.batchContentHash)).size,
            mode === 'two-recipes' ? 2 : 1,
            JSON.stringify(agentRunLifecycle.get(RUN_ID)?.plan?.applicationToolReceipts)
        );
        assertSameValue(
            getAgentApprovalView({ confirmationId: replacement.confirmationId })?.canConfirm,
            mode === 'two-recipes'
        );
        const hydrated = sanitizeAgentRunState(readAgentRunState()).runs.find((run) => run.runId === RUN_ID);
        assertSameValue(hydrated?.plan?.metricGoalState, refreshed?.approvalSnapshot.metricGoalState);
        const verificationReceipts = hydrated?.plan?.applicationToolReceipts?.filter(
            (receipt) => receipt.origin === 'application-verification'
        );
        assertLength(verificationReceipts, mode === 'two-recipes' ? 2 : 1);
        assertSameValue(
            verificationReceipts?.every((receipt) => receipt.turn === 0 && receipt.toolName === 'analysis.measure'),
            true
        );
        assertEqualValue(
            collectMetricGoalProof({
                authorities: state.authorities,
                compilations: [],
                receipts: verificationReceipts ?? [],
            }),
            []
        );
        if (mode === 'two-recipes') {
            if (refreshedState === null || refreshed?.approvalSnapshot.commandBatch === undefined) {
                throw new Error('Expected actual hydrated prefix proof and batch.');
            }
            for (const prefix of refreshedState.binding?.prefixes ?? []) {
                const incomplete = {
                    ...refreshedState,
                    proofs: refreshedState.proofs.filter((proof) => proof.preview.batchContentHash !== prefix.after),
                };
                assertMatchesObject(
                    evaluateMetricGoalAdmission({
                        state: incomplete,
                        commandBatch: refreshed.approvalSnapshot.commandBatch,
                        currentRevision: revision,
                    }),
                    { status: 'blocked', failure: 'incomparable' }
                );
            }
            assertNullValue(
                metricGoalStateCodec(
                    JSON.stringify({
                        ...refreshedState,
                        steps: refreshedState.steps.map(({ recipePrefixHash: _missing, ...step }) => step),
                    })
                )
            );
            assertNullValue(
                metricGoalStateCodec(
                    JSON.stringify({
                        ...refreshedState,
                        steps: refreshedState.steps.map((step) => ({ ...step, recipePrefixHash: null })),
                    })
                )
            );
            const staleSource = {
                ...refreshedState,
                authorities: refreshedState.authorities.map((authority) => ({
                    ...authority,
                    goals: authority.goals.map((goal) => {
                        if (goal.source.kind !== 'recipe') {
                            return goal;
                        }
                        return {
                            ...goal,
                            source: { ...goal.source, catalogVersion: goal.source.catalogVersion + 1 },
                        };
                    }),
                })),
            };
            assertMatchesObject(
                evaluateMetricGoalAdmission({
                    state: staleSource,
                    commandBatch: refreshed.approvalSnapshot.commandBatch,
                    currentRevision: revision,
                }),
                { status: 'blocked', failure: 'stale' }
            );
            const driftedActions = planned.actions.map((action) => {
                if (action.type === 'setDeviceParameter' && action.payload.paramId === 'eq-low-gain') {
                    return { ...action, payload: { ...action.payload, value: 2.5 } };
                }
                return action;
            });
            const drifted = compileAgentActionExecution({
                actions: driftedActions,
                actionLabels: driftedActions.map((action) => action.type),
                actionCommandGraph: planned.actionCommandGraph,
                context,
                intent: prompt,
                projectRevision: revision,
                runId: RUN_ID,
                requiresConfirmation: true,
                group: { groupId: 'app-parameter-drift', groupLabel: prompt },
                metricGoalState: compiled.metricGoalState,
            });
            const driftedState = metricGoalStateCodec(drifted.metricGoalState);
            if (driftedState === null) {
                throw new Error('The different batch must keep its frozen intent.');
            }
            const driftedProof = await prepareMetricGoalPreview({
                state: driftedState,
                commandBatch: drifted.commandBatch,
                context,
                prompt,
                runId: RUN_ID,
            });
            assertSameValue(
                driftedProof.receipts.every((receipt) => receipt.status === 'success'),
                true,
                JSON.stringify(driftedProof.receipts)
            );
            assertLength(driftedProof.state.proofs, 1);
            const actual = driftedProof.state.proofs[0]?.preview.targets[0];
            assertSameValue(actual?.baseline.spectralCentroid?.status, 'measured');
            assertSameValue(actual?.preview.spectralCentroid?.status, 'measured');
            if (
                actual?.baseline.spectralCentroid?.status !== 'measured' ||
                actual.preview.spectralCentroid?.status !== 'measured' ||
                typeof actual.preview.spectralCentroid.value !== 'number' ||
                typeof actual.baseline.spectralCentroid.value !== 'number'
            ) {
                throw new Error('Expected actual finite compatible centroid measurements.');
            }
            assertLessThanValue(actual.preview.spectralCentroid.value, actual.baseline.spectralCentroid.value);
            assertMatchesObject(
                evaluateMetricGoalAdmission({
                    state: driftedProof.state,
                    commandBatch: drifted.commandBatch,
                    currentRevision: revision,
                }),
                { status: 'blocked', failure: 'missing' }
            );
            assertEqualValue(driftedProof.state.binding?.prefixes, []);
            assertEqualValue(trackStore.value, before.tracks);
            assertEqualValue(undoHistoryStore.value, before.undo);
        }
    }
    // Even verified criteria do not self-approve an otherwise confirmation-required recipe.
    expect((await executeVersionedCommandBatchEnvelope(compiled.commandBatch)).status).toBe('rejected');
    expect(trackStore.value).toEqual(before.tracks);
    expect(undoHistoryStore.value).toEqual(before.undo);
}
