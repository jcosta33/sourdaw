import { applyChanges, clone, decodeChange, getChanges, getHistory } from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    captureAutomergeStorageTransactionScope,
    configureAutomergeStoragePort,
    createAutomergeStorage,
    flushAutomergeStorageWrites,
    resetAutomergeStorageProjections,
} from '#/infra/store/storage/createAutomergeStorage';
import { actionHistoryStore } from '#/modules/CrdtDocument/stores';
import {
    captureProjectMutationAuthorization,
    captureProjectRevision,
    clearActionHistory,
    createCrdtDoc,
    getCrdtDoc,
    markActionHistoryEntryReverted,
    mutateCrdtDoc,
    recordActionHistoryEntries,
    recordActionHistoryEntry,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
} from '#/modules/CrdtDocument/useCases';

import { fillCommandRegisteredPorts } from '../../__tests__/fillRegisteredPorts';
import { AppActionCommittedError } from '../../errors/AppActionExecutionError';
import { hasActionReplayCapability, registerActionReplayCapability } from '../../stores/actionReplayCapabilities';
import { clearHandlerRegistry, registerHandlerMap } from '../../stores/handlerRegistry';
import { macroStore } from '../../stores/macroStore';
import { undoStore } from '../../stores/undoStore';
import { setActionHistoryMetadataPort } from '../actionHistoryMetadataPort';
import { commandBatchPreflightPort } from '../commandBatchPreflightPort';
import { commandProjectRevisionPort } from '../commandProjectRevisionPort';
import { compileVersionedCommandBatchEnvelope } from '../compileVersionedCommandBatchEnvelope';
import { configureCommandBatchIdempotency } from '../configureCommandBatchIdempotency';
import { createVersionedCommandEnvelope } from '../createVersionedCommandEnvelope';
import { executeAppAction } from '../executeAppAction';
import { executeAppActionBatch } from '../executeAppActionBatch';
import { executeVersionedCommandBatchEnvelope } from '../executeVersionedCommandBatchEnvelope';
import { getActionReplayStatus } from '../getActionReplayStatus';
import { issueCommandApprovalBinding } from '../issueCommandApprovalBinding';
import { redo } from '../redo';
import { resetActionReplayAuthority } from '../resetActionReplayAuthority';
import { serializeVersionedCommandEnvelope } from '../serializeVersionedCommandEnvelope';
import { syncActionReplayMetadata } from '../syncActionReplayMetadata';
import { undo } from '../undo';

beforeEach(() => {
    fillCommandRegisteredPorts();
});

const tempo = createAutomergeStorage<{ bpm: number }>('root', 'historyTempo');
/** The composition root's subscriber: replay authority follows the visible history. */
function subscribeReplayMetadataSync(): () => void {
    return actionHistoryStore.subscribe((state) => {
        syncActionReplayMetadata(state?.entries ?? []);
    });
}

/** Fills history to its bound, so the next staged entry evicts the oldest, whose replay authority is live. */
function seedFullHistoryWithReplayableOldest() {
    const seeded = Array.from({ length: 200 }, (_, index) => ({
        id: `seeded-${String(index)}`,
        label: 'Set tempo',
        actionKind: 'setTempo',
        source: 'manual' as const,
        timestamp: index,
        reverted: false,
    }));
    recordActionHistoryEntries(seeded);
    const oldest = seeded[0];
    if (!oldest) {
        throw new Error('Expected a seeded history entry');
    }
    registerActionReplayCapability({
        entryId: oldest.id,
        inverseAction: { type: 'setTempo', payload: { bpm: 120 } },
        metadata: oldest,
    });
    return { seeded, oldest };
}

const metadataPort = {
    record: recordActionHistoryEntry,
    recordBatch: recordActionHistoryEntries,
    markReverted: markActionHistoryEntryReverted,
    clear: clearActionHistory,
};

describe('command-owned durable history publication', () => {
    beforeEach(() => {
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        resetAutomergeStorageProjections('root');
        clearActionHistory();
        tempo.set({ bpm: 120 });
        flushAutomergeStorageWrites();
        undoStore.set({ past: [], future: [] });
        resetActionReplayAuthority();
        clearHandlerRegistry();
        registerHandlerMap({
            setTempo: {
                undoable: true,
                validate: () => true,
                canReapplyAfterDivergence: () => true,
                requiresAbortCompensation: false,
                describe: () => ({ label: 'Set tempo', inverseAction: { type: 'setTempo', payload: { bpm: 120 } } }),
                execute: (action) => tempo.set({ bpm: action.payload.bpm }),
            },
        });
        setActionHistoryMetadataPort(metadataPort);
        vi.stubGlobal('navigator', {
            ...navigator,
            locks: { request: (_name: string, _options: LockOptions, task: () => unknown) => Promise.resolve(task()) },
        });
        commandBatchPreflightPort.setProvider(() => ({
            projectId: 'history-owner-project',
            audioGraphValid: true,
            projectInvariantsValid: true,
            availableAssetHashes: [],
            availableAudioBufferIds: [],
            lockedRanges: [],
            targetFingerprints: {},
        }));
        localStorage.clear();
        configureCommandBatchIdempotency({ canExecute: () => true });
        commandProjectRevisionPort.setProvider(captureProjectRevision);
    });

    afterEach(() => {
        setActionHistoryMetadataPort({
            record: () => [],
            markReverted: () => ({ status: 'unavailable' }),
            clear: () => undefined,
        });
        clearHandlerRegistry();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    function writeForeignHistorySlot(): void {
        mutateCrdtDoc<{ actionHistory?: { foreign?: boolean } }>({
            id: 'root',
            changeFn: (doc) => {
                doc.actionHistory ??= {};
                doc.actionHistory.foreign = true;
            },
        });
    }

    async function confirmedBatch(foreignWrite = false) {
        const revision = captureProjectRevision();
        const batch = compileVersionedCommandBatchEnvelope({
            runId: 'history-owner-run',
            batchId: 'history-owner-batch',
            projectId: 'history-owner-project',
            baseRevision: revision,
            intent: 'Set tempo',
            mode: 'commit',
            idempotencyKey: 'history-owner-key',
            commands: [128, 132].map((bpm) =>
                serializeVersionedCommandEnvelope(
                    createVersionedCommandEnvelope({
                        action: { type: 'setTempo', payload: { bpm } },
                        availableDeviceVersions: {},
                        expectedEffect: 'Set tempo',
                        normalizedProjectRevision: revision,
                        objectReferences: [],
                        parameterUnits: [{ argument: 'bpm', unit: 'beats-per-minute' }],
                        reason: 'Set tempo',
                        time: [],
                    })
                )
            ),
        });
        const ownsCommand = captureProjectMutationAuthorization();
        const finalized = vi.fn();
        const unavailable = vi.fn();
        const result = await executeVersionedCommandBatchEnvelope({
            ...batch,
            approvalBinding: issueCommandApprovalBinding({ ...batch, validate: () => ({ status: 'valid' }) }),
            options: {
                source: 'prompt',
                shouldExecute: ownsCommand,
                shouldFinalizeProjectCommit: ownsCommand,
                onProjectCommitFinalized: finalized,
                onProjectCommitFinalizationUnavailable: unavailable,
                onCommitted: foreignWrite ? writeForeignHistorySlot : undefined,
            },
        });
        return { result, finalized, unavailable };
    }

    it('keeps the outer change label after an overlapping rejection without labeling an unscoped write', async () => {
        const beforeRejection = createAutomergeStorage<{ value: number }>('root', 'beforeRejection');
        const unrelated = createAutomergeStorage<{ value: number }>('root', 'unrelatedMetadataTest');
        const release = Promise.withResolvers<void>();
        const started = Promise.withResolvers<void>();
        clearHandlerRegistry();
        registerHandlerMap({
            setTempo: {
                undoable: true,
                describe: () => ({ label: 'Outer tempo', inverseAction: { type: 'setTempo', payload: { bpm: 120 } } }),
                execute: async (action) => {
                    const scope = captureAutomergeStorageTransactionScope();
                    started.resolve();
                    await release.promise;
                    scope(() => tempo.set({ bpm: action.payload.bpm }));
                },
            },
            togglePlayback: {
                undoable: true,
                describe: () => ({ label: 'Rejected inner' }),
                execute: () => {
                    throw new Error('inner rejected');
                },
            },
        });
        const before = getHistory(getCrdtDoc('root')!).length;
        const outer = executeAppAction({ type: 'setTempo', payload: { bpm: 128 } });
        try {
            await started.promise;
            beforeRejection.set({ value: 1 });
            flushAutomergeStorageWrites();
            await expect(executeAppAction({ type: 'togglePlayback' })).rejects.toThrow('inner rejected');
            unrelated.set({ value: 1 });
            flushAutomergeStorageWrites();
        } finally {
            release.resolve();
            await outer;
        }
        const changes = getHistory(getCrdtDoc('root')!)
            .slice(before)
            .map(({ change }) => change.message);
        expect(changes).toEqual([null, null, 'Outer tempo']);
        expect(actionHistoryStore.value?.entries.map(({ label }) => label)).toEqual(['Outer tempo']);
        expect(undoStore.value?.past).toHaveLength(1);
    });

    it('publishes a grouped label once while preserving member history, undo, and remote replay', async () => {
        const before = clone(getCrdtDoc('root')!);
        await expect(
            executeAppActionBatch(
                [
                    { type: 'setTempo', payload: { bpm: 128 } },
                    { type: 'setTempo', payload: { bpm: 132 } },
                ],
                { groupId: 'tempo-group', groupLabel: 'Tempo group' }
            )
        ).resolves.toMatchObject({ status: 'committed' });
        const after = getCrdtDoc('root')!;
        const changes = getChanges(before, after);
        expect(changes).toHaveLength(1);
        expect(decodeChange(changes[0]!).message).toBe('Tempo group');
        const [remote] = applyChanges(clone(before), changes);
        expect(remote.historyTempo).toEqual({ bpm: 132 });
        expect(remote.actionHistory).toEqual(after.actionHistory);
        expect(actionHistoryStore.value?.entries).toMatchObject([
            { label: 'Set tempo', actionKind: 'setTempo', groupId: 'tempo-group', groupLabel: 'Tempo group' },
            { label: 'Set tempo', actionKind: 'setTempo', groupId: 'tempo-group', groupLabel: 'Tempo group' },
        ]);
        await undo();
        expect(tempo.get()).toEqual({ bpm: 120 });
        await redo();
        expect(tempo.get()).toEqual({ bpm: 132 });
    });

    it('keeps single-command history within the handler publication owner', async () => {
        let ownsCommand: (() => boolean) | undefined;
        clearHandlerRegistry();
        registerHandlerMap({
            setTempo: {
                undoable: true,
                requiresAbortCompensation: false,
                describe: () => ({ label: 'Set tempo', inverseAction: { type: 'setTempo', payload: { bpm: 120 } } }),
                execute: (action) => {
                    ownsCommand = captureProjectMutationAuthorization();
                    expect(ownsCommand()).toBe(true);
                    tempo.set({ bpm: action.payload.bpm });
                },
            },
        });
        await executeAppAction({ type: 'setTempo', payload: { bpm: 128 } });
        expect(ownsCommand?.()).toBe(true);
        expect(getCrdtDoc<{ actionHistory: unknown }>('root')?.actionHistory).toEqual(actionHistoryStore.value);
        expect(undoStore.value?.past).toHaveLength(1);
    });

    it('emits actual finalization evidence for a confirmed atomic batch with real metadata', async () => {
        setActionHistoryMetadataPort({
            ...metadataPort,
            recordBatch: (entries) => {
                const evicted = recordActionHistoryEntries(entries);
                expect(undoStore.value?.past).toEqual([]);
                for (const entry of entries) {
                    expect(getActionReplayStatus(entry.id)).toEqual({ status: 'unavailable' });
                }
                return evicted;
            },
        });
        const { result, finalized, unavailable } = await confirmedBatch();
        expect(result, JSON.stringify(result)).toMatchObject({ status: 'committed' });
        expect(finalized).toHaveBeenCalledOnce();
        expect(finalized).toHaveBeenCalledWith(
            expect.objectContaining({
                receipt: expect.objectContaining({ outcome: 'committed', batchId: 'history-owner-batch' }),
                revision: expect.any(String),
            })
        );
        expect(unavailable).not.toHaveBeenCalled();
        expect(tempo.get()).toEqual({ bpm: 132 });
        expect(actionHistoryStore.value?.entries).toHaveLength(2);
        expect(undoStore.value?.past).toHaveLength(2);
        for (const entry of actionHistoryStore.value?.entries ?? []) {
            expect(getActionReplayStatus(entry.id)).toEqual({ status: 'ready' });
        }
    });

    it('withholds finalization for a genuine foreign history-slot write', async () => {
        const { result, finalized, unavailable } = await confirmedBatch(true);
        expect(result, JSON.stringify(result)).toMatchObject({ status: 'committed' });
        expect(finalized).not.toHaveBeenCalled();
        expect(unavailable).toHaveBeenCalledWith({
            reason: 'The project changed outside the confirmed command before finalization evidence was recorded.',
        });
    });

    it.each(['single', 'atomic'] as const)(
        'publishes no %s session history authority when storage refuses before publication',
        async (kind) => {
            configureAutomergeStoragePort({
                getDoc: (id) => getCrdtDoc<Record<string, unknown>>(id),
                getSemanticMessage: () => undefined,
                hasDoc: (id) => getCrdtDoc(id) !== undefined,
                mutateDoc: () => {
                    throw new Error('storage refused');
                },
            });
            if (kind === 'single') {
                await expect(executeAppAction({ type: 'setTempo', payload: { bpm: 128 } })).rejects.toThrow(
                    'storage refused'
                );
            } else {
                expect(
                    await executeAppActionBatch([
                        { type: 'setTempo', payload: { bpm: 128 } },
                        { type: 'setTempo', payload: { bpm: 132 } },
                    ])
                ).toMatchObject({ status: 'failed', reason: 'storage refused' });
            }
            expect(undoStore.value?.past).toEqual([]);
            expect(actionHistoryStore.value?.entries).toEqual([]);
            expect(getCrdtDoc<{ historyTempo: { bpm: number } }>('root')?.historyTempo).toEqual({ bpm: 120 });
        }
    );

    it.each(['single-veto', 'single-refusal', 'atomic-refusal'] as const)(
        'keeps the replay authority of the entry an uncommitted %s staging would have evicted',
        async (kind) => {
            // The composition root revokes replay authority for every id the
            // visible history no longer lists. A staged history write is visible
            // before its commit settles, so that subscriber must not treat a
            // staged eviction as a committed one.
            const unsubscribe = subscribeReplayMetadataSync();
            try {
                const { seeded, oldest } = seedFullHistoryWithReplayableOldest();
                expect(getActionReplayStatus(oldest.id)).toEqual({ status: 'ready' });

                if (kind === 'single-veto') {
                    await executeAppAction({ type: 'setTempo', payload: { bpm: 128 } }, { shouldCommit: () => false });
                } else {
                    configureAutomergeStoragePort({
                        getDoc: (id) => getCrdtDoc<Record<string, unknown>>(id),
                        getSemanticMessage: () => undefined,
                        hasDoc: (id) => getCrdtDoc(id) !== undefined,
                        mutateDoc: () => {
                            throw new Error('storage refused');
                        },
                    });
                    if (kind === 'single-refusal') {
                        await expect(executeAppAction({ type: 'setTempo', payload: { bpm: 128 } })).rejects.toThrow(
                            'storage refused'
                        );
                    } else {
                        expect(
                            await executeAppActionBatch([
                                { type: 'setTempo', payload: { bpm: 128 } },
                                { type: 'setTempo', payload: { bpm: 132 } },
                            ])
                        ).toMatchObject({ status: 'failed', reason: 'storage refused' });
                    }
                }

                expect(actionHistoryStore.value?.entries.map((entry) => entry.id)).toEqual(
                    seeded.map((entry) => entry.id)
                );
                expect(undoStore.value?.past).toEqual([]);
                expect(getActionReplayStatus(oldest.id)).toEqual({ status: 'ready' });
            } finally {
                unsubscribe();
            }
        }
    );

    it.each(['single', 'atomic'] as const)(
        'applies the eviction a partially committed %s command published with its history document',
        async (kind) => {
            const unsubscribe = subscribeReplayMetadataSync();
            createCrdtDoc('history-child');
            try {
                const child = createAutomergeStorage<{ bpm: number }>('history-child', 'historyTempo');
                const { oldest } = seedFullHistoryWithReplayableOldest();
                clearHandlerRegistry();
                registerHandlerMap({
                    setTempo: {
                        undoable: true,
                        requiresAbortCompensation: false,
                        describe: () => ({
                            label: 'Set tempo',
                            inverseAction: { type: 'setTempo', payload: { bpm: 120 } },
                        }),
                        execute: (action) => {
                            tempo.set({ bpm: action.payload.bpm });
                            child.set({ bpm: action.payload.bpm });
                        },
                    },
                });
                configureAutomergeStoragePort({
                    getDoc: (id) => getCrdtDoc<Record<string, unknown>>(id),
                    getSemanticMessage: () => undefined,
                    hasDoc: (id) => getCrdtDoc(id) !== undefined,
                    mutateDoc: ({ docId, changeFn }) => {
                        if (docId !== 'root') {
                            throw new Error('child document refused');
                        }
                        mutateCrdtDoc<Record<string, unknown>>({ id: docId, changeFn });
                    },
                });

                if (kind === 'single') {
                    await expect(executeAppAction({ type: 'setTempo', payload: { bpm: 128 } })).rejects.toThrow(
                        'Action committed but post-commit processing failed: setTempo'
                    );
                } else {
                    expect(
                        await executeAppActionBatch([
                            { type: 'setTempo', payload: { bpm: 128 } },
                            { type: 'setTempo', payload: { bpm: 132 } },
                        ])
                    ).toMatchObject({ status: 'ambiguous' });
                }

                // The history slot shares the root document's change, so the
                // committed root keeps the entry and the eviction it staged.
                const durable = getCrdtDoc<{ actionHistory: { entries: { id: string }[] } }>('root')?.actionHistory;
                expect(durable).toEqual(actionHistoryStore.value);
                expect(durable?.entries).toHaveLength(200);
                expect(durable?.entries.some((entry) => entry.id === oldest.id)).toBe(false);
                expect(hasActionReplayCapability(oldest.id)).toBe(false);
                expect(undoStore.value?.past).toEqual([]);
                for (const entry of durable?.entries.slice(kind === 'single' ? -1 : -2) ?? []) {
                    expect(entry.id).not.toMatch(/^seeded-/);
                    expect(getActionReplayStatus(entry.id)).toEqual({ status: 'unavailable' });
                }
            } finally {
                unsubscribe();
                removeCrdtDoc('history-child');
            }
        }
    );

    it('revokes the replay authority of an entry a committed command evicts', async () => {
        const unsubscribe = subscribeReplayMetadataSync();
        try {
            const { oldest } = seedFullHistoryWithReplayableOldest();

            await executeAppAction({ type: 'setTempo', payload: { bpm: 128 } });

            expect(actionHistoryStore.value?.entries).toHaveLength(200);
            expect(actionHistoryStore.value?.entries.some((entry) => entry.id === oldest.id)).toBe(false);
            expect(hasActionReplayCapability(oldest.id)).toBe(false);
        } finally {
            unsubscribe();
        }
    });

    it.each(['single', 'atomic'] as const)(
        'aborts partially staged %s metadata before publishing project or session history',
        async (kind) => {
            const entryIds: string[] = [];
            const record: typeof recordActionHistoryEntry = (entry) => {
                entryIds.push(entry.id);
                recordActionHistoryEntry(entry);
                throw new Error('metadata preparation failed');
            };
            setActionHistoryMetadataPort({
                ...metadataPort,
                record,
                recordBatch: (entries) => entries.flatMap(record),
            });
            if (kind === 'single') {
                await expect(executeAppAction({ type: 'setTempo', payload: { bpm: 128 } })).rejects.toThrow(
                    'metadata preparation failed'
                );
            } else {
                expect(
                    await executeAppActionBatch([
                        { type: 'setTempo', payload: { bpm: 128 } },
                        { type: 'setTempo', payload: { bpm: 132 } },
                    ])
                ).toMatchObject({ status: 'failed', reason: 'metadata preparation failed' });
            }
            expect(getCrdtDoc<{ historyTempo: { bpm: number } }>('root')?.historyTempo).toEqual({ bpm: 120 });
            expect(actionHistoryStore.value?.entries).toEqual([]);
            expect(undoStore.value?.past).toEqual([]);
            for (const id of entryIds) {
                expect(getActionReplayStatus(id)).toEqual({ status: 'unavailable' });
            }
        }
    );

    async function runSingleCommitExpectingCommittedError(onCommitted?: () => void): Promise<void> {
        await expect(
            executeAppAction({ type: 'setTempo', payload: { bpm: 128 } }, { onCommitted })
        ).rejects.toBeInstanceOf(AppActionCommittedError);
        expect(tempo.get()).toEqual({ bpm: 128 });
        expect(undoStore.value?.past).toHaveLength(1);
        expect(actionHistoryStore.value?.entries).toHaveLength(1);
    }

    async function runAtomicCommitExpectingObserverWarning(onCommitted?: () => void): Promise<void> {
        const result = await executeAppActionBatch(
            [
                { type: 'setTempo', payload: { bpm: 128 } },
                { type: 'setTempo', payload: { bpm: 132 } },
            ],
            { groupId: 'tempo-group', groupLabel: 'Tempo group', onCommitted }
        );
        expect(result).toMatchObject({
            status: 'committed-with-warning',
            warningDetails: [expect.objectContaining({ kind: 'observer' })],
        });
        expect(tempo.get()).toEqual({ bpm: 132 });
        expect(undoStore.value?.past).toHaveLength(2);
        expect(actionHistoryStore.value?.entries).toHaveLength(2);
    }

    const committedFailureRunners = {
        single: runSingleCommitExpectingCommittedError,
        atomic: runAtomicCommitExpectingObserverWarning,
    } as const;

    async function assertCommittedWithUndoAndReplay(
        kind: 'single' | 'atomic',
        onCommitted?: () => void
    ): Promise<void> {
        await committedFailureRunners[kind](onCommitted);

        const entries = actionHistoryStore.value?.entries ?? [];
        expect(entries.length).toBeGreaterThan(0);
        for (const entry of entries) {
            expect(getActionReplayStatus(entry.id)).toEqual({ status: 'ready' });
        }

        await undo();
        expect(tempo.get()).toEqual({ bpm: 120 });
    }

    type IntegrationObserverSnapshot = {
        readonly undoPastLength: number | undefined;
        readonly historyEntryIds: readonly string[];
        readonly replayStatuses: ReadonlyArray<ReturnType<typeof getActionReplayStatus>>;
    };

    function capturePublishedHistorySnapshot(): IntegrationObserverSnapshot {
        const historyEntries = actionHistoryStore.value?.entries ?? [];
        return {
            undoPastLength: undoStore.value?.past.length,
            historyEntryIds: historyEntries.map((entry) => entry.id),
            replayStatuses: historyEntries.map((entry) => getActionReplayStatus(entry.id)),
        };
    }

    function expectPublishedHistorySnapshot(
        snapshot: IntegrationObserverSnapshot | undefined,
        expectedCount: number
    ): void {
        expect(snapshot).toEqual({
            undoPastLength: expectedCount,
            historyEntryIds: Array.from({ length: expectedCount }, () => expect.any(String)),
            replayStatuses: Array.from({ length: expectedCount }, () => ({ status: 'ready' })),
        });
    }

    it.each(['single', 'atomic'] as const)(
        'publishes durable mutation, undo entry, replay capability, and real undo when onCommitted throws on %s commit',
        async (kind) => {
            const expectedCount = kind === 'single' ? 1 : 2;
            let onCommittedSnapshot: IntegrationObserverSnapshot | undefined;
            const macroSnapshots: IntegrationObserverSnapshot[] = [];
            macroStore.set({ macros: [], recording: true, currentRecording: [] });
            const setMacroSpy = vi.spyOn(macroStore, 'set').mockImplementation(() => {
                macroSnapshots.push(capturePublishedHistorySnapshot());
            });

            try {
                await assertCommittedWithUndoAndReplay(kind, () => {
                    onCommittedSnapshot = capturePublishedHistorySnapshot();
                    throw new Error('committed observer failed');
                });
            } finally {
                setMacroSpy.mockRestore();
                macroStore.set({ macros: [], recording: false, currentRecording: [] });
            }

            expectPublishedHistorySnapshot(onCommittedSnapshot, expectedCount);
            expect(macroSnapshots).toHaveLength(expectedCount);
            for (const macroSnapshot of macroSnapshots) {
                expectPublishedHistorySnapshot(macroSnapshot, expectedCount);
            }
        }
    );

    it.each(['single', 'atomic'] as const)(
        'publishes durable mutation, undo entry, replay capability, and real undo when macro recording throws on %s commit',
        async (kind) => {
            const expectedCount = kind === 'single' ? 1 : 2;
            let onCommittedSnapshot: IntegrationObserverSnapshot | undefined;
            const macroSnapshots: IntegrationObserverSnapshot[] = [];
            macroStore.set({ macros: [], recording: true, currentRecording: [] });
            const setMacroSpy = vi.spyOn(macroStore, 'set').mockImplementation(() => {
                macroSnapshots.push(capturePublishedHistorySnapshot());
                throw new Error('macro recording failed');
            });

            try {
                await assertCommittedWithUndoAndReplay(kind, () => {
                    onCommittedSnapshot = capturePublishedHistorySnapshot();
                });
            } finally {
                setMacroSpy.mockRestore();
                macroStore.set({ macros: [], recording: false, currentRecording: [] });
            }

            expectPublishedHistorySnapshot(onCommittedSnapshot, expectedCount);
            expect(macroSnapshots).toHaveLength(1);
            expectPublishedHistorySnapshot(macroSnapshots[0], expectedCount);
        }
    );
});
