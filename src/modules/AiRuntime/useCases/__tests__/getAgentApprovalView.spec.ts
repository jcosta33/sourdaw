import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { trackStore } from '#/modules/Arrangement/stores';
import {
    buildSemanticProjectDiff,
    compileVersionedCommandBatchEnvelope,
    createVersionedCommandEnvelope,
    parseVersionedCommandBatchEnvelope,
    serializeVersionedCommandEnvelope,
} from '#/modules/Command/useCases';
import { type AppAction } from '#/utils/handlerContract';

import { MODEL_PROVIDER_PROTOCOL_SCHEMA_VERSION } from '../../models/ModelProviderProtocol';
import {
    type PendingActionSemanticDiff,
    clearPendingActionConfirmations,
    proposePendingActionConfirmation,
    supersedePendingActionConfirmation,
    updatePendingActionConfirmationStatus,
} from '../../stores/pendingActionConfirmationStore';
import { agentRunLifecycle } from '../agentRunLifecycle';
import { getAgentApprovalView } from '../getAgentApprovalView';
import { recordAgentProviderUsage } from '../recordAgentProviderUsage';

import { createTrack } from './trackFixture';

registerDeviceEnginePorts();

const REVISION = 'revision-approval-view';
const GAIN_COMMAND_ID = '33333333-3333-4333-8333-333333333331';
const REMOVE_COMMAND_ID = '33333333-3333-4333-8333-333333333332';

const mocks = vi.hoisted(() => ({
    captureRevision: vi.fn(),
    validateApproval: vi.fn(),
}));

vi.mock('#/modules/CrdtDocument/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/CrdtDocument/useCases')>()),
    captureProjectRevision: mocks.captureRevision,
}));

vi.mock('../validateAgentRiskApproval', () => ({
    validateAgentRiskApproval: mocks.validateApproval,
}));

const GAIN_ACTION = {
    type: 'setTrackGain',
    payload: { trackId: 'track-kick', gain: 0.8, expectedGain: 1 },
} satisfies AppAction;
const REMOVE_ACTION = { type: 'removeTrack', payload: { trackId: 'track-snare' } } satisfies AppAction;

const AGENT_APPROVAL = {
    schemaVersion: 1 as const,
    explicitApprovalRequired: true,
    actionHashes: ['action-hash-gain', 'action-hash-remove'],
    sourceRevision: REVISION,
    targetFingerprints: { 'track-kick': 'fingerprint-kick' },
    advertisedTargetFingerprints: {},
    consequences: {
        audioUpload: false,
        fileAccess: false,
        maxImportedAssets: 0,
        maxRenderJobs: 0,
        remoteGeneration: false,
    },
    localActorId: 'actor-approval-view',
    policy: {
        decision: 'confirm' as const,
        reasons: ['Deletes an existing track.'],
        requiredTrustMode: 'destructive-commit' as const,
        risk: 'destructive-reversible' as const,
    },
};

const ROUTE_COST = {
    category: 'remoteTokens',
    reserved: 100,
    actual: 72,
    provenance: 'provider-reported' as const,
    final: true,
};
const ROUTE_DISCLOSURE = {
    categories: ['prompt-text'],
    retention: {
        applicationState: 'unknown' as const,
        abuseMonitoring: 'unknown' as const,
        promptCache: 'unknown' as const,
        safetyLegalException: 'unknown' as const,
        unknown: 'unknown' as const,
    },
};

function providerResult(inputTokens: number | null) {
    return {
        schemaVersion: MODEL_PROVIDER_PROTOCOL_SCHEMA_VERSION,
        provider: 'anthropic' as const,
        model: 'hosted-model',
        correlationId: 'provider-attempt-approval-view',
        status: 'complete' as const,
        output: { text: '', reasoning: '', toolCalls: [], structuredOutput: null },
        usage: {
            inputTokens,
            outputTokens: 9,
            cachedInputTokens: 5,
            reasoningTokens: null,
            provenance: 'provider-reported' as const,
        },
        finishReason: 'stop' as const,
        partialOutputDisposition: 'none' as const,
        failure: null,
        ignoredProviderEvents: [],
        remoteDisclosure: {
            requestId: 'provider-attempt-approval-view',
            categories: ['prompt-text' as const],
            retention: ROUTE_DISCLOSURE.retention,
        },
    };
}

function seedProviderRoute(inputTokens: number | null = 63): void {
    agentRunLifecycle.create({
        runId: 'run-approval-view',
        request: 'Rebalance the drums',
        mode: 'plan',
        createdRevision: REVISION,
        requestedRoute: 'cloud',
    });
    agentRunLifecycle.reserveBudget({
        runId: 'run-approval-view',
        attemptId: 'provider-attempt-approval-view',
        category: 'remoteTokens',
        estimate: 100,
        provenance: 'versioned-estimate',
    });
    recordAgentProviderUsage('run-approval-view', providerResult(inputTokens), 'provider-attempt-approval-view');
}

function collectStrings(value: unknown, into: string[]): string[] {
    if (typeof value === 'string') {
        into.push(value);
        return into;
    }

    if (Array.isArray(value)) {
        for (const item of value) {
            collectStrings(item, into);
        }
        return into;
    }

    if (value !== null && typeof value === 'object') {
        for (const item of Object.values(value)) {
            collectStrings(item, into);
        }
    }

    return into;
}

function buildCommandBatch() {
    const commands = [
        {
            action: GAIN_ACTION,
            commandId: GAIN_COMMAND_ID,
            effect: 'Set Kick gain to 0.8.',
            parameterUnits: [
                { argument: 'gain', unit: 'linear-gain' as const },
                { argument: 'expectedGain', unit: 'linear-gain' as const },
            ],
            reference: 'track-kick',
        },
        {
            action: REMOVE_ACTION,
            commandId: REMOVE_COMMAND_ID,
            effect: 'Remove the Snare track.',
            parameterUnits: [],
            reference: 'track-snare',
        },
    ].map((shape) =>
        serializeVersionedCommandEnvelope({
            ...createVersionedCommandEnvelope({
                action: shape.action,
                availableDeviceVersions: {},
                expectedEffect: shape.effect,
                normalizedProjectRevision: REVISION,
                objectReferences: [{ argument: 'trackId', id: shape.reference, scope: 'stable' }],
                parameterUnits: shape.parameterUnits,
                reason: shape.effect,
                time: [],
            }),
            commandId: shape.commandId,
        })
    );
    return compileVersionedCommandBatchEnvelope({
        runId: 'run-approval-view',
        batchId: 'batch-approval-view',
        projectId: 'project-approval-view',
        baseRevision: REVISION,
        intent: 'Rebalance the drums',
        commands,
        // Removing a track deletes whatever it holds, so the compiler refuses the batch without bounds.
        dynamicEffects: { affectedTrackIds: ['track-snare'], deletedObjects: 1 },
        protectedTargetIds: ['track-vocals'],
    });
}

const commandBatch = buildCommandBatch();

function buildDiff(): PendingActionSemanticDiff {
    const parsed = parseVersionedCommandBatchEnvelope(commandBatch.serialized, commandBatch.authority);
    if (parsed.status === 'invalid') {
        throw new Error(parsed.reason);
    }
    const diff = buildSemanticProjectDiff({
        envelope: parsed.envelope,
        recoveryByCommandId: { [GAIN_COMMAND_ID]: 'inverse', [REMOVE_COMMAND_ID]: 'compensable' },
    });
    return {
        ...diff,
        intentGroups: diff.intentGroups.map((group) => ({
            ...group,
            dependsOnGroupIds: group.id === REMOVE_COMMAND_ID ? [GAIN_COMMAND_ID] : [],
        })),
    };
}

type ProposeOverrides = {
    actions?: AppAction[];
    actionLabels?: string[];
    adoptedRecipes?: Parameters<typeof proposePendingActionConfirmation>[0]['adoptedRecipes'];
    measuredPreview?: Parameters<typeof proposePendingActionConfirmation>[0]['measuredPreview'];
    metricGoalState?: string;
    semanticDiff?: PendingActionSemanticDiff;
    supersedes?: string | null;
};

function propose(id: string, overrides: ProposeOverrides = {}) {
    const confirmation = proposePendingActionConfirmation({
        id,
        runId: 'run-approval-view',
        prompt: 'Rebalance the drums',
        assistantMessageId: 'assistant-approval-view',
        actions: overrides.actions ?? [GAIN_ACTION, REMOVE_ACTION],
        actionLabels: overrides.actionLabels ?? ['Set Kick gain', 'Remove Snare'],
        commandBatch,
        agentApproval: AGENT_APPROVAL,
        semanticDiff: 'semanticDiff' in overrides ? overrides.semanticDiff : buildDiff(),
        affectedIds: ['track-kick', 'track-snare'],
        risk: { level: 'destructive-reversible', reason: 'Deletes an existing track.' },
        projectRevision: REVISION,
        adoptedRecipes: overrides.adoptedRecipes,
        measuredPreview: overrides.measuredPreview,
        metricGoalState: overrides.metricGoalState,
        supersedes: overrides.supersedes ?? null,
    });
    if (!confirmation) {
        throw new Error('The store refused the proposal.');
    }
    return confirmation;
}

describe('getAgentApprovalView', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        clearPendingActionConfirmations();
        agentRunLifecycle.clear();
        seedProviderRoute();
        mocks.captureRevision.mockReturnValue(REVISION);
        mocks.validateApproval.mockReturnValue({ status: 'valid' });
    });

    afterEach(() => {
        clearPendingActionConfirmations();
        agentRunLifecycle.clear();
    });

    // Red when an unknown confirmation id yields a view instead of nothing.
    it('returns nothing for a confirmation the store does not hold', () => {
        expect(getAgentApprovalView({ confirmationId: 'absent-confirmation' })).toBeNull();
    });

    describe('measured preview figures', () => {
        function measuredAt(revision: string): NonNullable<ProposeOverrides['measuredPreview']> {
            return {
                scope: { kind: 'master' },
                range: { startBeat: 0, endBeat: 8, sectionId: null },
                targets: [
                    {
                        targetId: 'master',
                        targetKind: 'master',
                        baseline: {
                            rms: {
                                status: 'measured',
                                metricVersion: 1,
                                unit: 'dBFS',
                                value: -18,
                                confidence: 'exact',
                            },
                        },
                        preview: {
                            rms: {
                                status: 'measured',
                                metricVersion: 1,
                                unit: 'dBFS',
                                value: -20,
                                confidence: 'exact',
                            },
                        },
                        deltas: { rms: { status: 'compared', delta: -2, unit: 'dB' } },
                    },
                ],
                batchContentHash: 'batch-hash',
                revision,
            };
        }

        it('shows the figures of a preview measured at the revision the batch is anchored to', () => {
            propose('confirmation-measured', { measuredPreview: measuredAt(REVISION) });

            const view = getAgentApprovalView({ confirmationId: 'confirmation-measured' });

            expect(view?.measuredPreview?.targets.map(({ targetId }) => targetId)).toEqual(['master']);
        });

        // Red when the view shows figures rendered from a mix other than the one the batch is anchored to.
        it('withholds the figures of a preview measured at another revision', () => {
            propose('confirmation-measured-elsewhere', { measuredPreview: measuredAt('revision-before') });

            expect(
                getAgentApprovalView({ confirmationId: 'confirmation-measured-elsewhere' })?.measuredPreview
            ).toBeNull();
        });
    });

    it('reports a matching proposal without metric goals as current and confirmable', () => {
        propose('confirmation-current');

        const view = getAgentApprovalView({ confirmationId: 'confirmation-current' });

        expect(view?.freshness).toEqual({ status: 'current', currentRevision: REVISION });
        expect(view?.canConfirm).toBe(true);
        expect(view?.metricGoals).toMatchObject({
            status: 'not-required',
            failure: null,
            reason: null,
        });
        expect(mocks.validateApproval).toHaveBeenCalledWith(
            expect.objectContaining({ currentRevision: REVISION, approval: expect.objectContaining(AGENT_APPROVAL) })
        );
    });

    // Red when a stale validation is reported as mismatched, or stops offering a re-preview.
    it('reports a drifted legacy proposal as stale while requiring resubmission', () => {
        mocks.captureRevision.mockReturnValue('revision-moved');
        mocks.validateApproval.mockReturnValue({
            status: 'invalid',
            reason: 'The approved source revision is stale.',
            stale: true,
        });
        propose('confirmation-stale');

        const view = getAgentApprovalView({ confirmationId: 'confirmation-stale' });

        expect(view?.freshness).toEqual({
            status: 'stale',
            reason: 'The approved source revision is stale.',
            currentRevision: 'revision-moved',
        });
        expect(view?.rePreview).toEqual({
            available: true,
            reason: null,
        });
    });

    // Red when a non-stale invalidity is folded into `stale` and loses the binding-mismatch reason.
    it('separates a binding mismatch from staleness', () => {
        mocks.validateApproval.mockReturnValue({
            status: 'invalid',
            reason: 'The local actor no longer matches the approval.',
            stale: false,
        });
        propose('confirmation-mismatched');

        const view = getAgentApprovalView({ confirmationId: 'confirmation-mismatched' });

        expect(view?.freshness).toEqual({
            status: 'mismatched',
            reason: 'The local actor no longer matches the approval.',
            currentRevision: REVISION,
        });
        expect(view?.rePreview).toEqual({
            available: true,
            reason: null,
        });
    });

    // Red when the view runs the validator over an invalidated proposal instead of reading its recorded reason.
    it('reports an invalidated proposal as stale under its recorded reason', () => {
        propose('confirmation-invalidated');
        updatePendingActionConfirmationStatus({
            confirmationId: 'confirmation-invalidated',
            status: 'invalidated',
            error: 'The approved target fingerprints no longer match.',
        });

        const view = getAgentApprovalView({ confirmationId: 'confirmation-invalidated' });

        expect(view?.freshness).toEqual({
            status: 'stale',
            reason: 'The approved target fingerprints no longer match.',
            currentRevision: REVISION,
        });
        expect(view?.rePreview).toEqual({ available: false, reason: 'The proposal is already invalidated.' });
        expect(mocks.validateApproval).not.toHaveBeenCalled();
    });

    // Red when a proposal a replacement already retired is offered another re-preview, which the
    // store refuses to supersede a second time.
    it('refuses a re-preview on a proposal a newer one already replaced', () => {
        propose('confirmation-superseded');
        supersedePendingActionConfirmation({
            confirmationId: 'confirmation-superseded',
            supersededBy: 'confirmation-replacement',
            reason: 'Superseded by a re-preview against the current project.',
        });

        const view = getAgentApprovalView({ confirmationId: 'confirmation-superseded' });

        expect(view?.status).toBe('invalidated');
        expect(view?.supersededBy).toBe('confirmation-replacement');
        expect(view?.rePreview).toEqual({
            available: false,
            reason: 'The proposal is already invalidated and a newer proposal replaced it.',
        });
    });

    // Red when a settled proposal is re-validated and offered a re-preview it can no longer use.
    it('reports a settled proposal as settled and refuses a re-preview', () => {
        propose('confirmation-executed');
        updatePendingActionConfirmationStatus({ confirmationId: 'confirmation-executed', status: 'executed' });

        const view = getAgentApprovalView({ confirmationId: 'confirmation-executed' });

        expect(view?.freshness).toEqual({ status: 'settled', currentRevision: REVISION });
        expect(view?.rePreview).toEqual({ available: false, reason: 'The proposal is already executed.' });
    });

    // Red when a revision capture failure is reported as a current proposal.
    it('reports an unreadable project revision as a mismatch', () => {
        mocks.captureRevision.mockImplementation(() => {
            throw new Error('The project document is not open.');
        });
        propose('confirmation-unreadable');

        const view = getAgentApprovalView({ confirmationId: 'confirmation-unreadable' });

        expect(view?.freshness).toEqual({
            status: 'mismatched',
            reason: 'The project document is not open.',
            currentRevision: null,
        });
    });

    // Red when the view stops carrying the diff's groups, their prerequisites, or its destructive changes.
    it('projects intent groups, their prerequisites and the destructive changes', () => {
        propose('confirmation-diff');

        const view = getAgentApprovalView({ confirmationId: 'confirmation-diff' });

        expect(view?.intentGroups.map((group) => group.id)).toEqual([GAIN_COMMAND_ID, REMOVE_COMMAND_ID]);
        expect(view?.intentGroups.map((group) => group.dependsOnGroupIds)).toEqual([[], [GAIN_COMMAND_ID]]);
        expect(view?.destructiveChanges).toEqual([
            expect.objectContaining({
                classification: 'deletion',
                groupId: REMOVE_COMMAND_ID,
                objectIds: ['track-snare'],
                recovery: 'compensable',
            }),
        ]);
        expect(view?.warnings).toContain('1 destructive change requires explicit acceptance.');
        expect(view?.partialAcceptance).toEqual({
            available: false,
            reason: 'Aggregate dynamic effects cannot be partitioned across intent groups.',
        });
    });

    // Red when a proposal without a semantic preview claims an impact or a partial acceptance it never computed.
    it('says so when no semantic preview is available', () => {
        propose('confirmation-no-diff', { semanticDiff: undefined });

        const view = getAgentApprovalView({ confirmationId: 'confirmation-no-diff' });

        expect(view?.intentGroups).toEqual([]);
        expect(view?.destructiveChanges).toEqual([]);
        expect(view?.audioImpact).toEqual({
            level: 'none',
            summary: 'No semantic preview is available for this proposal.',
        });
        expect(view?.partialAcceptance).toEqual({
            available: false,
            reason: 'No semantic preview is available for this proposal.',
        });
    });

    // Red when the view binds expiry to a clock instead of the revision the proposal was approved against.
    it('binds expiry, scope, actor and budgets to the approved batch', () => {
        propose('confirmation-authority');

        const view = getAgentApprovalView({ confirmationId: 'confirmation-authority' });

        expect(view?.expiry).toEqual({ kind: 'revision-bound', revision: REVISION });
        expect(view?.baseRevision).toBe(REVISION);
        expect(view?.scope).toEqual(commandBatch.authority.scope);
        expect(view?.budgets).toEqual(commandBatch.authority.budgets);
        expect(view?.actor).toEqual({ localActorId: 'actor-approval-view' });
        expect(view?.consequences).toEqual(AGENT_APPROVAL.consequences);
        expect(view?.risk).toEqual({
            level: 'destructive-reversible',
            decision: 'confirm',
            reasons: ['Deletes an existing track.'],
            requiredTrustMode: 'destructive-commit',
        });
    });

    // Red when cost and data disclosure stop coming from the run's provider route.
    it('reports the run cost and data disclosure, and empties them when the run has no route', () => {
        propose('confirmation-route');

        expect(getAgentApprovalView({ confirmationId: 'confirmation-route' })).toMatchObject({
            cost: [ROUTE_COST],
            dataDisclosure: ROUTE_DISCLOSURE,
        });

        agentRunLifecycle.clear();

        expect(getAgentApprovalView({ confirmationId: 'confirmation-route' })).toMatchObject({
            cost: [],
            dataDisclosure: null,
        });
    });

    it('carries an incomplete provider reservation until later complete usage settles the approval cost', () => {
        agentRunLifecycle.clear();
        seedProviderRoute(null);
        propose('confirmation-incomplete-route');

        expect(getAgentApprovalView({ confirmationId: 'confirmation-incomplete-route' })?.cost).toEqual([
            {
                category: 'remoteTokens',
                reserved: 100,
                actual: 9,
                provenance: 'versioned-estimate',
                final: false,
            },
        ]);

        recordAgentProviderUsage('run-approval-view', providerResult(63), 'provider-attempt-approval-view');

        expect(getAgentApprovalView({ confirmationId: 'confirmation-incomplete-route' })?.cost).toEqual([ROUTE_COST]);
    });

    describe('adopted recipes', () => {
        const ADOPTED = { recipeId: 'vocal-warm', title: 'Chest-register lift with a softened upper shelf' };

        afterEach(() => {
            trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        });

        // Red when the view stops carrying the adopted recipe's title, or names the target by its id.
        it('names each adopted recipe by title beside the name of the track it was expanded onto', () => {
            trackStore.set({
                tracks: [
                    createTrack({ id: 'track-kick', name: 'Kick' }),
                    createTrack({ id: 'track-lead', name: 'Lead Vocal' }),
                ],
                selectedTrackId: null,
                ghostClips: [],
            });
            propose('confirmation-recipes', {
                adoptedRecipes: [
                    { ...ADOPTED, targetId: 'track-lead' },
                    { recipeId: 'drums-punchy', title: 'Transient lift', targetId: 'track-kick' },
                ],
            });

            expect(getAgentApprovalView({ confirmationId: 'confirmation-recipes' })?.recipes).toEqual([
                { ...ADOPTED, targetId: 'track-lead', targetName: 'Lead Vocal', valueSourceLabel: null },
                {
                    recipeId: 'drums-punchy',
                    title: 'Transient lift',
                    targetId: 'track-kick',
                    targetName: 'Kick',
                    valueSourceLabel: null,
                },
            ]);
        });

        it('reports no target name once the adopted track has left the project', () => {
            propose('confirmation-recipe-track-gone', { adoptedRecipes: [{ ...ADOPTED, targetId: 'track-removed' }] });

            expect(getAgentApprovalView({ confirmationId: 'confirmation-recipe-track-gone' })?.recipes).toEqual([
                { ...ADOPTED, targetId: 'track-removed', targetName: null, valueSourceLabel: null },
            ]);
        });

        // Red when the view stops reading a vibe batch recipe's value source into the words its line shows.
        it('says where each vibe batch recipe took its values from', () => {
            propose('confirmation-recipe-sources', {
                adoptedRecipes: [
                    { ...ADOPTED, targetId: 'track-lead', valueSource: 'measurements' },
                    {
                        recipeId: 'drums-punchy',
                        title: 'Transient lift',
                        targetId: 'track-kick',
                        valueSource: 'catalogue-defaults',
                    },
                ],
            });

            expect(
                getAgentApprovalView({ confirmationId: 'confirmation-recipe-sources' })?.recipes.map(
                    (recipe) => recipe.valueSourceLabel
                )
            ).toEqual(['values chosen from measurements', 'catalogue defaults']);
        });

        it('reports no recipes for a proposal that adopted none', () => {
            propose('confirmation-no-recipes');

            expect(getAgentApprovalView({ confirmationId: 'confirmation-no-recipes' })?.recipes).toEqual([]);
        });
    });

    describe('the changes from the proposal it replaced', () => {
        const PAN_ACTION = {
            type: 'setTrackPan',
            payload: { trackId: 'track-guitar', pan: -20, expectedPan: 0 },
        } satisfies AppAction;
        const BASS_ACTION = {
            type: 'setTrackGain',
            payload: { trackId: 'track-bass', gainDb: -3, expectedGain: 1 },
        } satisfies AppAction;
        const MUTE_ACTION = {
            type: 'muteTrack',
            payload: { trackId: 'track-room', muted: true, expectedMuted: false },
        } satisfies AppAction;

        // Red when a value change, an added or removed command, or an unchanged count goes missing,
        // or when commands are matched by position instead of by type and target.
        it('lists each changed, added and removed command and counts the ones left as they were', () => {
            propose('confirmation-previous', {
                actions: [GAIN_ACTION, PAN_ACTION, REMOVE_ACTION, BASS_ACTION],
                actionLabels: ['Set Kick gain to 0.8', 'Pan Guitar -20', 'Remove Snare', 'Set Bass gain to -3 dB'],
            });
            propose('confirmation-refined', {
                supersedes: 'confirmation-previous',
                actions: [
                    MUTE_ACTION,
                    { ...BASS_ACTION, payload: { ...BASS_ACTION.payload, gainDb: -1.5 } },
                    PAN_ACTION,
                    { ...GAIN_ACTION, payload: { ...GAIN_ACTION.payload, gain: 0.6 } },
                ],
                actionLabels: ['Mute Room', 'Set Bass gain to -1.5 dB', 'Pan Guitar -20', 'Set Kick gain to 0.6'],
            });

            expect(getAgentApprovalView({ confirmationId: 'confirmation-refined' })?.previousProposalDiff).toEqual({
                previousConfirmationId: 'confirmation-previous',
                changes: [
                    { kind: 'added', actionType: 'muteTrack', label: 'Mute Room' },
                    {
                        kind: 'changed',
                        actionType: 'setTrackGain',
                        label: 'Set Bass gain to -1.5 dB',
                        fields: [{ field: 'gainDb', previous: '-3 dB', next: '-1.5 dB' }],
                    },
                    {
                        kind: 'changed',
                        actionType: 'setTrackGain',
                        label: 'Set Kick gain to 0.6',
                        fields: [{ field: 'gain', previous: '0.8', next: '0.6' }],
                    },
                    { kind: 'removed', actionType: 'removeTrack', label: 'Remove Snare' },
                ],
                unchangedCount: 1,
            });
        });

        it('shows Bar 2 as retained when Bar 1 is removed from two clips on one track', () => {
            const bar1 = {
                type: 'addClip',
                payload: { trackId: 'midi-1', startBeat: 0, endBeat: 4, name: 'Bar 1', type: 'midi' },
            } satisfies AppAction;
            const bar2 = {
                type: 'addClip',
                payload: { trackId: 'midi-1', startBeat: 4, endBeat: 8, name: 'Bar 2', type: 'midi' },
            } satisfies AppAction;
            propose('confirmation-clips-before', {
                actions: [bar1, bar2],
                actionLabels: ['Add Bar 1', 'Add Bar 2'],
            });
            propose('confirmation-clips-after', {
                supersedes: 'confirmation-clips-before',
                actions: [bar2],
                actionLabels: ['Add Bar 2'],
            });

            expect(getAgentApprovalView({ confirmationId: 'confirmation-clips-after' })?.previousProposalDiff).toEqual({
                previousConfirmationId: 'confirmation-clips-before',
                changes: [{ kind: 'removed', actionType: 'addClip', label: 'Add Bar 1' }],
                unchangedCount: 1,
            });
        });

        it('shows a moved clip by its stable identity and a replacement removal as separate commands', () => {
            const moveFromTrackA = {
                type: 'moveClip',
                payload: { clipId: 'clip-a', trackId: 'track-a', startBeat: 0 },
            } satisfies AppAction;
            const moveToTrackB = {
                type: 'moveClip',
                payload: { clipId: 'clip-a', trackId: 'track-b', startBeat: 0 },
            } satisfies AppAction;
            const removeClipA = { type: 'removeClip', payload: { clipId: 'clip-a' } } satisfies AppAction;
            const removeClipB = { type: 'removeClip', payload: { clipId: 'clip-b' } } satisfies AppAction;
            const keepRename = { type: 'renameClip', payload: { clipId: 'clip-c', name: 'Intro' } } satisfies AppAction;

            propose('confirmation-clips-by-identity-before', {
                actions: [moveFromTrackA, removeClipA, keepRename],
                actionLabels: ['Move clip', 'Remove clip A', 'Keep clip name'],
            });
            propose('confirmation-clips-by-identity-after', {
                supersedes: 'confirmation-clips-by-identity-before',
                actions: [moveToTrackB, removeClipB, keepRename],
                actionLabels: ['Move clip', 'Remove clip B', 'Keep clip name'],
            });

            const view = getAgentApprovalView({ confirmationId: 'confirmation-clips-by-identity-after' });

            expect(view?.actionLabels).toEqual(['Move clip', 'Remove clip B', 'Keep clip name']);
            expect(view?.previousProposalDiff).toEqual({
                previousConfirmationId: 'confirmation-clips-by-identity-before',
                changes: [
                    {
                        kind: 'changed',
                        actionType: 'moveClip',
                        label: 'Move clip',
                        fields: [{ field: 'trackId', previous: 'track-a', next: 'track-b' }],
                    },
                    { kind: 'added', actionType: 'removeClip', label: 'Remove clip B' },
                    { kind: 'removed', actionType: 'removeClip', label: 'Remove clip A' },
                ],
                unchangedCount: 1,
            });
        });

        it('shows replacement renames of different clips as added and removed', () => {
            const verse = { type: 'renameClip', payload: { clipId: 'clip-verse', name: 'Verse' } } satisfies AppAction;
            const chorus = {
                type: 'renameClip',
                payload: { clipId: 'clip-chorus', name: 'Chorus' },
            } satisfies AppAction;
            propose('confirmation-rename-before', { actions: [verse], actionLabels: ['Rename Verse clip'] });
            propose('confirmation-rename-after', {
                supersedes: 'confirmation-rename-before',
                actions: [chorus],
                actionLabels: ['Rename Chorus clip'],
            });

            expect(getAgentApprovalView({ confirmationId: 'confirmation-rename-after' })?.previousProposalDiff).toEqual(
                {
                    previousConfirmationId: 'confirmation-rename-before',
                    changes: [
                        { kind: 'added', actionType: 'renameClip', label: 'Rename Chorus clip' },
                        { kind: 'removed', actionType: 'renameClip', label: 'Rename Verse clip' },
                    ],
                    unchangedCount: 0,
                }
            );
        });

        it('shows a new name on the same clip as a changed field', () => {
            const verse = { type: 'renameClip', payload: { clipId: 'clip-verse', name: 'Verse' } } satisfies AppAction;
            const chorus = {
                type: 'renameClip',
                payload: { clipId: 'clip-verse', name: 'Chorus' },
            } satisfies AppAction;
            propose('confirmation-same-clip-before', { actions: [verse], actionLabels: ['Rename clip to Verse'] });
            propose('confirmation-same-clip-after', {
                supersedes: 'confirmation-same-clip-before',
                actions: [chorus],
                actionLabels: ['Rename clip to Chorus'],
            });

            expect(
                getAgentApprovalView({ confirmationId: 'confirmation-same-clip-after' })?.previousProposalDiff
            ).toEqual({
                previousConfirmationId: 'confirmation-same-clip-before',
                changes: [
                    {
                        kind: 'changed',
                        actionType: 'renameClip',
                        label: 'Rename clip to Chorus',
                        fields: [{ field: 'name', previous: 'Verse', next: 'Chorus' }],
                    },
                ],
                unchangedCount: 0,
            });
        });

        // Red when a proposal that replaced none, or one whose predecessor the store let go, is shown a diff.
        it('shows no diff for an original proposal or one whose predecessor is no longer held', () => {
            propose('confirmation-original');
            propose('confirmation-orphan', { supersedes: 'confirmation-gone' });

            expect(getAgentApprovalView({ confirmationId: 'confirmation-original' })?.previousProposalDiff).toBeNull();
            expect(getAgentApprovalView({ confirmationId: 'confirmation-orphan' })?.previousProposalDiff).toBeNull();
        });
    });

    // Red when the view leaks the serialized batch the caller could execute the proposal from.
    it('carries no serialized command batch anywhere in the view', () => {
        propose('confirmation-presentation-safe', { supersedes: 'confirmation-earlier' });

        const view = getAgentApprovalView({ confirmationId: 'confirmation-presentation-safe' });

        expect(view?.supersedes).toBe('confirmation-earlier');
        expect(view?.supersededBy).toBeNull();
        // The batch text is the executable artifact, so the assertion inspects string values at any
        // depth instead of `JSON.stringify`, whose escaped quotes hide the batch text from `toContain`.
        expect(commandBatch.serialized.length).toBeGreaterThan(100);
        const strings = collectStrings(view, []);
        expect(strings.length).toBeGreaterThan(0);
        expect(strings.some((value) => value.includes(commandBatch.serialized))).toBe(false);
    });

    it('fails closed on corrupt non-empty metricGoalState while treating absent or empty-authorities state as not-required', () => {
        mocks.validateApproval.mockReturnValue({
            status: 'invalid',
            reason: 'The persisted metric goal verification record is unreadable.',
            stale: false,
        });
        propose('confirmation-corrupt-metric', { metricGoalState: '{corrupt' });
        const corruptView = getAgentApprovalView({ confirmationId: 'confirmation-corrupt-metric' });
        expect(corruptView).toMatchObject({
            canConfirm: false,
            metricGoals: {
                status: 'blocked',
                failure: 'missing',
                reason: 'The persisted metric goal verification record is unreadable.',
            },
            rePreview: {
                available: false,
                reason: 'The persisted metric goal verification record is unreadable.',
            },
        });

        mocks.validateApproval.mockReturnValue({ status: 'valid' });
        propose('confirmation-absent-metric');
        expect(getAgentApprovalView({ confirmationId: 'confirmation-absent-metric' })).toMatchObject({
            canConfirm: true,
            metricGoals: { status: 'not-required' },
        });

        propose('confirmation-empty-metric', {
            metricGoalState: JSON.stringify({
                schemaVersion: 1,
                authorities: [],
                steps: [],
                proofs: [],
                binding: null,
            }),
        });
        expect(getAgentApprovalView({ confirmationId: 'confirmation-empty-metric' })).toMatchObject({
            canConfirm: true,
            metricGoals: { status: 'not-required' },
        });
    });
});
