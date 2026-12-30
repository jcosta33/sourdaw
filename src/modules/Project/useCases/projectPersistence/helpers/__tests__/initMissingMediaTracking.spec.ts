import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    getCachedAudioBuffer: vi.fn(),
}));

import { type Clip, type Track, trackStore } from '#/modules/Arrangement/stores';
import { getCachedAudioBuffer } from '#/modules/AudioEngine/useCases';
import { committedLoopStationStore } from '#/modules/SessionLauncher/stores';

import { committedLoopSlotsPort } from '../../../../ports/committedLoopSlotsPort';
import { defaultMissingMediaStoreState, missingMediaStore } from '../../../../stores/missingMediaStore';
import { setOpenProjectAudioArrivesFromSession } from '../../../../stores/projectAudioArrival';
import { defaultProjectStoreState, projectStore } from '../../../../stores/projectStore';
import { resetProjectStoresForProject } from '../../resetProjectStoresForProject';
import { initMissingMediaTracking } from '../initMissingMediaTracking';
import { publishMissingMediaScan } from '../publishMissingMediaScan';

function makeClip(overrides: Partial<Clip>): Clip {
    return {
        id: 'clip-1',
        trackId: 'track-1',
        name: 'Take 1',
        startBeat: 0,
        endBeat: 4,
        type: 'audio',
        audioBufferId: 'missing-buf-1',
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#fff',
        locked: false,
        muted: false,
        ...overrides,
    };
}

function makeTrack(overrides: Partial<Track>): Track {
    return {
        id: 'track-1',
        name: 'Vocals',
        kind: 'audio',
        muted: false,
        soloed: false,
        armed: false,
        gain: 1,
        pan: 0,
        color: '#fff',
        clips: [],
        devices: [],
        sends: [],
        midiFx: [],
        frozen: false,
        freezeState: { status: 'unfrozen' },
        parentId: null,
        collapsed: false,
        inputMonitoring: 'auto',
        hidden: false,
        disabled: false,
        height: 80,
        outputId: 'master',
        automationMode: 'read',
        groupId: null,
        soloSafe: false,
        notes: '',
        inputId: null,
        activeAlternativeId: 'alt-1',
        alternatives: [],
        vcaGroupId: null,
        midiOutputTrackId: null,
        followChordTrack: false,
        ...overrides,
    };
}

function setTracks(tracks: Track[]): void {
    trackStore.set({
        tracks,
        selectedTrackId: null,
    });
}

describe('initMissingMediaTracking', () => {
    let unsubscribe: () => void;

    beforeEach(() => {
        committedLoopSlotsPort.configure({
            read: () => committedLoopStationStore.value?.slots ?? [],
            subscribe: (refresh) => committedLoopStationStore.subscribe(refresh),
        });
        vi.mocked(getCachedAudioBuffer).mockReturnValue(null);
        projectStore.set({
            ...structuredClone(defaultProjectStoreState),
            loading: false,
        });
        missingMediaStore.set(structuredClone(defaultMissingMediaStoreState));
        setTracks([]);
        committedLoopStationStore.set({ slots: [] });
        unsubscribe = initMissingMediaTracking();
    });

    afterEach(() => {
        unsubscribe();
        setOpenProjectAudioArrivesFromSession(false);
        committedLoopStationStore.set({ slots: [] });
        missingMediaStore.set(structuredClone(defaultMissingMediaStoreState));
        projectStore.set(structuredClone(defaultProjectStoreState));
        setTracks([]);
        vi.clearAllMocks();
    });

    it('restores a sole loop row when an empty committed-slot projection is rolled back', () => {
        const snapshot = {
            slots: [
                {
                    id: 'loop-slot',
                    trackId: 'track-1',
                    row: 2,
                    column: 0,
                    lengthBeats: 4,
                    audioBufferId: 'missing-loop',
                    layers: [
                        {
                            id: 'missing-loop',
                            layerIndex: 0,
                            recordedAt: '2026-01-01T00:00:00.000Z',
                            muted: false,
                            volume: 1,
                        },
                    ],
                    volume: 1,
                    quantize: true,
                    fadeBeats: 0,
                },
            ],
        };
        setTracks([makeTrack({ id: 'track-1', name: 'Loops' })]);
        committedLoopStationStore.set(snapshot);
        const row = {
            kind: 'loopStationSlot',
            slotId: 'loop-slot',
            bufferId: 'missing-loop',
            trackId: 'track-1',
            trackName: 'Loops',
            label: 'Loop Station slot 3',
        };
        expect(missingMediaStore.value?.items).toEqual([row]);

        committedLoopStationStore.set({ slots: [] });
        expect(missingMediaStore.value?.items).toEqual([]);

        committedLoopStationStore.set(snapshot);
        expect(missingMediaStore.value?.items).toEqual([row]);
    });

    it('updates label when a listed clip is renamed', () => {
        const clip = makeClip({ id: 'clip-1', name: 'Take 1', audioBufferId: 'missing-1' });
        setTracks([makeTrack({ id: 'track-1', name: 'Vocals', clips: [clip] })]);
        publishMissingMediaScan();

        setTracks([
            makeTrack({
                id: 'track-1',
                name: 'Vocals',
                clips: [{ ...clip, name: 'Lead Hook' }],
            }),
        ]);

        expect(missingMediaStore.value?.items).toEqual([
            {
                bufferId: 'missing-1',
                trackId: 'track-1',
                trackName: 'Vocals',
                label: 'Lead Hook',
                kind: 'clip',
                clipId: 'clip-1',
            },
        ]);
    });

    it('restores the original label when a clip rename is reverted', () => {
        const clip = makeClip({ id: 'clip-1', name: 'Take 1', audioBufferId: 'missing-1' });
        setTracks([makeTrack({ id: 'track-1', name: 'Vocals', clips: [clip] })]);
        publishMissingMediaScan();

        setTracks([makeTrack({ id: 'track-1', name: 'Vocals', clips: [{ ...clip, name: 'Renamed' }] })]);
        setTracks([makeTrack({ id: 'track-1', name: 'Vocals', clips: [{ ...clip, name: 'Take 1' }] })]);

        expect(missingMediaStore.value?.items[0]?.label).toBe('Take 1');
    });

    it('updates trackId and trackName when a listed clip is moved to another track', () => {
        const clip = makeClip({ id: 'clip-1', trackId: 'track-1', name: 'Take 1', audioBufferId: 'missing-1' });
        setTracks([
            makeTrack({ id: 'track-1', name: 'Vocals', clips: [clip] }),
            makeTrack({ id: 'track-2', name: 'Harmony', clips: [] }),
        ]);
        publishMissingMediaScan();

        setTracks([
            makeTrack({ id: 'track-1', name: 'Vocals', clips: [] }),
            makeTrack({ id: 'track-2', name: 'Harmony', clips: [{ ...clip, trackId: 'track-2' }] }),
        ]);

        expect(missingMediaStore.value?.items).toEqual([
            {
                bufferId: 'missing-1',
                trackId: 'track-2',
                trackName: 'Harmony',
                label: 'Take 1',
                kind: 'clip',
                clipId: 'clip-1',
            },
        ]);
    });

    it('updates trackName for a clip and both trackName and label for a frozenTrack when a track is renamed', () => {
        const clip = makeClip({ id: 'clip-1', trackId: 'track-1', name: 'Take 1', audioBufferId: 'missing-clip' });
        setTracks([
            makeTrack({ id: 'track-1', name: 'Vocals', clips: [clip] }),
            makeTrack({
                id: 'track-2',
                name: 'Pad',
                frozen: true,
                freezeState: {
                    status: 'frozen',
                    frozenBufferId: 'missing-freeze',
                    renderedAt: 1000,
                },
            }),
        ]);
        publishMissingMediaScan();

        setTracks([
            makeTrack({ id: 'track-1', name: 'Lead Vox', clips: [clip] }),
            makeTrack({
                id: 'track-2',
                name: 'Warm Pad',
                frozen: true,
                freezeState: {
                    status: 'frozen',
                    frozenBufferId: 'missing-freeze',
                    renderedAt: 1000,
                },
            }),
        ]);

        expect(missingMediaStore.value?.items).toEqual([
            {
                bufferId: 'missing-clip',
                trackId: 'track-1',
                trackName: 'Lead Vox',
                label: 'Take 1',
                kind: 'clip',
                clipId: 'clip-1',
            },
            {
                bufferId: 'missing-freeze',
                trackId: 'track-2',
                trackName: 'Warm Pad',
                label: 'Frozen track Warm Pad',
                kind: 'frozenTrack',
            },
        ]);
    });

    it('removes a deleted clip row and leaves items empty when the last listed clip is deleted', () => {
        const clipA = makeClip({ id: 'clip-a', name: 'A', audioBufferId: 'missing-a' });
        const clipB = makeClip({ id: 'clip-b', name: 'B', audioBufferId: 'missing-b' });
        setTracks([makeTrack({ id: 'track-1', name: 'Vocals', clips: [clipA, clipB] })]);
        publishMissingMediaScan();

        setTracks([makeTrack({ id: 'track-1', name: 'Vocals', clips: [clipB] })]);
        expect(missingMediaStore.value?.items.map((item) => item.clipId)).toEqual(['clip-b']);

        setTracks([makeTrack({ id: 'track-1', name: 'Vocals', clips: [] })]);
        expect(missingMediaStore.value?.items).toEqual([]);
    });

    it('does not publish to missingMediaStore when missingMediaStore is empty', () => {
        const spy = vi.fn();
        const unsubSpy = missingMediaStore.subscribe(spy);
        spy.mockClear();

        setTracks([makeTrack({ id: 'track-1', name: 'Vocals', clips: [makeClip({})] })]);

        expect(spy).not.toHaveBeenCalled();
        expect(missingMediaStore.value?.items).toEqual([]);
        unsubSpy();
    });

    it('does not rescan or update missingMediaStore while projectStore.value.loading is true', () => {
        const clip = makeClip({ id: 'clip-1', name: 'Take 1', audioBufferId: 'missing-1' });
        setTracks([makeTrack({ id: 'track-1', name: 'Vocals', clips: [clip] })]);
        publishMissingMediaScan();

        const spy = vi.fn();
        const unsubSpy = missingMediaStore.subscribe(spy);
        spy.mockClear();

        projectStore.set({
            ...structuredClone(defaultProjectStoreState),
            loading: true,
        });
        setTracks([makeTrack({ id: 'track-1', name: 'Vocals', clips: [{ ...clip, name: 'Loading Rename' }] })]);

        expect(spy).not.toHaveBeenCalled();
        expect(missingMediaStore.value?.items[0]?.label).toBe('Take 1');
        unsubSpy();
    });

    it('stops reacting to track and committed-slot edits after unsubscribe is called', () => {
        const clip = makeClip({ id: 'clip-1', name: 'Take 1', audioBufferId: 'missing-1' });
        setTracks([makeTrack({ id: 'track-1', name: 'Vocals', clips: [clip] })]);
        publishMissingMediaScan();

        unsubscribe();
        setTracks([makeTrack({ id: 'track-1', name: 'Vocals', clips: [{ ...clip, name: 'After Unsub' }] })]);
        committedLoopStationStore.set({ slots: [] });

        expect(missingMediaStore.value?.items[0]?.label).toBe('Take 1');
    });

    it('clears shared-session missing media without reading the slot provider or audio cache', () => {
        setTracks([makeTrack({ clips: [makeClip({})] })]);
        publishMissingMediaScan();
        expect(missingMediaStore.value?.items).toHaveLength(1);

        const readSlots = vi.fn(() => {
            throw new Error('Shared-session scan must not read committed slots');
        });
        committedLoopSlotsPort.configure({
            read: readSlots,
            subscribe: (refresh) => committedLoopStationStore.subscribe(refresh),
        });
        setOpenProjectAudioArrivesFromSession(true);
        vi.mocked(getCachedAudioBuffer).mockClear();

        expect(publishMissingMediaScan()).toEqual([]);
        expect(missingMediaStore.value?.items).toEqual([]);
        expect(readSlots).not.toHaveBeenCalled();
        expect(getCachedAudioBuffer).not.toHaveBeenCalled();
    });

    it('stays empty without publishing after resetProjectStoresForProject clears missingMediaStore', () => {
        const clip = makeClip({ id: 'clip-1', name: 'Take 1', audioBufferId: 'missing-1' });
        setTracks([makeTrack({ id: 'track-1', name: 'Vocals', clips: [clip] })]);
        publishMissingMediaScan();

        resetProjectStoresForProject();
        const spy = vi.fn();
        const unsubSpy = missingMediaStore.subscribe(spy);
        spy.mockClear();

        setTracks([makeTrack({ id: 'track-1', name: 'Vocals', clips: [{ ...clip, name: 'Post Reset' }] })]);

        expect(spy).not.toHaveBeenCalled();
        expect(missingMediaStore.value?.items).toEqual([]);
        unsubSpy();
    });
});
