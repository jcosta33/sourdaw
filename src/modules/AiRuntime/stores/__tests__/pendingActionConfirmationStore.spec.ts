import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type ProposalProtectionFacts } from '../../models/ProposalGroundingBasis';
import {
    commitPendingActionResourceLease,
    clearPendingActionConfirmations,
    getPendingActionConfirmation,
    pendingActionConfirmationStore,
    protectPendingActionResourceLease,
    proposePendingActionConfirmation,
    replacePreparedStemConfirmation,
    settlePendingActionResourceLease,
    settlePendingActionResourceLeaseBestEffort,
    supersedePendingActionConfirmation,
    updatePendingActionConfirmationStatus,
} from '../pendingActionConfirmationStore';

describe('pendingActionConfirmationStore', () => {
    beforeEach(() => {
        clearPendingActionConfirmations();
    });

    it('refuses a missing or settling source lease without disturbing other owners', async () => {
        const actions = [
            {
                type: 'importStemSet' as const,
                payload: {
                    selectionId: 'selection',
                    groupName: 'Stems',
                    projectTempo: 120,
                    folderId: 'folder',
                    stems: [
                        {
                            stemId: 'stem',
                            sourceName: 'stem.wav',
                            role: 'other' as const,
                            sourceTempo: 120,
                            durationSeconds: 1,
                            sourceBytes: 10,
                            decodedBytes: 20,
                            audioBufferId: 'buffer',
                            trackId: 'track',
                            trackName: 'Stem',
                            trackGain: 1,
                            trackPan: 0,
                            clipId: 'clip',
                            assetHash: 'hash',
                            assetLeaseId: 'lease',
                        },
                    ],
                },
            },
        ];
        const otherRelease = vi.fn();
        proposePendingActionConfirmation({
            id: 'other',
            runId: 'other-run',
            prompt: 'other',
            assistantMessageId: 'other-message',
            actions: [],
            actionLabels: [],
            projectRevision: 'revision',
            resourceLease: { bytes: 1, release: otherRelease },
        });
        const base = {
            runId: 'run',
            prompt: 'stems',
            assistantMessageId: 'message',
            actions,
            actionLabels: ['stems'],
            projectRevision: 'revision',
        };
        const missing = proposePendingActionConfirmation({ ...base, id: 'missing' });
        if (!missing) {
            throw new Error('Expected original');
        }
        expect(
            replacePreparedStemConfirmation({
                ...base,
                id: 'missing-replacement',
                supersedes: 'missing',
                expectedOriginal: missing,
                reason: 'replaced',
                commitRun: () => undefined,
            })
        ).toBeNull();
        let finishRelease: (() => void) | undefined;
        const release = vi.fn(
            () =>
                new Promise<void>((resolve) => {
                    finishRelease = resolve;
                })
        );
        const settling = proposePendingActionConfirmation({
            ...base,
            id: 'settling',
            resourceLease: { bytes: 30, release },
        });
        if (!settling) {
            throw new Error('Expected original');
        }
        const cleanup = settlePendingActionResourceLease({ confirmationId: 'settling', disposition: 'discard' });
        expect(
            replacePreparedStemConfirmation({
                ...base,
                id: 'settling-replacement',
                supersedes: 'settling',
                expectedOriginal: settling,
                reason: 'replaced',
                commitRun: () => undefined,
            })
        ).toBeNull();
        expect(getPendingActionConfirmation('settling')).toMatchObject({ status: 'proposed', supersededBy: null });
        expect(otherRelease).not.toHaveBeenCalled();
        finishRelease?.();
        await cleanup;
    });

    it('restores the original lease without starting excluded cleanup when publication throws', async () => {
        const actions = [
            {
                type: 'importStemSet' as const,
                payload: {
                    selectionId: 'selection',
                    groupName: 'Stems',
                    projectTempo: 120,
                    folderId: 'folder',
                    stems: [
                        {
                            stemId: 'stem',
                            sourceName: 'stem.wav',
                            role: 'other' as const,
                            sourceTempo: 120,
                            durationSeconds: 1,
                            sourceBytes: 10,
                            decodedBytes: 20,
                            audioBufferId: 'buffer',
                            trackId: 'track',
                            trackName: 'Stem',
                            trackGain: 1,
                            trackPan: 0,
                            clipId: 'clip',
                            assetHash: 'hash',
                            assetLeaseId: 'lease',
                        },
                    ],
                },
            },
        ];
        const originalRelease = vi.fn();
        const excludedRelease = vi.fn();
        const base = {
            runId: 'rollback-run',
            prompt: 'stems',
            assistantMessageId: 'message',
            actions,
            actionLabels: ['stems'],
            projectRevision: 'revision',
        };
        const original = proposePendingActionConfirmation({
            ...base,
            id: 'rollback-original',
            resourceLease: {
                bytes: 30,
                release: originalRelease,
                partitionPreparedStems: () => ({ kept: null, excluded: { bytes: 30, release: excludedRelease } }),
            },
        });
        if (!original) {
            throw new Error('Expected original');
        }
        const write = vi.spyOn(pendingActionConfirmationStore, 'set').mockImplementationOnce(() => {
            throw new Error('fixture publication failed');
        });
        expect(() =>
            replacePreparedStemConfirmation({
                ...base,
                actions: [],
                actionLabels: [],
                id: 'rollback-replacement',
                supersedes: original.id,
                expectedOriginal: original,
                reason: 'replaced',
                commitRun: () => undefined,
            })
        ).toThrow('fixture publication failed');
        write.mockRestore();
        const observed: Array<string | undefined> = [];
        const unsubscribe = pendingActionConfirmationStore.subscribe((state) => {
            observed.push(state?.confirmations.find((candidate) => candidate.id === original.id)?.status);
        });
        expect(() =>
            replacePreparedStemConfirmation({
                ...base,
                actions: [],
                actionLabels: [],
                id: 'rollback-replacement',
                supersedes: original.id,
                expectedOriginal: original,
                reason: 'replaced',
                commitRun: () => {
                    throw new Error('fixture run write failed');
                },
            })
        ).toThrow('fixture run write failed');
        unsubscribe();
        expect(observed).toEqual(['proposed']);
        await Promise.resolve();
        expect(getPendingActionConfirmation(original.id)).toMatchObject({ status: 'proposed', supersededBy: null });
        expect(getPendingActionConfirmation('rollback-replacement')).toBeNull();
        expect(excludedRelease).not.toHaveBeenCalled();
        await settlePendingActionResourceLease({ confirmationId: original.id, disposition: 'discard' });
        expect(originalRelease).toHaveBeenCalledOnce();
        expect(excludedRelease).not.toHaveBeenCalled();
    });

    it('isolates protection facts without an ordinary grounding basis at proposal and read boundaries', () => {
        const protectionFacts: ProposalProtectionFacts = {
            protectedUnchanged: [{ id: 'track-keys', name: 'Keys' }],
            protectedControls: [
                { trackId: 'track-vocals', operations: ['setTrackGain'] },
                { trackId: 'track-bass', operations: [], exceptOperations: ['setTrackGain'] },
            ],
        };
        const expected = structuredClone(protectionFacts);
        const proposed = proposePendingActionConfirmation({
            id: 'confirmation-protection-facts',
            prompt: 'turn Snare down 3 dB; leave the selected fader alone',
            assistantMessageId: 'message-protection-facts',
            actions: [{ type: 'setTrackGain', payload: { trackId: 'track-snare', deltaDb: -3, expectedGain: 1 } }],
            actionLabels: ['Turn Snare down'],
            protectionFacts,
            projectRevision: 'revision-protection-facts',
        });
        expect(proposed?.approvalSnapshot.protectionFacts).toEqual(expected);
        protectionFacts.protectedControls[0]?.operations.push('setTrackPan');
        protectionFacts.protectedControls[1]?.exceptOperations?.push('setTrackPan');
        protectionFacts.protectedUnchanged[0]!.name = 'Changed input';
        proposed?.approvalSnapshot.protectionFacts?.protectedControls[0]?.operations.push('muteTrack');
        proposed?.approvalSnapshot.protectionFacts?.protectedUnchanged.splice(0);

        expect(getPendingActionConfirmation('confirmation-protection-facts')?.approvalSnapshot.protectionFacts).toEqual(
            expected
        );
    });

    // Red when the snapshot drops what a re-preview recomposes the card from, or shares the caller's arrays (#7142).
    it('records the brief lines, kept-direction positions and workflow on the snapshot as copies', () => {
        const plannedRunLines = ['- Reading "Warm": warm'];
        const keptDirectionActionIndexes = [0];
        const proposed = proposePendingActionConfirmation({
            id: 'confirmation-reproposal-sources',
            prompt: 'make Snare quieter',
            assistantMessageId: 'message-reproposal-sources',
            actions: [{ type: 'setTrackGain', payload: { trackId: 'track-snare', deltaDb: -3, expectedGain: 1 } }],
            actionLabels: ['Turn Snare down'],
            plannedRunLines,
            keptDirectionActionIndexes,
            workflowCapabilityId: 'drum-routing',
            projectRevision: 'revision-reproposal-sources',
        });
        plannedRunLines.push('changed');
        keptDirectionActionIndexes.push(1);

        expect(proposed?.approvalSnapshot).toMatchObject({
            plannedRunLines: ['- Reading "Warm": warm'],
            keptDirectionActionIndexes: [0],
            workflowCapabilityId: 'drum-routing',
        });
    });

    it('preserves one materialized bus identity across a pending compound confirmation', () => {
        const busId = 'bus-ai-12345678-1234-4123-8123-123456789abc';
        const actions = [
            { type: 'createBus' as const, payload: { name: 'Vocal Plate', busId } },
            { type: 'addDevice' as const, payload: { trackId: busId, deviceType: 'builtin-reverb' } },
            {
                type: 'addSend' as const,
                payload: { trackId: 'track-vocals', busId, level: 0.25, expectedAbsent: true as const },
            },
        ];

        const confirmation = proposePendingActionConfirmation({
            id: 'confirmation-1',
            prompt: 'create a Vocal Plate bus and route Vocals to it',
            assistantMessageId: 'message-1',
            actions,
            actionLabels: ['Create bus', 'Add Reverb', 'Add send'],
            executionMode: 'atomic',
            projectRevision: 'revision-1',
        });

        expect(confirmation?.kind).toBe('app_actions');
        if (confirmation?.kind !== 'app_actions') {
            throw new Error('Expected an AppAction confirmation');
        }
        expect(confirmation.actions).toEqual(actions);
        expect(confirmation.actions[0]).toEqual({
            type: 'createBus',
            payload: { name: 'Vocal Plate', busId },
        });
    });

    it('isolates approved actions and protected targets at proposal and read boundaries', () => {
        const action = {
            type: 'createBus' as const,
            payload: { name: 'Drum Bus', busId: 'bus-drum' },
        };
        const protectedUnchanged = [{ id: 'track-parallel', name: 'Parallel Compression' }];
        const commandEnvelopes = ['{"schemaVersion":1,"commandId":"command-1"}'];
        const commandBatch = {
            serialized: '{"schemaVersion":1,"batchId":"batch-1"}',
            authority: {
                projectId: 'project-1',
                baseRevision: 'revision-2',
                scope: {
                    targetIds: ['bus-drum'],
                    targetRanges: [],
                    protectedTargetIds: ['track-parallel'],
                    protectedRanges: [],
                },
                grants: {
                    allowedOperationPrefixes: ['createBus'],
                    create: true,
                    delete: false,
                    routing: false,
                    tempo: false,
                    master: false,
                    file: false,
                    audioUpload: false,
                    remoteGeneration: false,
                    autoCommit: false,
                },
                budgets: {
                    maxCommands: 1,
                    maxCreatedTracks: 1,
                    maxDeletedObjects: 0,
                    maxAffectedTracks: 1,
                    maxAffectedClips: 0,
                    maxAutomationPoints: 0,
                    maxImportedAssets: 0,
                    maxRenderJobs: 0,
                },
            },
        };
        const proposed = proposePendingActionConfirmation({
            id: 'confirmation-2',
            prompt: 'create a Drum Bus',
            assistantMessageId: 'message-2',
            actions: [action],
            actionLabels: ['Create Drum Bus'],
            commandEnvelopes,
            commandBatch,
            protectedUnchanged,
            executionMode: 'atomic',
            projectRevision: 'revision-2',
        });
        if (!proposed) {
            throw new Error('Expected a pending confirmation');
        }
        const inputProtectedTarget = protectedUnchanged[0];
        const proposedProtectedTarget = proposed.protectedUnchanged[0];
        if (!inputProtectedTarget || !proposedProtectedTarget) {
            throw new Error('Expected a protected target');
        }

        action.payload.name = 'Changed input';
        commandEnvelopes[0] = 'changed input';
        commandBatch.serialized = 'changed input';
        commandBatch.authority.scope.targetIds[0] = 'changed-input';
        inputProtectedTarget.name = 'Changed input';
        if (proposed.actions[0]?.type === 'createBus') {
            proposed.actions[0].payload.name = 'Changed read';
        }
        proposedProtectedTarget.name = 'Changed read';

        const reread = getPendingActionConfirmation(proposed.id);
        expect(reread?.actions).toEqual([{ type: 'createBus', payload: { name: 'Drum Bus', busId: 'bus-drum' } }]);
        expect(reread?.protectedUnchanged).toEqual([{ id: 'track-parallel', name: 'Parallel Compression' }]);
        expect(reread?.approvalSnapshot).toEqual({
            actions: [{ type: 'createBus', payload: { name: 'Drum Bus', busId: 'bus-drum' } }],
            actionLabels: ['Create Drum Bus'],
            commandEnvelopes: ['{"schemaVersion":1,"commandId":"command-1"}'],
            commandBatch: {
                serialized: '{"schemaVersion":1,"batchId":"batch-1"}',
                authority: {
                    projectId: 'project-1',
                    baseRevision: 'revision-2',
                    scope: {
                        targetIds: ['bus-drum'],
                        targetRanges: [],
                        protectedTargetIds: ['track-parallel'],
                        protectedRanges: [],
                    },
                    grants: {
                        allowedOperationPrefixes: ['createBus'],
                        create: true,
                        delete: false,
                        routing: false,
                        tempo: false,
                        master: false,
                        file: false,
                        audioUpload: false,
                        remoteGeneration: false,
                        autoCommit: false,
                    },
                    budgets: {
                        maxCommands: 1,
                        maxCreatedTracks: 1,
                        maxDeletedObjects: 0,
                        maxAffectedTracks: 1,
                        maxAffectedClips: 0,
                        maxAutomationPoints: 0,
                        maxImportedAssets: 0,
                        maxRenderJobs: 0,
                    },
                },
            },
            protectedUnchanged: [{ id: 'track-parallel', name: 'Parallel Compression' }],
        });
    });

    it('releases prepared resources when their confirmation is evicted or the store is cleared', () => {
        const evictedRelease = vi.fn();
        const firstInput = {
            id: 'confirmation-evicted',
            prompt: 'first',
            assistantMessageId: 'message-evicted',
            actions: [{ type: 'createBus' as const, payload: { name: 'First', busId: 'bus-first' } }],
            actionLabels: ['First'],
            projectRevision: 'revision-evicted',
            resourceLease: { bytes: 1, release: evictedRelease },
        };
        proposePendingActionConfirmation(firstInput);
        for (let index = 0; index < 20; index++) {
            proposePendingActionConfirmation({
                id: `confirmation-${String(index)}`,
                prompt: `prompt-${String(index)}`,
                assistantMessageId: `message-${String(index)}`,
                actions: [
                    { type: 'createBus', payload: { name: `Bus ${String(index)}`, busId: `bus-${String(index)}` } },
                ],
                actionLabels: [`Bus ${String(index)}`],
                projectRevision: `revision-${String(index)}`,
            });
        }
        expect(evictedRelease).toHaveBeenCalledTimes(1);

        const clearedRelease = vi.fn();
        const clearInput = {
            id: 'confirmation-cleared',
            prompt: 'clear me',
            assistantMessageId: 'message-cleared',
            actions: [{ type: 'createBus' as const, payload: { name: 'Clear', busId: 'bus-clear' } }],
            actionLabels: ['Clear'],
            projectRevision: 'revision-cleared',
            resourceLease: { bytes: 1, release: clearedRelease },
        };
        proposePendingActionConfirmation(clearInput);
        clearPendingActionConfirmations();

        expect(clearedRelease).toHaveBeenCalledTimes(1);
    });

    it('rejects prepared confirmations above the aggregate live-resource ceiling', () => {
        const firstRelease = vi.fn();
        const rejectedRelease = vi.fn();
        function createInput(id: string, release: () => void) {
            return {
                id,
                prompt: id,
                assistantMessageId: `message-${id}`,
                actions: [{ type: 'createBus' as const, payload: { name: id, busId: `bus-${id}` } }],
                actionLabels: [id],
                projectRevision: `revision-${id}`,
                resourceLease: { bytes: 1100 * 1024 * 1024, release },
            };
        }

        expect(proposePendingActionConfirmation(createInput('first', firstRelease))).not.toBeNull();
        expect(proposePendingActionConfirmation(createInput('second', rejectedRelease))).toBeNull();
        expect(firstRelease).not.toHaveBeenCalled();
        expect(rejectedRelease).toHaveBeenCalledTimes(1);
    });

    it('retries rejected resource cleanup in-process until the lease releases', async () => {
        const retainedRelease = vi.fn();
        const rejectedRelease = vi
            .fn<() => Promise<void>>()
            .mockRejectedValueOnce(new Error('durable cleanup preparation interrupted'))
            .mockResolvedValueOnce(undefined);
        const rejectedLease = { bytes: 1100 * 1024 * 1024, release: rejectedRelease };

        expect(
            proposePendingActionConfirmation({
                id: 'retained-at-resource-ceiling',
                prompt: 'retained',
                assistantMessageId: 'message-retained-at-resource-ceiling',
                actions: [{ type: 'createBus', payload: { name: 'Retained', busId: 'bus-retained' } }],
                actionLabels: ['Retained'],
                projectRevision: 'revision-retained-at-resource-ceiling',
                resourceLease: { bytes: 1100 * 1024 * 1024, release: retainedRelease },
            })
        ).not.toBeNull();
        expect(
            proposePendingActionConfirmation({
                id: 'rejected-at-resource-ceiling',
                prompt: 'rejected',
                assistantMessageId: 'message-rejected-at-resource-ceiling',
                actions: [{ type: 'createBus', payload: { name: 'Rejected', busId: 'bus-rejected' } }],
                actionLabels: ['Rejected'],
                projectRevision: 'revision-rejected-at-resource-ceiling',
                resourceLease: rejectedLease,
            })
        ).toBeNull();

        await vi.waitFor(() => expect(rejectedRelease).toHaveBeenCalledTimes(2));
        await Promise.resolve();
        expect(rejectedRelease).toHaveBeenCalledTimes(2);
        expect(retainedRelease).not.toHaveBeenCalled();
    });

    it('retains a failed async release so cleanup can be retried', async () => {
        const release = vi
            .fn<() => Promise<void>>()
            .mockRejectedValueOnce(new Error('durable release interrupted'))
            .mockResolvedValueOnce(undefined);
        proposePendingActionConfirmation({
            id: 'confirmation-retryable-release',
            prompt: 'retry cleanup',
            assistantMessageId: 'message-retryable-release',
            actions: [{ type: 'createBus', payload: { name: 'Retry', busId: 'bus-retry' } }],
            actionLabels: ['Retry'],
            projectRevision: 'revision-retryable-release',
            resourceLease: { bytes: 1, release },
        });

        await expect(
            settlePendingActionResourceLease({
                confirmationId: 'confirmation-retryable-release',
                disposition: 'discard',
            })
        ).rejects.toThrow('durable release interrupted');
        await expect(
            settlePendingActionResourceLease({
                confirmationId: 'confirmation-retryable-release',
                disposition: 'discard',
            })
        ).resolves.toBeUndefined();
        expect(release).toHaveBeenCalledTimes(2);
    });

    it('preserves the primary outcome while a failed best-effort release remains retryable', async () => {
        const release = vi
            .fn<() => Promise<void>>()
            .mockRejectedValueOnce(new Error('durable release interrupted'))
            .mockResolvedValueOnce(undefined);
        proposePendingActionConfirmation({
            id: 'confirmation-best-effort-release',
            prompt: 'retry cleanup',
            assistantMessageId: 'message-best-effort-release',
            actions: [{ type: 'createBus', payload: { name: 'Retry', busId: 'bus-best-effort' } }],
            actionLabels: ['Retry'],
            projectRevision: 'revision-best-effort-release',
            resourceLease: { bytes: 1, release },
        });

        await expect(
            settlePendingActionResourceLeaseBestEffort({
                confirmationId: 'confirmation-best-effort-release',
                disposition: 'discard',
            })
        ).resolves.toBeUndefined();
        await expect(
            settlePendingActionResourceLease({
                confirmationId: 'confirmation-best-effort-release',
                disposition: 'discard',
            })
        ).resolves.toBeUndefined();
        expect(release).toHaveBeenCalledTimes(2);
    });

    it('defers generic cleanup while commit is prepared but releases after proven noncommit', async () => {
        const protect = vi.fn();
        const release = vi.fn().mockResolvedValue(undefined);
        proposePendingActionConfirmation({
            id: 'confirmation-prepared-noncommit',
            prompt: 'prepare resources before commit',
            assistantMessageId: 'message-prepared-noncommit',
            actions: [{ type: 'createBus', payload: { name: 'Prepared', busId: 'bus-prepared' } }],
            actionLabels: ['Prepared'],
            projectRevision: 'revision-prepared-noncommit',
            resourceLease: { bytes: 1, protect, release },
        });

        protectPendingActionResourceLease('confirmation-prepared-noncommit');
        clearPendingActionConfirmations();
        await Promise.resolve();

        expect(protect).toHaveBeenCalledOnce();
        expect(release).not.toHaveBeenCalled();

        await settlePendingActionResourceLease({
            confirmationId: 'confirmation-prepared-noncommit',
            disposition: 'discard',
        });

        expect(release).toHaveBeenCalledOnce();
    });

    it('hands a committed resource lease to its durable recovery owner before forgetting it', async () => {
        const commit = vi.fn();
        const release = vi.fn();
        const retain = vi.fn().mockRejectedValue(new Error('promotion remains pending'));
        proposePendingActionConfirmation({
            id: 'confirmation-promotion-recovery',
            prompt: 'commit prepared stems',
            assistantMessageId: 'message-promotion-recovery',
            actions: [{ type: 'createBus', payload: { name: 'Recovery', busId: 'bus-recovery' } }],
            actionLabels: ['Recovery'],
            projectRevision: 'revision-promotion-recovery',
            resourceLease: { bytes: 1, commit, release, retain },
        });

        await commitPendingActionResourceLease('confirmation-promotion-recovery');

        await expect(
            settlePendingActionResourceLeaseBestEffort({
                confirmationId: 'confirmation-promotion-recovery',
                disposition: 'retain',
            })
        ).resolves.toBeUndefined();
        clearPendingActionConfirmations();

        expect(commit).toHaveBeenCalledOnce();
        expect(retain).toHaveBeenCalledOnce();
        expect(release).not.toHaveBeenCalled();
    });

    // Red when supersession writes the replacement identity onto a live proposal instead of retiring it.
    it('retires a proposed confirmation under the identity that replaced it', () => {
        proposePendingActionConfirmation({
            id: 'confirmation-superseded',
            prompt: 'lower the bass',
            assistantMessageId: 'message-superseded',
            actions: [{ type: 'renameTrack', payload: { trackId: 'track-bass', name: 'Bass' } }],
            actionLabels: ['Rename Bass'],
            projectRevision: 'revision-superseded',
        });

        const superseded = supersedePendingActionConfirmation({
            confirmationId: 'confirmation-superseded',
            supersededBy: 'confirmation-replacement',
            reason: 'Superseded by a re-preview against the current project.',
        });

        expect(superseded).toMatchObject({
            status: 'invalidated',
            error: 'Superseded by a re-preview against the current project.',
            supersededBy: 'confirmation-replacement',
            supersedes: null,
        });
        expect(superseded?.resolvedAt).toEqual(expect.any(Number));
        expect(getPendingActionConfirmation('confirmation-superseded')).toMatchObject({
            status: 'invalidated',
            supersededBy: 'confirmation-replacement',
        });
    });

    // Red when supersession stops guarding the status and overwrites an executed confirmation's record.
    it('refuses to supersede an executed confirmation and leaves it untouched', () => {
        proposePendingActionConfirmation({
            id: 'confirmation-executed',
            prompt: 'lower the bass',
            assistantMessageId: 'message-executed',
            actions: [{ type: 'renameTrack', payload: { trackId: 'track-bass', name: 'Bass' } }],
            actionLabels: ['Rename Bass'],
            projectRevision: 'revision-executed',
        });
        updatePendingActionConfirmationStatus({ confirmationId: 'confirmation-executed', status: 'executed' });

        expect(
            supersedePendingActionConfirmation({
                confirmationId: 'confirmation-executed',
                supersededBy: 'confirmation-replacement',
                reason: 'Superseded by a re-preview against the current project.',
            })
        ).toBeNull();
        expect(getPendingActionConfirmation('confirmation-executed')).toMatchObject({
            status: 'executed',
            error: null,
            supersededBy: null,
        });
    });

    // Red when a second supersession overwrites the first replacement's identity, orphaning it.
    it('refuses to supersede a confirmation an earlier replacement already retired', () => {
        proposePendingActionConfirmation({
            id: 'confirmation-twice',
            prompt: 'lower the bass',
            assistantMessageId: 'message-twice',
            actions: [{ type: 'renameTrack', payload: { trackId: 'track-bass', name: 'Bass' } }],
            actionLabels: ['Rename Bass'],
            projectRevision: 'revision-twice',
        });
        supersedePendingActionConfirmation({
            confirmationId: 'confirmation-twice',
            supersededBy: 'confirmation-first-replacement',
            reason: 'Superseded by a re-preview against the current project.',
        });

        expect(
            supersedePendingActionConfirmation({
                confirmationId: 'confirmation-twice',
                supersededBy: 'confirmation-second-replacement',
                reason: 'Superseded again.',
            })
        ).toBeNull();
        expect(getPendingActionConfirmation('confirmation-twice')).toMatchObject({
            status: 'invalidated',
            error: 'Superseded by a re-preview against the current project.',
            supersededBy: 'confirmation-first-replacement',
        });
    });
});
