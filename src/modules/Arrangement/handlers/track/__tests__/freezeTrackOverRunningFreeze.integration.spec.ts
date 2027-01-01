import * as Automerge from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { createEventBus } from '#/infra/events/createEventBus';
import { logger } from '#/infra/logger/appLogger';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { clearHandlerRegistry, macroStore, registerHandlerMap, undoStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    redo,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    undo,
} from '#/modules/Command/useCases';
import { actionHistoryStore } from '#/modules/CrdtDocument/stores';
import {
    clearActionHistory,
    createCrdtDoc,
    getCrdtDoc,
    markActionHistoryEntryReverted,
    projectCrdtToStores,
    recordActionHistoryEntry,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    replaceCrdtDocInLineage,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';
import { defaultTransportState, recordingStartStore, transportStore } from '#/modules/Transport/stores';
import {
    setNotificationEventBus,
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
} from '#/utils/Notification/notificationEventBus';

import { TrackDummy } from '../../../__tests__/TrackDummy';
import { type Track } from '../../../models/Track';
import { updateTrack } from '../../../repositories/track/updateTrack';
import { trackStore } from '../../../stores/trackStore';
import { CHANGED_DURING_FREEZE } from '../../../useCases/freezeBounce/freezeChangedMessage';
import { captureFreezeStateSnapshot } from '../../../useCases/freezeBounce/freezeStateSnapshot';
import { activeFreezeTasks } from '../../../useCases/freezeBounce/freezeTrack';
import { FREEZE_REFUSED_WHILE_RECORDING_MESSAGE } from '../../../useCases/freezeBounce/isFreezeRefusedWhileRecording';
import { type renderTrackOffline } from '../../../useCases/freezeBounce/renderOffline';
import { settledBeforeFreeze } from '../../../useCases/freezeBounce/settledBeforeFreeze';
import { getArrangementHandlers } from '../../../useCases/getArrangementHandlers';

beforeEach(() => {
    fillActionDispatchRegisteredPorts();
});

const render = vi.hoisted(() => vi.fn<typeof renderTrackOffline>());
vi.mock('../../../useCases/freezeBounce/renderOffline', () => ({ renderTrackOffline: render }));

function buffer(value: number): AudioBuffer {
    const samples = new Float32Array(128).fill(value);
    return {
        duration: samples.length / 48000,
        length: samples.length,
        numberOfChannels: 1,
        sampleRate: 48000,
        getChannelData: () => samples,
        copyFromChannel: (destination) => {
            destination.set(samples.subarray(0, destination.length));
        },
        copyToChannel: (source) => {
            samples.set(source.subarray(0, samples.length));
        },
    };
}

function projectedTrack(): Track {
    const track = trackStore.value?.tracks[0];
    if (!track) {
        throw new Error('Expected the seeded track projection');
    }
    return track;
}

function rawTrack(): Track {
    const track = getCrdtDoc<{ tracks: { tracks: Track[] } }>('root')?.tracks.tracks[0];
    if (!track) {
        throw new Error('Expected the seeded raw track');
    }
    return track;
}

function rawTrackById(id: string): Track {
    const track = getCrdtDoc<{ tracks: { tracks: Track[] } }>('root')?.tracks.tracks.find(
        (candidate) => candidate.id === id
    );
    if (!track) {
        throw new Error(`Expected raw track ${id}`);
    }
    return track;
}

function projectedTrackById(id: string): Track {
    const track = trackStore.value?.tracks.find((candidate) => candidate.id === id);
    if (!track) {
        throw new Error(`Expected projected track ${id}`);
    }
    return track;
}

function freeze(): Promise<void> {
    return executeAppAction({ type: 'freezeTrack', payload: { trackId: 'freeze-track' } });
}

type RootDocument = { tracks: { tracks: Track[] } };

function rootDocument() {
    const current = getCrdtDoc<RootDocument>('root');
    if (!current) {
        throw new Error('Expected the root document');
    }
    return current;
}

// A collaborator's change reaching this client: merged into the local document as the sync route does,
// then projected to the stores. It runs no local action, so nothing cancels a running freeze.
function applyInboundChange(change: (tracks: Track[]) => void): void {
    const current = rootDocument();
    const peer = Automerge.change(Automerge.clone(current), (draft) => {
        change(draft.tracks.tracks);
    });
    replaceCrdtDocInLineage({ id: 'root', doc: Automerge.merge(Automerge.clone(current), peer) });
    projectCrdtToStores();
}

function inboundTrack(tracks: Track[], id: string): Track {
    const track = tracks.find((candidate) => candidate.id === id);
    if (!track) {
        throw new Error(`Expected inbound track ${id}`);
    }
    return track;
}

function seedTracks(tracks: Track[]): void {
    trackStore.set({ tracks, selectedTrackId: tracks[0]?.id ?? null, ghostClips: [] });
    flushAutomergeStorageWrites();
}

const STALE_TAKE = {
    frozen: true,
    frozenBufferId: 'old-take',
    freezeState: {
        status: 'stale',
        freezeId: 'old-freeze',
        frozenBufferId: 'old-take',
        sourceContentHash: 'old-hash',
        compensationSeconds: 0.02,
    },
} satisfies Partial<Track>;

function seedStaleTrack(): void {
    seedTracks([
        TrackDummy.create({ id: 'freeze-track', ...STALE_TAKE }),
        TrackDummy.create({ id: 'other-track', name: 'Other' }),
    ]);
}

function seedTrack(track: Track): void {
    trackStore.set({ tracks: [track], selectedTrackId: track.id, ghostClips: [] });
    flushAutomergeStorageWrites();
}

// The first render stays open until released; every later render resolves at once, so the second freeze
// supersedes the first and commits while the first is still rendering.
function holdFirstRender() {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<AudioBuffer | null>();
    render.mockImplementationOnce(() => {
        entered.resolve();
        return release.promise;
    });
    render.mockResolvedValue(buffer(0.5));
    return { entered: entered.promise, release: () => release.resolve(buffer(0.25)) };
}

async function freezeOverRunningFreeze(): Promise<void> {
    const first = holdFirstRender();
    const running = freeze();
    await first.entered;
    expect(projectedTrack().freezeState.status).toBe('freezing');
    await freeze();
    expect(projectedTrack().freezeState.status).toBe('frozen');
    first.release();
    await running;
}

describe('freezeTrack started over a running freeze', () => {
    let notices: NotifyPayload[] = [];

    beforeEach(() => {
        const bus = createEventBus<{
            'ui.notify': NotifyPayload;
            'ui.confirm': ConfirmPayload;
            'ui.prompt': PromptPayload;
        }>();
        notices = [];
        bus.on('ui.notify', (payload) => {
            notices.push(payload);
        });
        setNotificationEventBus(bus);
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('Freeze over running freeze');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        setActionHistoryMetadataPort({
            record: recordActionHistoryEntry,
            markReverted: markActionHistoryEntryReverted,
            clear: clearActionHistory,
        });
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        activeFreezeTasks.clear();
        settledBeforeFreeze.clear();
        actionHistoryStore.set({ entries: [] });
        macroStore.set({ macros: [], recording: true, currentRecording: [] });
        projectStore.set({ ...defaultProjectStoreState, createdAt: 100, updatedAt: 100, loading: false });
        seedTrack(TrackDummy.create({ id: 'freeze-track' }));
        render.mockReset();
        vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    });

    afterEach(() => {
        vi.restoreAllMocks();
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        setActionHistoryMetadataPort({
            record: () => [],
            markReverted: () => ({ status: 'unavailable' }),
            clear: () => undefined,
        });
        clearHandlerRegistry();
        activeFreezeTasks.clear();
        settledBeforeFreeze.clear();
        transportStore.set(defaultTransportState);
        recordingStartStore.set(false);
    });

    it('undoes a plain freeze to unfrozen and redoes it to the rendered take', async () => {
        render.mockResolvedValue(buffer(0.5));
        await freeze();
        const produced = captureFreezeStateSnapshot(rawTrack());
        expect(produced.freezeState.status).toBe('frozen');
        await undo();
        expect(rawTrack().freezeState.status).toBe('unfrozen');
        expect(rawTrack().frozen).toBe(false);
        await redo();
        expect(captureFreezeStateSnapshot(rawTrack())).toEqual(produced);
    });

    it('undoes to unfrozen, never freezing, when the first freeze of a fresh track was still running', async () => {
        await freezeOverRunningFreeze();
        expect(undoStore.value?.past).toHaveLength(1);
        const produced = captureFreezeStateSnapshot(rawTrack());
        expect(produced.freezeState.status).toBe('frozen');
        await undo();
        for (const track of [rawTrack(), projectedTrack()]) {
            expect(track.freezeState.status).toBe('unfrozen');
            expect(track.frozen).toBe(false);
        }
        await redo();
        expect(captureFreezeStateSnapshot(rawTrack())).toEqual(produced);
    });

    it('undoes to the carried stale take when a refresh was still running', async () => {
        const prior = TrackDummy.create({
            id: 'freeze-track',
            frozen: true,
            frozenBufferId: 'old-take',
            freezeState: {
                status: 'stale',
                freezeId: 'old-freeze',
                frozenBufferId: 'old-take',
                sourceContentHash: 'old-hash',
                compensationSeconds: 0.02,
            },
        });
        seedTrack(prior);
        await freezeOverRunningFreeze();
        await undo();
        for (const track of [rawTrack(), projectedTrack()]) {
            expect(track.frozen).toBe(true);
            expect(track.frozenBufferId).toBe('old-take');
            expect(track.freezeState).toEqual(prior.freezeState);
        }
    });

    it('undoes to the exact error prior when a freeze over a running freeze of an errored track commits', async () => {
        const prior = TrackDummy.create({
            id: 'freeze-track',
            freezeState: { status: 'error', errorMessage: 'Render failed: out of memory' },
        });
        seedTrack(prior);
        await freezeOverRunningFreeze();
        await undo();
        for (const track of [rawTrack(), projectedTrack()]) {
            expect(track.frozen).toBe(false);
            expect(track.freezeState).toEqual({ status: 'error', errorMessage: 'Render failed: out of memory' });
        }
    });

    it('undoes to unfrozen when the track arrives freezing from a collaborator with no local freeze running', async () => {
        seedTrack(
            TrackDummy.create({
                id: 'freeze-track',
                freezeState: { status: 'freezing', freezeId: 'remote-freeze', renderProgress: 0.4 },
            })
        );
        expect(settledBeforeFreeze.has('freeze-track')).toBe(false);
        render.mockResolvedValue(buffer(0.5));
        await freeze();
        expect(projectedTrack().freezeState.status).toBe('frozen');
        await undo();
        for (const track of [rawTrack(), projectedTrack()]) {
            expect(track.frozen).toBe(false);
            expect(track.freezeState).toEqual({ status: 'unfrozen' });
        }
    });

    it('undoes to the stale take when the collaborator freezing the track carried a take', async () => {
        seedTrack(
            TrackDummy.create({
                id: 'freeze-track',
                frozen: true,
                frozenBufferId: 'old-take',
                freezeState: {
                    status: 'freezing',
                    freezeId: 'remote-freeze',
                    frozenBufferId: 'old-take',
                    renderProgress: 0.4,
                },
            })
        );
        render.mockResolvedValue(buffer(0.5));
        await freeze();
        await undo();
        for (const track of [rawTrack(), projectedTrack()]) {
            expect(track.frozen).toBe(true);
            expect(track.frozenBufferId).toBe('old-take');
            expect(track.freezeState).toEqual({
                status: 'stale',
                freezeId: 'remote-freeze',
                frozenBufferId: 'old-take',
            });
        }
    });

    it('keeps a track unfrozen when its render finishes after an unfreeze, committing and caching no take', async () => {
        const first = holdFirstRender();
        const running = freeze();
        await first.entered;
        await executeAppAction({ type: 'unfreezeTrack', payload: { trackId: 'freeze-track' } });
        expect(activeFreezeTasks.has('freeze-track')).toBe(false);
        expect(settledBeforeFreeze.has('freeze-track')).toBe(false);
        first.release();
        await running;
        for (const track of [rawTrack(), projectedTrack()]) {
            expect(track.freezeState).toEqual({ status: 'unfrozen' });
            expect(track.frozen).toBe(false);
            expect(track.frozenBufferId).toBeUndefined();
        }
        expect(render.mock.calls[0]?.[3]?.abortSignal?.aborted).toBe(true);
    });

    // Not a sync: these write the store directly. They pin the commit guard against any departure from
    // the freezing state, whatever route wrote it.
    const unfrozenInStore: Pick<Track, 'frozen' | 'frozenBufferId' | 'freezeState'> = {
        frozen: false,
        freezeState: { status: 'unfrozen' },
    };
    const refrozenInStore: Pick<Track, 'frozen' | 'frozenBufferId' | 'freezeState'> = {
        frozen: true,
        frozenBufferId: 'remote-take',
        freezeState: { status: 'frozen', freezeId: 'remote-freeze', frozenBufferId: 'remote-take' },
    };
    const failedInStore: Pick<Track, 'frozen' | 'frozenBufferId' | 'freezeState'> = {
        frozen: false,
        freezeState: { status: 'error', errorMessage: 'remote failure' },
    };
    it.each([
        { name: 'an unfreeze', written: unfrozenInStore },
        { name: 'a different freeze take', written: refrozenInStore },
        { name: 'a failure', written: failedInStore },
    ])('keeps a store write of $name when the local render finishes after it', async ({ written }) => {
        seedStaleTrack();
        const first = holdFirstRender();
        const running = freeze();
        await first.entered;
        expect(projectedTrack().freezeState.status).toBe('freezing');
        updateTrack('freeze-track', ({ frozenBufferId: _carried, ...time }) => ({ ...time, ...written }));
        flushAutomergeStorageWrites();
        expect(activeFreezeTasks.has('freeze-track')).toBe(true);
        first.release();
        await running;
        for (const track of [rawTrack(), projectedTrack()]) {
            expect(track.freezeState).toEqual(written.freezeState);
            expect(track.frozen).toBe(written.frozen);
            expect(track.frozenBufferId).toBe(written.frozenBufferId);
        }
        expect(activeFreezeTasks.has('freeze-track')).toBe(false);
        expect(settledBeforeFreeze.has('freeze-track')).toBe(false);
    });

    it('reports the recording refusal, not a silent exit, when a recording starts as the freezing state is overwritten', async () => {
        seedTrack(TrackDummy.create({ id: 'freeze-track', armed: true, ...STALE_TAKE }));
        const first = holdFirstRender();
        const running = freeze();
        await first.entered;
        updateTrack('freeze-track', ({ frozenBufferId: _carried, ...time }) => ({ ...time, ...unfrozenInStore }));
        flushAutomergeStorageWrites();
        recordingStartStore.set(true);
        first.release();
        await running;
        expect(notices).toEqual([{ message: FREEZE_REFUSED_WHILE_RECORDING_MESSAGE, level: 'warning' }]);
        for (const track of [rawTrack(), projectedTrack()]) {
            expect(track.freezeState).toEqual({ status: 'unfrozen' });
            expect(track.frozen).toBe(false);
            expect(track.frozenBufferId).toBeUndefined();
        }
    });

    it('still commits a render whose progress ticked while the track stayed freezing', async () => {
        const first = holdFirstRender();
        const running = freeze();
        await first.entered;
        render.mock.calls[0]?.[3]?.onProgress?.(0.5);
        expect(projectedTrack().freezeState.renderProgress).toBe(0.5);
        first.release();
        await running;
        expect(projectedTrack().freezeState.status).toBe('frozen');
        expect(projectedTrack().frozenBufferId).toBeDefined();
    });

    describe('with a collaborator change arriving while the render runs', () => {
        beforeEach(() => {
            registerProjectSlotProjections();
        });

        it('commits the take after an inbound edit to another track', async () => {
            seedStaleTrack();
            const first = holdFirstRender();
            const running = freeze();
            await first.entered;
            applyInboundChange((tracks) => {
                inboundTrack(tracks, 'other-track').name = 'Renamed by a collaborator';
            });
            expect(projectedTrack().freezeState.status).toBe('freezing');
            first.release();
            await running;
            for (const track of [rawTrack(), projectedTrack()]) {
                expect(track.freezeState.status).toBe('frozen');
                expect(track.frozenBufferId).toBeDefined();
                expect(track.frozenBufferId).not.toBe('old-take');
            }
            expect(trackStore.value?.tracks[1]?.name).toBe('Renamed by a collaborator');
        });

        it('refuses the take after an inbound edit to a track that sends into it', async () => {
            seedTracks([
                TrackDummy.create({ id: 'freeze-track', ...STALE_TAKE }),
                TrackDummy.create({
                    id: 'source-track',
                    sends: [{ busId: 'freeze-track', level: 0.8, preFader: false }],
                }),
            ]);
            const first = holdFirstRender();
            const running = freeze();
            await first.entered;
            applyInboundChange((tracks) => {
                inboundTrack(tracks, 'source-track').sends = [{ busId: 'freeze-track', level: 0.2, preFader: false }];
            });
            expect(projectedTrack().freezeState.status).toBe('freezing');
            first.release();
            await running;
            for (const track of [rawTrack(), projectedTrack()]) {
                expect(track.freezeState.status).toBe('stale');
                expect(track.frozenBufferId).toBe('old-take');
            }
            expect(notices.map((notice) => notice.message).join('\n')).toContain(CHANGED_DURING_FREEZE);
        });

        it.each([
            {
                name: 'deletes the track above it',
                change: (tracks: Track[]) => {
                    tracks.splice(0, 1);
                },
            },
            {
                name: 'moves it to the top',
                change: (tracks: Track[]) => {
                    // A collaborator's move writes the row anew from the settled values it holds.
                    tracks.splice(1, 1);
                    tracks.unshift(TrackDummy.create({ id: 'freeze-track', ...STALE_TAKE }));
                },
            },
        ])('commits the take after a collaborator $name', async ({ change }) => {
            seedTracks([
                TrackDummy.create({ id: 'above', name: 'Above' }),
                TrackDummy.create({ id: 'freeze-track', ...STALE_TAKE }),
            ]);
            const first = holdFirstRender();
            const running = freeze();
            await first.entered;
            applyInboundChange(change);
            first.release();
            await running;
            for (const track of [rawTrackById('freeze-track'), projectedTrackById('freeze-track')]) {
                expect(track.freezeState.status).toBe('frozen');
                expect(track.frozenBufferId).not.toBe('old-take');
            }
        });

        it('commits the take after a local move of the freezing track', async () => {
            seedTracks([
                TrackDummy.create({ id: 'above', name: 'Above' }),
                TrackDummy.create({ id: 'freeze-track', ...STALE_TAKE }),
            ]);
            const first = holdFirstRender();
            const running = freeze();
            await first.entered;
            await executeAppAction({ type: 'reorderTrack', payload: { trackId: 'freeze-track', newIndex: 0 } });
            expect(trackStore.value?.tracks.map((track) => track.id)).toEqual(['freeze-track', 'above']);
            first.release();
            await running;
            for (const track of [rawTrackById('freeze-track'), projectedTrackById('freeze-track')]) {
                expect(track.freezeState.status).toBe('frozen');
                expect(track.frozenBufferId).not.toBe('old-take');
            }
        });

        it('commits the take after a local rename of another track', async () => {
            seedStaleTrack();
            const first = holdFirstRender();
            const running = freeze();
            await first.entered;
            await executeAppAction({ type: 'renameTrack', payload: { trackId: 'other-track', name: 'Renamed here' } });
            first.release();
            await running;
            for (const track of [rawTrack(), projectedTrack()]) {
                expect(track.freezeState.status).toBe('frozen');
                expect(track.frozenBufferId).not.toBe('old-take');
            }
        });

        it("keeps a collaborator's unfreeze that arrives with a delete of the track above, committing no take", async () => {
            seedTracks([TrackDummy.create({ id: 'above', name: 'Above' }), TrackDummy.create({ id: 'freeze-track' })]);
            const first = holdFirstRender();
            const running = freeze();
            await first.entered;
            applyInboundChange((tracks) => {
                const track = inboundTrack(tracks, 'freeze-track');
                track.frozen = false;
                delete track.frozenBufferId;
                track.freezeState = { status: 'unfrozen' };
                tracks.splice(0, 1);
            });
            first.release();
            await running;
            for (const track of [rawTrackById('freeze-track'), projectedTrackById('freeze-track')]) {
                expect(track.freezeState).toEqual({ status: 'unfrozen' });
                expect(track.frozenBufferId).toBeUndefined();
            }
        });

        it("keeps a collaborator's unfreeze that lands after a local move and a progress tick, committing no take", async () => {
            seedTracks([TrackDummy.create({ id: 'above', name: 'Above' }), TrackDummy.create({ id: 'freeze-track' })]);
            const first = holdFirstRender();
            const running = freeze();
            await first.entered;
            await executeAppAction({ type: 'reorderTrack', payload: { trackId: 'freeze-track', newIndex: 0 } });
            render.mock.calls[0]?.[3]?.onProgress?.(0.5);
            applyInboundChange((tracks) => {
                const track = inboundTrack(tracks, 'freeze-track');
                track.frozen = false;
                delete track.frozenBufferId;
                track.freezeState = { status: 'unfrozen' };
            });
            first.release();
            await running;
            for (const track of [rawTrackById('freeze-track'), projectedTrackById('freeze-track')]) {
                expect(track.freezeState).toEqual({ status: 'unfrozen' });
                expect(track.frozenBufferId).toBeUndefined();
            }
        });

        it('commits no take after the document is rolled back to before the freeze started', async () => {
            const beforeFreeze = Automerge.getHeads(rootDocument());
            seedTracks([TrackDummy.create({ id: 'freeze-track' }), TrackDummy.create({ id: 'other-track' })]);
            const first = holdFirstRender();
            const running = freeze();
            await first.entered;
            replaceCrdtDocInLineage({
                id: 'root',
                doc: Automerge.clone(Automerge.view(rootDocument(), beforeFreeze)),
            });
            projectCrdtToStores();
            first.release();
            await running;
            for (const track of [rawTrack(), projectedTrack()]) {
                expect(track.freezeState.status).not.toBe('frozen');
                expect(track.frozenBufferId).toBeUndefined();
            }
        });

        it('commits no take after a rollback whose document still holds a collaborator freezing the track', async () => {
            const beforeFreeze = Automerge.getHeads(rootDocument());
            seedTracks([TrackDummy.create({ id: 'freeze-track' }), TrackDummy.create({ id: 'other-track' })]);
            const first = holdFirstRender();
            const running = freeze();
            await first.entered;
            // The rolled-back history lacks the heads the task holds, yet its own change leaves the track freezing.
            const rolledBack = Automerge.change(
                Automerge.clone(Automerge.view(rootDocument(), beforeFreeze)),
                (draft) => {
                    inboundTrack(draft.tracks.tracks, 'freeze-track').freezeState = {
                        status: 'freezing',
                        freezeId: 'peer-freeze',
                        renderProgress: 0,
                    };
                }
            );
            replaceCrdtDocInLineage({ id: 'root', doc: rolledBack });
            projectCrdtToStores();
            expect(projectedTrack().freezeState.status).toBe('freezing');
            first.release();
            await running;
            for (const track of [rawTrack(), projectedTrack()]) {
                expect(track.freezeState.status).not.toBe('frozen');
                expect(track.frozenBufferId).toBeUndefined();
            }
        });

        it("commits the take after a collaborator writes another track's freeze fields", async () => {
            seedStaleTrack();
            const first = holdFirstRender();
            const running = freeze();
            await first.entered;
            applyInboundChange((tracks) => {
                const other = inboundTrack(tracks, 'other-track');
                other.freezeState = { status: 'error', errorMessage: 'remote failure' };
            });
            render.mock.calls[0]?.[3]?.onProgress?.(0.5);
            expect(projectedTrack().freezeState.renderProgress).toBe(0.5);
            first.release();
            await running;
            for (const track of [rawTrack(), projectedTrack()]) {
                expect(track.freezeState.status).toBe('frozen');
                expect(track.frozenBufferId).not.toBe('old-take');
            }
            expect(rawTrackById('other-track').freezeState).toEqual({
                status: 'error',
                errorMessage: 'remote failure',
            });
        });

        it('commits the take after an inbound edit to another field of the same track', async () => {
            seedStaleTrack();
            const first = holdFirstRender();
            const running = freeze();
            await first.entered;
            applyInboundChange((tracks) => {
                inboundTrack(tracks, 'freeze-track').name = 'Renamed by a collaborator';
            });
            first.release();
            await running;
            for (const track of [rawTrack(), projectedTrack()]) {
                expect(track.freezeState.status).toBe('frozen');
                expect(track.frozenBufferId).not.toBe('old-take');
                expect(track.name).toBe('Renamed by a collaborator');
            }
        });

        it('commits the take when a collaborator starts its own freeze of the same track while the render runs', async () => {
            const first = holdFirstRender();
            const running = freeze();
            await first.entered;
            applyInboundChange((tracks) => {
                inboundTrack(tracks, 'freeze-track').freezeState = {
                    status: 'freezing',
                    freezeId: 'peer-freeze',
                    renderProgress: 0,
                };
            });
            first.release();
            await running;
            for (const track of [rawTrack(), projectedTrack()]) {
                expect(track.freezeState.status).toBe('frozen');
                expect(track.frozen).toBe(true);
            }
            expect(activeFreezeTasks.has('freeze-track')).toBe(false);
        });

        it("keeps the collaborator's unfreeze that follows its own freeze of the same track, committing no take", async () => {
            const first = holdFirstRender();
            const running = freeze();
            await first.entered;
            applyInboundChange((tracks) => {
                inboundTrack(tracks, 'freeze-track').freezeState = {
                    status: 'freezing',
                    freezeId: 'peer-freeze',
                    renderProgress: 0,
                };
            });
            applyInboundChange((tracks) => {
                inboundTrack(tracks, 'freeze-track').freezeState = { status: 'unfrozen' };
            });
            first.release();
            await running;
            for (const track of [rawTrack(), projectedTrack()]) {
                expect(track.freezeState).toEqual({ status: 'unfrozen' });
                expect(track.frozen).toBe(false);
                expect(track.frozenBufferId).toBeUndefined();
            }
        });

        it("keeps the collaborator's frozen take that follows its own freeze of the same track, as main does", async () => {
            const first = holdFirstRender();
            const running = freeze();
            await first.entered;
            applyInboundChange((tracks) => {
                inboundTrack(tracks, 'freeze-track').freezeState = {
                    status: 'freezing',
                    freezeId: 'peer-freeze',
                    renderProgress: 0,
                };
            });
            applyInboundChange((tracks) => {
                const track = inboundTrack(tracks, 'freeze-track');
                track.frozen = true;
                track.frozenBufferId = 'peer-take';
                track.freezeState = { status: 'frozen', freezeId: 'peer-freeze', frozenBufferId: 'peer-take' };
            });
            first.release();
            await running;
            for (const track of [rawTrack(), projectedTrack()]) {
                expect(track.freezeState).toEqual({
                    status: 'frozen',
                    freezeId: 'peer-freeze',
                    frozenBufferId: 'peer-take',
                });
                expect(track.frozenBufferId).toBe('peer-take');
            }
        });

        it.each([
            {
                name: 'an unfreeze',
                change: (track: Track) => {
                    track.frozen = false;
                    delete track.frozenBufferId;
                    track.freezeState = { status: 'unfrozen' };
                },
                expected: { frozen: false, freezeState: { status: 'unfrozen' } },
            },
            {
                name: 'a failure',
                change: (track: Track) => {
                    track.freezeState = { status: 'error', errorMessage: 'remote failure' };
                },
                expected: {
                    frozen: true,
                    frozenBufferId: 'old-take',
                    freezeState: { status: 'error', errorMessage: 'remote failure' },
                },
            },
        ])("keeps the collaborator's $name and commits no take", async ({ change, expected }) => {
            seedStaleTrack();
            const first = holdFirstRender();
            const running = freeze();
            await first.entered;
            applyInboundChange((tracks) => {
                change(inboundTrack(tracks, 'freeze-track'));
            });
            first.release();
            await running;
            for (const track of [rawTrack(), projectedTrack()]) {
                expect(track.freezeState).toEqual(expected.freezeState);
                expect(track.frozen).toBe(expected.frozen);
                expect(track.frozenBufferId).toBe(expected.frozenBufferId);
            }
            expect(activeFreezeTasks.has('freeze-track')).toBe(false);
            expect(settledBeforeFreeze.has('freeze-track')).toBe(false);
        });

        it('keeps the collaborator unfreeze of a track that was unfrozen before the freeze, committing no take', async () => {
            const first = holdFirstRender();
            const running = freeze();
            await first.entered;
            applyInboundChange((tracks) => {
                const track = inboundTrack(tracks, 'freeze-track');
                track.frozen = false;
                delete track.frozenBufferId;
                track.freezeState = { status: 'unfrozen' };
            });
            first.release();
            await running;
            for (const track of [rawTrack(), projectedTrack()]) {
                expect(track.freezeState).toEqual({ status: 'unfrozen' });
                expect(track.frozen).toBe(false);
                expect(track.frozenBufferId).toBeUndefined();
            }
            expect(activeFreezeTasks.has('freeze-track')).toBe(false);
        });

        it("writes no render progress over a collaborator's unfreeze of a track that was unfrozen before the freeze", async () => {
            const first = holdFirstRender();
            const running = freeze();
            await first.entered;
            applyInboundChange((tracks) => {
                const track = inboundTrack(tracks, 'freeze-track');
                track.frozen = false;
                delete track.frozenBufferId;
                track.freezeState = { status: 'unfrozen' };
            });
            render.mock.calls[0]?.[3]?.onProgress?.(0.7);
            // The store still holds the freeze's own uncommitted freezing write, which the rebase keeps
            // because the collaborator's value equals the one that write started from; the tick must not land.
            expect(projectedTrack().freezeState.renderProgress).toBe(0);
            first.release();
            await running;
            for (const track of [rawTrack(), projectedTrack()]) {
                expect(track.freezeState).toEqual({ status: 'unfrozen' });
            }
        });

        it("writes no render progress over the collaborator's state after it departs from freezing", async () => {
            seedStaleTrack();
            const first = holdFirstRender();
            const running = freeze();
            await first.entered;
            applyInboundChange((tracks) => {
                const track = inboundTrack(tracks, 'freeze-track');
                track.frozen = false;
                delete track.frozenBufferId;
                track.freezeState = { status: 'unfrozen' };
            });
            render.mock.calls[0]?.[3]?.onProgress?.(0.7);
            expect(projectedTrack().freezeState).toEqual({ status: 'unfrozen' });
            first.release();
            await running;
        });
    });

    it('unfreezes a committed frozen track as before, with nothing running', async () => {
        render.mockResolvedValue(buffer(0.5));
        await freeze();
        expect(projectedTrack().freezeState.status).toBe('frozen');
        await executeAppAction({ type: 'unfreezeTrack', payload: { trackId: 'freeze-track' } });
        for (const track of [rawTrack(), projectedTrack()]) {
            expect(track.freezeState).toEqual({ status: 'unfrozen' });
            expect(track.frozen).toBe(false);
        }
    });

    it('settles a track left freezing when the batch holding its unfreeze is rolled back', async () => {
        const first = holdFirstRender();
        const running = freeze();
        await first.entered;
        await expect(
            executeAppAction(
                { type: 'unfreezeTrack', payload: { trackId: 'freeze-track' } },
                { shouldCommit: () => false }
            )
        ).rejects.toThrow();
        // The abort is not transactional: the rollback puts the document back to freezing with no task.
        expect(projectedTrack().freezeState.status).toBe('freezing');
        expect(activeFreezeTasks.has('freeze-track')).toBe(false);
        first.release();
        await running;
        for (const track of [rawTrack(), projectedTrack()]) {
            expect(track.freezeState).toEqual({ status: 'unfrozen' });
        }
    });

    it('undoes an unfreeze issued while a freeze renders to unfrozen, never freezing', async () => {
        const first = holdFirstRender();
        const running = freeze();
        await first.entered;
        expect(projectedTrack().freezeState.status).toBe('freezing');
        await executeAppAction({ type: 'unfreezeTrack', payload: { trackId: 'freeze-track' } });
        expect(projectedTrack().freezeState.status).toBe('unfrozen');
        await undo();
        for (const track of [rawTrack(), projectedTrack()]) {
            expect(track.freezeState.status).not.toBe('freezing');
        }
        first.release();
        await running;
    });

    it('cancels the running refresh, ends unfrozen, and undoes an unfreeze to the stale take the refresh started from', async () => {
        const prior = TrackDummy.create({ id: 'freeze-track', ...STALE_TAKE });
        seedTrack(prior);
        const first = holdFirstRender();
        const running = freeze();
        await first.entered;
        expect(projectedTrack().freezeState.status).toBe('freezing');

        await executeAppAction({ type: 'unfreezeTrack', payload: { trackId: 'freeze-track' } });

        expect(activeFreezeTasks.has('freeze-track')).toBe(false);
        expect(render.mock.calls[0]?.[3]?.abortSignal?.aborted).toBe(true);
        for (const track of [rawTrack(), projectedTrack()]) {
            expect(track.freezeState).toEqual({ status: 'unfrozen' });
            expect(track.frozen).toBe(false);
        }

        await undo();
        for (const track of [rawTrack(), projectedTrack()]) {
            expect(track.frozen).toBe(true);
            expect(track.frozenBufferId).toBe('old-take');
            expect(track.freezeState).toEqual(prior.freezeState);
        }
        first.release();
        await running;
    });

    it('undoes an earlier rename of another track while a freeze render is still suspended', async () => {
        seedTracks([
            TrackDummy.create({ id: 'freeze-track' }),
            TrackDummy.create({ id: 'other-track', name: 'Other' }),
        ]);
        await executeAppAction({ type: 'renameTrack', payload: { trackId: 'other-track', name: 'Renamed' } });
        const first = holdFirstRender();
        const running = freeze();
        try {
            await first.entered;
            expect(projectedTrackById('freeze-track').freezeState.status).toBe('freezing');
            await expect(undo()).resolves.toEqual({ headConsumed: true });
            for (const track of [rawTrackById('other-track'), projectedTrackById('other-track')]) {
                expect(track.name).toBe('Other');
            }
        } finally {
            first.release();
            await running;
        }
    });
});
