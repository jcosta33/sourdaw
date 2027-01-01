import { describe, expect, it, vi } from 'vitest';

import { initAudioBufferCacheAccess } from '../initAudioBufferCacheAccess';

type TemporaryAsset = { assetId: string; status: 'live' | 'cleanup-pending' | 'released' };
type OwnershipCensus = { ids: readonly string[]; isCurrent: () => boolean };
type ReplayPreparation =
    | {
          status: 'ready';
          release: () => void;
          unloadedBufferIds: readonly string[];
          newlyMissingBufferIds: readonly string[];
      }
    | { status: 'refused'; reason: string };
type ReplayProvider = (entries: readonly unknown[], actions: readonly unknown[]) => Promise<ReplayPreparation>;

const registration = vi.hoisted(() => {
    const trackStore: { value: unknown } = { value: undefined };
    const agentRunStore: { value: { runs: { temporaryAssets: TemporaryAsset[] }[] } | undefined } = {
        value: undefined,
    };
    const committedLoopStore: { value: { slots: { audioBufferId: string }[] } | undefined } = {
        value: undefined,
    };
    const isProjectCurrent = (): boolean => true;
    const projectIdentity = { value: 'project-1' as string };
    const projectTransitionEpoch = {
        current: 0,
        authorityIsCurrent: true,
        captureEditAuthority: vi.fn(() => ({
            isCurrent: () => projectTransitionEpoch.authorityIsCurrent,
        })),
    };
    return {
        configureDurableOwnership: vi.fn<(provider: () => Promise<OwnershipCensus>) => void>(),
        configureLiveReferences: vi.fn<(reader: () => readonly string[]) => void>(),
        configureHistoryReferences: vi.fn<(reader: () => ReadonlySet<string>) => void>(),
        setReplayProvider: vi.fn<(provider: ReplayProvider | null) => void>(),
        prepareForReplay:
            vi.fn<
                (ids: readonly string[], options?: { readonly isCurrent?: () => boolean }) => Promise<ReplayPreparation>
            >(),
        reportMissingMedia: vi.fn<(bufferIds: readonly string[]) => void>(),
        isProjectCurrent,
        projectIdentity,
        projectTransitionEpoch,
        captureProjectIdentity: vi.fn(() => projectIdentity.value),
        collectDurableOwnedIds: vi.fn<() => Promise<OwnershipCensus>>(() =>
            Promise.resolve({ ids: ['saved-take'], isCurrent: isProjectCurrent })
        ),
        collectTrackStateIds: vi.fn<(value: unknown) => string[]>(() => ['referenced-take']),
        readUndoHistoryIds: vi.fn<() => ReadonlySet<string>>(() => new Set()),
        readUndoEntriesIds: vi.fn<(entries: readonly unknown[]) => ReadonlySet<string>>(() => new Set()),
        collectActionIds: vi.fn<(actions: unknown) => string[]>(() => []),
        trackStore,
        agentRunStore,
        committedLoopStore,
    };
});

vi.mock('#/modules/AiRuntime/stores', () => ({ agentRunStore: registration.agentRunStore }));
vi.mock('#/modules/Arrangement/stores', () => ({ trackStore: registration.trackStore }));
vi.mock('#/modules/Arrangement/useCases', () => ({
    collectAudioBufferIdFields: registration.collectActionIds,
    readUndoEntriesAudioBufferIds: registration.readUndoEntriesIds,
    readUndoHistoryAudioBufferIds: registration.readUndoHistoryIds,
}));
vi.mock('#/modules/AudioEngine/useCases', () => ({
    configureDurableAudioBufferOwnership: registration.configureDurableOwnership,
    configureHistoryAudioBufferReferences: registration.configureHistoryReferences,
    configureLiveAudioBufferReferences: registration.configureLiveReferences,
    prepareCachedAudioBuffersForReplay: registration.prepareForReplay,
}));
vi.mock('#/modules/Command/useCases', () => ({
    undoReplayPreparationPort: { setProvider: registration.setReplayProvider },
}));
vi.mock('#/modules/SessionLauncher/stores', () => ({
    committedLoopStationStore: registration.committedLoopStore,
}));
vi.mock('#/modules/CrdtDocument/useCases', () => ({
    captureProjectIdentity: registration.captureProjectIdentity,
}));
vi.mock('#/modules/Project/stores', () => ({
    projectTransitionEpoch: registration.projectTransitionEpoch,
}));
vi.mock('#/modules/Project/useCases', () => ({
    collectDurableOwnedAudioBufferIds: registration.collectDurableOwnedIds,
    collectTrackStateAudioBufferIds: registration.collectTrackStateIds,
    reportMissingMediaAfterReplay: registration.reportMissingMedia,
}));

function readRegistered<Value>(mock: { mock: { calls: Array<[Value | null]> }; mockClear: () => void }): Value {
    mock.mockClear();
    initAudioBufferCacheAccess();
    expect(mock.mock.calls).toHaveLength(1);
    const value = mock.mock.calls[0]?.[0];
    if (!value) {
        throw new Error('Expected a registration');
    }
    return value;
}

describe('initAudioBufferCacheAccess', () => {
    /**
     * AudioEngine's cache collectors must ask Project's persisted snapshots for
     * the durable owned-id set at collection time (#3777). The undo history owns
     * its buffers durably too (#6003): the cache evicts a history-only buffer once
     * it is stored, so a collector deleting that record would leave undo silent.
     */
    it('counts the undo history beside the persisted projects as durable owners', async () => {
        const provider = readRegistered(registration.configureDurableOwnership);
        registration.readUndoHistoryIds.mockReturnValueOnce(new Set(['deleted-take']));
        const census = await provider();
        expect(census.ids).toEqual(['saved-take', 'deleted-take']);
        expect(census.isCurrent).toBe(registration.isProjectCurrent);
    });

    /**
     * The runtime audio cache keeps resident every buffer the open arrangement
     * references, and only the composition root can hand it a reader over the
     * live track store. Dropping the registration, or reading anything but the
     * current track state, lets unrelated cache writes evict a session take.
     */
    it('wires the live audio buffer references to the current track state', () => {
        const reader = readRegistered(registration.configureLiveReferences);
        const trackState = { tracks: [] };
        registration.trackStore.value = trackState;
        expect(reader()).toEqual(['referenced-take']);
        expect(registration.collectTrackStateIds).toHaveBeenLastCalledWith(trackState);
    });

    /**
     * A clip deleted from the arrangement is still one undo away (#6003), but
     * the history has no cap: its ids reach the cache through the history
     * reader, which lets a durably stored buffer go, never through the live one.
     */
    it('hands the undo history to the history reader, not the live one', () => {
        const reader = readRegistered(registration.configureLiveReferences);
        registration.readUndoHistoryIds.mockReturnValue(new Set(['deleted-take']));
        try {
            expect(reader()).toEqual(['referenced-take']);
        } finally {
            registration.readUndoHistoryIds.mockReturnValue(new Set());
        }
        expect(readRegistered(registration.configureHistoryReferences)).toBe(registration.readUndoHistoryIds);
    });

    it('keeps committed Loop Station pads live while undo history stays on the history reader', () => {
        const reader = readRegistered(registration.configureLiveReferences);
        registration.committedLoopStore.value = { slots: [{ audioBufferId: 'committed-loop-take' }] };
        try {
            expect(reader()).toEqual(['referenced-take', 'committed-loop-take']);
        } finally {
            registration.committedLoopStore.value = undefined;
        }
        expect(readRegistered(registration.configureHistoryReferences)).toBe(registration.readUndoHistoryIds);
    });

    /**
     * Before an undo, redo or revert applies, the buffers it restores are put
     * back from storage and held until the replay settles; the provider must read
     * the ids of exactly the entries and actions the replay runs (a revert's
     * retained inverse outlives its undo entry) and return the cache's preparation.
     */
    it('prepares the buffers of the entries and actions a replay runs', async () => {
        const provider = readRegistered(registration.setReplayProvider);
        const entries = [{ id: 'entry-1' }];
        const preparation = {
            status: 'ready' as const,
            release: vi.fn(),
            unloadedBufferIds: [],
            newlyMissingBufferIds: [],
        };
        const actions = [{ type: 'addClip' }];
        registration.readUndoEntriesIds.mockReturnValueOnce(new Set(['deleted-take']));
        registration.collectActionIds.mockReturnValueOnce(['reverted-take']);
        registration.prepareForReplay.mockResolvedValueOnce(preparation);

        await expect(provider(entries, actions)).resolves.toBe(preparation);
        expect(registration.readUndoEntriesIds).toHaveBeenCalledExactlyOnceWith(entries);
        expect(registration.collectActionIds).toHaveBeenCalledExactlyOnceWith(actions);
        expect(registration.prepareForReplay).toHaveBeenCalledExactlyOnceWith(['deleted-take', 'reverted-take'], {
            isCurrent: expect.any(Function),
        });
    });

    it('invalidates the replay currency guard when project identity or transition epoch changes', async () => {
        const previousIdentity = registration.projectIdentity.value;
        const previousEpoch = registration.projectTransitionEpoch.current;
        const previousAuthorityIsCurrent = registration.projectTransitionEpoch.authorityIsCurrent;
        try {
            registration.projectIdentity.value = 'project-1';
            registration.projectTransitionEpoch.current = 1;
            registration.projectTransitionEpoch.authorityIsCurrent = true;
            registration.prepareForReplay.mockClear();

            const provider = readRegistered(registration.setReplayProvider);
            const preparation = {
                status: 'ready' as const,
                release: vi.fn(),
                unloadedBufferIds: [],
                newlyMissingBufferIds: [],
            };
            registration.readUndoEntriesIds.mockReturnValueOnce(new Set(['deleted-take']));
            registration.collectActionIds.mockReturnValueOnce([]);
            registration.prepareForReplay.mockResolvedValueOnce(preparation);

            await provider([{ id: 'entry-1' }], []);
            const capturedOptions = registration.prepareForReplay.mock.calls[0]?.[1];
            expect(capturedOptions?.isCurrent?.()).toBe(true);

            registration.projectIdentity.value = 'project-2';
            expect(capturedOptions?.isCurrent?.()).toBe(false);

            registration.projectIdentity.value = 'project-1';
            expect(capturedOptions?.isCurrent?.()).toBe(true);

            registration.projectTransitionEpoch.authorityIsCurrent = false;
            expect(capturedOptions?.isCurrent?.()).toBe(false);

            registration.projectTransitionEpoch.current = 0;
            registration.projectTransitionEpoch.authorityIsCurrent = true;
            registration.prepareForReplay.mockClear();
            registration.readUndoEntriesIds.mockReturnValueOnce(new Set(['deleted-take']));
            registration.collectActionIds.mockReturnValueOnce([]);
            registration.prepareForReplay.mockResolvedValueOnce(preparation);

            await provider([{ id: 'entry-2' }], []);
            const initialZeroEpochOptions = registration.prepareForReplay.mock.calls[0]?.[1];
            expect(initialZeroEpochOptions?.isCurrent?.()).toBe(true);

            registration.projectTransitionEpoch.current = 1;
            expect(initialZeroEpochOptions?.isCurrent?.()).toBe(false);
        } finally {
            registration.projectIdentity.value = previousIdentity;
            registration.projectTransitionEpoch.current = previousEpoch;
            registration.projectTransitionEpoch.authorityIsCurrent = previousAuthorityIsCurrent;
        }
    });

    it('releases the residency hold without reporting missing media when project identity changes before release', async () => {
        const previousIdentity = registration.projectIdentity.value;
        try {
            registration.projectIdentity.value = 'project-1';
            registration.reportMissingMedia.mockClear();
            const provider = readRegistered(registration.setReplayProvider);
            const release = vi.fn();
            registration.readUndoEntriesIds.mockReturnValueOnce(new Set(['lost-take']));
            registration.prepareForReplay.mockResolvedValueOnce({
                status: 'ready',
                release,
                unloadedBufferIds: ['lost-take'],
                newlyMissingBufferIds: ['lost-take'],
            });

            const preparation = await provider([{ id: 'entry-1' }], []);
            if (preparation.status !== 'ready') {
                throw new Error('Expected a ready preparation');
            }

            registration.projectIdentity.value = 'project-2';
            preparation.release();

            expect(release).toHaveBeenCalledTimes(1);
            expect(registration.reportMissingMedia).not.toHaveBeenCalled();
        } finally {
            registration.projectIdentity.value = previousIdentity;
        }
    });

    /**
     * A buffer storage no longer holds stays unloaded and the replay applies
     * anyway; once it settles (the release), Project rescans so the clip it
     * brought back is listed as missing media, after the cache's own release,
     * and warns only about the buffers that were not already missing.
     */
    it('reports the buffers a replay left unloaded to Project once it settles', async () => {
        const provider = readRegistered(registration.setReplayProvider);
        const order: string[] = [];
        const release = vi.fn(() => order.push('release'));
        registration.reportMissingMedia.mockImplementationOnce(() => order.push('report'));
        registration.readUndoEntriesIds.mockReturnValueOnce(new Set(['lost-take', 'offline-take']));
        registration.prepareForReplay.mockResolvedValueOnce({
            status: 'ready',
            release,
            unloadedBufferIds: ['lost-take', 'offline-take'],
            newlyMissingBufferIds: ['lost-take'],
        });

        const preparation = await provider([{ id: 'entry-1' }], []);
        if (preparation.status !== 'ready') {
            throw new Error('Expected a ready preparation');
        }
        expect(registration.reportMissingMedia).not.toHaveBeenCalled();

        preparation.release();
        expect(order).toEqual(['release', 'report']);
        expect(registration.reportMissingMedia).toHaveBeenCalledExactlyOnceWith(['lost-take']);
    });

    /**
     * A prepared stem import decodes into the cache long before the confirmed
     * import places its clips; the run's live temporary assets are what own it
     * until then, and a released asset owns nothing.
     */
    it('keeps an agent run’s unreleased temporary assets resident', () => {
        const reader = readRegistered(registration.configureLiveReferences);
        registration.agentRunStore.value = {
            runs: [
                {
                    temporaryAssets: [
                        { assetId: 'prepared-stem', status: 'live' },
                        { assetId: 'stem-cleanup-pending', status: 'cleanup-pending' },
                        { assetId: 'placed-stem', status: 'released' },
                    ],
                },
            ],
        };
        try {
            expect(reader()).toEqual(['referenced-take', 'prepared-stem', 'stem-cleanup-pending']);
        } finally {
            registration.agentRunStore.value = undefined;
        }
    });
});
