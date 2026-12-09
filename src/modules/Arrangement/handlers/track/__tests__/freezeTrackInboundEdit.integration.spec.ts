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
import { clearHandlerRegistry, macroStore, registerHandlerMap } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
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
import {
    setNotificationEventBus,
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
} from '#/utils/Notification/notificationEventBus';

import { TrackDummy } from '../../../__tests__/TrackDummy';
import { type Track } from '../../../models/Track';
import { trackStore } from '../../../stores/trackStore';
import { activeFreezeTasks } from '../../../useCases/freezeBounce/freezeTrack';
import { type renderTrackOffline } from '../../../useCases/freezeBounce/renderOffline';
import { settledBeforeFreeze } from '../../../useCases/freezeBounce/settledBeforeFreeze';
import { getArrangementHandlers } from '../../../useCases/getArrangementHandlers';

const render = vi.hoisted(() => vi.fn<typeof renderTrackOffline>());
vi.mock('../../../useCases/freezeBounce/renderOffline', () => ({ renderTrackOffline: render }));

type RootDocument = { tracks: { tracks: Track[] } };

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

function projectedTrackById(id: string): Track {
    const track = trackStore.value?.tracks.find((candidate) => candidate.id === id);
    if (!track) {
        throw new Error(`Expected projected track ${id}`);
    }
    return track;
}

function rawTrackById(id: string): Track {
    const track = getCrdtDoc<RootDocument>('root')?.tracks.tracks.find((candidate) => candidate.id === id);
    if (!track) {
        throw new Error(`Expected raw track ${id}`);
    }
    return track;
}

function freeze(): Promise<void> {
    return executeAppAction({ type: 'freezeTrack', payload: { trackId: 'freeze-track' } });
}

function seedTracks(tracks: Track[]): void {
    trackStore.set({ tracks, selectedTrackId: tracks[0]?.id ?? null, ghostClips: [] });
    flushAutomergeStorageWrites();
}

// The render stays open until released.
function holdRender() {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<AudioBuffer | null>();
    render.mockImplementationOnce(() => {
        entered.resolve();
        return release.promise;
    });
    return { entered: entered.promise, release: () => release.resolve(buffer(0.25)) };
}

// A collaborator's change reaching this client: merged into the local document as the sync route does,
// then projected to the stores. It runs no local action, so nothing cancels a running freeze.
function applyInboundChange(change: (tracks: Track[]) => void): void {
    const current = getCrdtDoc<RootDocument>('root');
    if (!current) {
        throw new Error('Expected the root document');
    }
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

describe('a running freeze when a collaborator edit arrives', () => {
    beforeEach(() => {
        fillActionDispatchRegisteredPorts();
        const bus = createEventBus<{
            'ui.notify': NotifyPayload;
            'ui.confirm': ConfirmPayload;
            'ui.prompt': PromptPayload;
        }>();
        setNotificationEventBus(bus);
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('Freeze with an inbound edit');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        registerProjectSlotProjections();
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
        seedTracks([
            TrackDummy.create({ id: 'freeze-track' }),
            TrackDummy.create({ id: 'other-track', name: 'Other' }),
        ]);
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
    });

    it('keeps the freezing track freezing through an inbound rename of another track, then commits the take', async () => {
        const held = holdRender();
        const running = freeze();
        await held.entered;
        expect(projectedTrackById('freeze-track').freezeState.status).toBe('freezing');

        applyInboundChange((tracks) => {
            inboundTrack(tracks, 'other-track').name = 'Renamed by a collaborator';
        });

        expect(projectedTrackById('other-track').name).toBe('Renamed by a collaborator');
        expect(projectedTrackById('freeze-track').freezeState.status).toBe('freezing');

        held.release();
        await running;
        for (const track of [rawTrackById('freeze-track'), projectedTrackById('freeze-track')]) {
            expect(track.freezeState.status).toBe('frozen');
            expect(track.frozenBufferId).toBeDefined();
        }
        expect(projectedTrackById('other-track').name).toBe('Renamed by a collaborator');
    });
});
