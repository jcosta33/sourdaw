import { expect, vi } from 'vitest';

import { trackStore } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';
import { cacheAudioBuffer } from '#/modules/AudioEngine/useCases';
import { captureProjectIdentity, captureProjectRevision } from '#/modules/CrdtDocument/useCases';

import { chatStore } from '../../stores/chatStore';
import { materializePromptCommandPlan } from '../agentRequestOrchestration/materializePromptCommandPlan';
import { persistPromptActionConfirmation } from '../agentRequestOrchestration/persistPromptActionConfirmation';
import { agentRunLifecycle } from '../agentRunLifecycle';
import { agentWorkBudget } from '../agentWorkBudget';
import { getProjectContext } from '../getProjectContext';
import { generateToolPlanningOutcome } from '../llmOrchestration/inference';
import { parsePromptToActions } from '../parsePromptToActions';
import { readChatThreadContext } from '../readChatThreadContext';

import { sine } from './comparativeRequestsFixture';
import {
    configureMetricGoalProject,
    metricGoalProviderPlan,
    literalMetricIntakeTurn,
} from './metricGoalWorkflowFixture';
import { assertSameValue } from './planWithMeasurementsAssertions';

export type LiteralCommand = { name: string; arguments: Record<string, unknown> };

export type LiteralRequest = {
    prompt: string;
    runId: string;
    commands: readonly LiteralCommand[];
    refines?: string;
    targetIds?: readonly string[];
};

/** Plans one literal request through the scripted provider, persisting nothing. */
export async function planLiteralRequest(input: LiteralRequest) {
    const context = getProjectContext();
    const revision = captureProjectRevision();
    const thread = input.refines === undefined ? null : readChatThreadContext();
    if (input.refines !== undefined) {
        assertSameValue(thread?.pendingProposal?.confirmationId, input.refines);
    }
    expect(
        agentRunLifecycle.create({
            runId: input.runId,
            request: input.prompt,
            mode: 'apply',
            createdRevision: revision,
        })
    ).toEqual({ status: 'created' });
    agentRunLifecycle.transitionPhase({ runId: input.runId, phase: 'planning' });
    const proposalArguments: Record<string, unknown> = {
        commands: input.commands,
        plan: metricGoalProviderPlan(input.prompt.trim(), input.targetIds ?? ['drums']),
    };
    if (input.refines !== undefined) {
        proposalArguments.refines = input.refines;
    }
    let turns = 0;
    vi.mocked(generateToolPlanningOutcome).mockImplementation(async (_system, userMessage, schemas) => {
        turns += 1;
        if (turns === 1) {
            return {
                status: 'complete',
                proposal: null,
                toolCalls: literalMetricIntakeTurn(userMessage, schemas).map((call) => ({
                    ...call,
                    id: `${input.runId}-intake`,
                })),
            };
        }
        if (turns === 2) {
            return {
                status: 'complete',
                proposal: null,
                toolCalls: [
                    {
                        id: `${input.runId}-discovery`,
                        name: 'agent.catalog.discover',
                        arguments: { category: 'command', names: input.commands.map((command) => command.name) },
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
                        id: `${input.runId}-proposal`,
                        name: 'command.batch.propose',
                        arguments: proposalArguments,
                    },
                ],
            };
        }
        throw new Error('The literal request exceeded its three scripted provider turns.');
    });
    const planned = await parsePromptToActions({
        prompt: input.prompt,
        context,
        projectRevision: revision,
        thread,
        streamIdentity: { runId: input.runId, requestId: `${input.runId}-request`, cancellationGeneration: 0 },
        onMeasurementAttempt: agentWorkBudget.admitMeasurement(input.runId),
    });
    return { planned, context, revision };
}

export function persistedMetricGoalState(
    stored: string | null | undefined,
    compiled: string | undefined
): string | undefined {
    if (stored === undefined) {
        return compiled;
    }
    if (stored === null) {
        return undefined;
    }
    return stored;
}

/**
 * Plans one literal request and persists its actual approval card. `storedMetricGoalState` replaces
 * the record the card persists (`null` persists none), standing in for one an earlier build wrote.
 */
export async function proposeLiteralCard(
    input: LiteralRequest & { storedMetricGoalState?: string | null }
): Promise<{ confirmationId: string; metricGoalState: string | undefined }> {
    const { planned, context, revision } = await planLiteralRequest(input);
    expect(planned.rejectionReason, JSON.stringify(planned.applicationToolReceipts)).toBeUndefined();
    expect(planned.refines).toBe(input.refines);
    const assistantMessageId = `${input.runId}-assistant`;
    const materialized = materializePromptCommandPlan({
        userText: input.prompt,
        runId: input.runId,
        assistantMessageId,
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
    if (materialized.status !== 'prepared' || materialized.compiledActionExecution.agentApproval === null) {
        throw new Error('Expected a persisted approval card for the literal request.');
    }
    const compiled = materialized.compiledActionExecution;
    chatStore.set({
        messages: [
            {
                id: `${input.runId}-user`,
                role: 'user',
                content: input.prompt,
                timestamp: 1,
                projectId: captureProjectIdentity(),
            },
            {
                id: assistantMessageId,
                role: 'assistant',
                content: 'Literal plan',
                timestamp: 2,
                agentRunId: input.runId,
                projectId: captureProjectIdentity(),
            },
        ],
        isGenerating: false,
        enableReasoning: true,
        chatMode: 'prompt',
    });
    const confirmationId = persistPromptActionConfirmation({
        runId: input.runId,
        prompt: input.prompt,
        assistantMessageId,
        actions: planned.actions,
        actionLabels: planned.actions.map((action) => action.type),
        commandEnvelopes: compiled.commandEnvelopes,
        commandBatch: compiled.commandBatch,
        agentApproval: compiled.agentApproval,
        metricGoalState: persistedMetricGoalState(input.storedMetricGoalState, compiled.metricGoalState),
        affectedIds: ['drums'],
        protectedUnchanged: [],
        protectionFacts: planned.protectionFacts,
        executionMode: 'atomic',
        group: materialized.commandGroup,
        projectRevision: revision,
        parsedCommandBatch: materialized.parsedCommandBatch,
        content: input.prompt,
        supersedes: input.refines ?? null,
    });
    if (confirmationId === null) {
        throw new Error('The actual pending confirmation was not persisted.');
    }
    agentRunLifecycle.transitionPhase({ runId: input.runId, phase: 'waiting-for-approval' });
    return { confirmationId, metricGoalState: compiled.metricGoalState };
}

export function drumsGain(): number | undefined {
    return trackStore.value?.tracks.find((track) => track.id === 'drums')?.gain;
}

export function introGain(): number | undefined {
    return trackStore.value?.tracks.flatMap((track) => track.clips).find((clip) => clip.id === 'intro')?.gain;
}

/** Drums carrying one audio clip whose cached buffer a LUFS normalization can actually measure. */
export function configureIntroClipProject(label: string): void {
    configureMetricGoalProject({
        label,
        tracks: [
            {
                ...createTrack({ id: 'drums', name: 'Drums', kind: 'audio' }),
                clips: [
                    {
                        id: 'intro',
                        trackId: 'drums',
                        name: 'Intro',
                        type: 'audio',
                        audioBufferId: 'intro-buffer',
                        startBeat: 0,
                        endBeat: 4,
                        fadeInBeats: 0,
                        fadeOutBeats: 0,
                        gain: 1,
                        color: '#ffffff',
                        locked: false,
                        muted: false,
                    },
                ],
            },
        ],
        sections: [],
    });
    cacheAudioBuffer({ buffer: sine(0.5, 2), bufferId: 'intro-buffer' });
}

export const NORMALIZE_INTRO_14 = 'Normalize Intro clip to -14 LUFS';

export function normalizeIntro(targetDb: number): LiteralCommand {
    return { name: 'normalizeClip', arguments: { clipId: 'intro', mode: 'lufs', targetDb } };
}

export function raiseDrums(deltaDb: number): LiteralCommand {
    return { name: 'setTrackGain', arguments: { trackId: 'drums', deltaDb } };
}

export const TRUE_PEAK_REQUEST = 'Raise Drums by 1 dB while keeping true peak below -1 dBTP';
