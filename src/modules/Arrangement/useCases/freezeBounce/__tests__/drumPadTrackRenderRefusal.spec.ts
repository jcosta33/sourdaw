import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import { configureAudioDeviceRuntimeSink } from '#/modules/AudioEngine/useCases';
import { projectStore } from '#/modules/Project/stores';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { TrackDummy } from '../../../__tests__/TrackDummy';
import { type Device, type Track } from '../../../models/Track';
import { updateTrack } from '../../../repositories/track/updateTrack';
import { trackStore } from '../../../stores/trackStore';
import { bounceInPlace } from '../bounceInPlace';
import { bounceSelection } from '../bounceSelection';
import { bounceToNewTrack } from '../bounceToNewTrack';
import { activeFreezeTasks, freezeTrack } from '../freezeTrack';
import { renderTrackOffline } from '../renderOffline';

const DRUM_PAD_REFUSAL_MESSAGE =
    'Drum pad tracks cannot be frozen, bounced, or consolidated on their own because their sound is produced by their parent drum track. Export stems or render the full mix instead.';

const mocks = vi.hoisted(() => ({
    notifyUser: vi.fn<(message: string, level: string) => void>(),
    cacheAudioBuffer: vi.fn(() => 'cached-buffer-id'),
    getCompensationDelay: vi.fn(() => 0),
    pushUndoEntry: vi.fn(),
    getMidiStoreState: vi.fn(() => ({
        notesByClipId: { 'pad-clip-1': [{ id: 'n1', pitch: 36, startBeat: 0, durationBeats: 1, velocity: 100 }] },
        ccByClipId: {},
        pitchBendByClipId: {},
    })),
    removeMidiClipData: vi.fn(),
    splitMidiNotesAtBeat: vi.fn(),
    readSecondsAtBeat: vi.fn(({ beat }: { beat: number }) => beat * 0.5),
    readBeatAtSamples: vi.fn(
        ({ samples, sampleRate }: { samples: number; sampleRate: number }) => (samples / sampleRate) * 2
    ),
}));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    cacheAudioBuffer: mocks.cacheAudioBuffer,
    getCompensationDelay: mocks.getCompensationDelay,
    getAudioContext: () => ({ sampleRate: 48000 }),
}));

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeAppAction: vi.fn(async () => undefined),
    executeUserAppAction: vi.fn(),
    pushUndoEntry: mocks.pushUndoEntry,
}));

vi.mock('#/modules/MIDI/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/MIDI/useCases')>()),
    getMidiStoreState: mocks.getMidiStoreState,
    removeMidiClipData: mocks.removeMidiClipData,
    splitMidiNotesAtBeat: mocks.splitMidiNotesAtBeat,
}));

vi.mock('#/modules/Transport/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Transport/stores')>()),
    DEFAULT_TEMPO_BPM: 120,
    readSecondsAtBeat: mocks.readSecondsAtBeat,
    readBeatAtSamples: mocks.readBeatAtSamples,
}));

vi.mock('../../../repositories/track/updateTrack', () => ({
    updateTrack: vi.fn(),
}));

vi.mock('../renderOffline', () => ({
    renderTrackOffline: vi.fn(),
}));

vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: mocks.notifyUser,
}));

function createNonSilentAudioBuffer(): AudioBuffer {
    const channelData = new Float32Array(128);
    channelData.fill(0.5);
    return {
        duration: 2,
        length: 128,
        numberOfChannels: 2,
        sampleRate: 48000,
        copyFromChannel: vi.fn((destination: Float32Array, _channel: number, offset = 0) => {
            destination.set(channelData.subarray(offset, offset + destination.length));
        }),
        copyToChannel: vi.fn(),
        getChannelData: vi.fn(() => channelData),
    } as unknown as AudioBuffer;
}

function createPadHostDevice(): Device {
    return {
        id: 'dev-toaster-1',
        type: 'toaster',
        name: 'Toaster',
        bypassed: false,
        parameterValues: {},
    };
}

function createTracksFixture() {
    const padParent = TrackDummy.create({
        id: 'drum-parent',
        name: 'Drum Kit',
        kind: 'folder',
        devices: [createPadHostDevice()],
    });
    const padClip = ClipDummy.create({
        id: 'pad-clip-1',
        trackId: 'pad-1',
        type: 'midi',
        audioBufferId: undefined,
        startBeat: 0,
        endBeat: 4,
    });
    const padTrack = TrackDummy.create({
        id: 'pad-1',
        name: 'Kick',
        kind: 'midi',
        parentId: padParent.id,
        devices: [],
        clips: [padClip],
    });

    const regularFolder = TrackDummy.create({
        id: 'regular-folder',
        name: 'Synths',
        kind: 'folder',
        devices: [],
    });
    const regularChildClip = ClipDummy.create({
        id: 'regular-clip-1',
        trackId: 'regular-child',
        type: 'midi',
        audioBufferId: undefined,
        startBeat: 0,
        endBeat: 4,
    });
    const regularChildTrack = TrackDummy.create({
        id: 'regular-child',
        name: 'Lead',
        kind: 'midi',
        parentId: regularFolder.id,
        devices: [],
        clips: [regularChildClip],
    });

    return {
        padParent,
        padClip,
        padTrack,
        regularFolder,
        regularChildClip,
        regularChildTrack,
        allTracks: [padParent, padTrack, regularFolder, regularChildTrack] as Track[],
    };
}

describe('drum pad child track render refusal (#9050)', () => {
    const previousProject = projectStore.value;

    beforeEach(() => {
        vi.clearAllMocks();
        activeFreezeTasks.clear();
        configureAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
        projectStore.set({
            id: 'proj-9050',
            name: 'Drum Pad Guard Test',
            createdAt: 1000,
            updatedAt: 1000,
            tempo: 120,
            timeSignatureNumerator: 4,
            timeSignatureDenominator: 4,
            sampleRate: 48000,
        } as NonNullable<typeof projectStore.value>);
        vi.mocked(renderTrackOffline).mockResolvedValue(createNonSilentAudioBuffer());
        vi.mocked(updateTrack).mockImplementation((trackId, updater) => {
            const state = trackStore.value;
            if (!state) {
                return;
            }
            trackStore.set({
                ...state,
                tracks: state.tracks.map((track) => (track.id === trackId ? updater(track) : track)),
            });
        });
    });

    afterEach(() => {
        activeFreezeTasks.clear();
        projectStore.set(previousProject);
    });

    it('refuses freezeTrack on a drum pad child track without rendering or mutating state', async () => {
        const { allTracks, padTrack } = createTracksFixture();
        trackStore.set({ tracks: allTracks, selectedTrackId: padTrack.id });

        const result = await freezeTrack(padTrack.id);

        expect(result).toBe(false);
        expect(mocks.notifyUser).toHaveBeenCalledWith(DRUM_PAD_REFUSAL_MESSAGE, 'warning');
        expect(renderTrackOffline).not.toHaveBeenCalled();
        const after = trackStore.value?.tracks.find((track) => track.id === padTrack.id);
        expect(after?.freezeState.status).toBe('unfrozen');
        expect(after?.frozen).toBe(false);
    });

    it('refuses bounceInPlace on a drum pad child track without rendering or touching clips', async () => {
        const { allTracks, padTrack, padClip } = createTracksFixture();
        trackStore.set({ tracks: allTracks, selectedTrackId: padTrack.id });

        const result = await bounceInPlace(padTrack.id);

        expect(result).toBe(false);
        expect(mocks.notifyUser).toHaveBeenCalledWith(DRUM_PAD_REFUSAL_MESSAGE, 'warning');
        expect(renderTrackOffline).not.toHaveBeenCalled();
        const after = trackStore.value?.tracks.find((track) => track.id === padTrack.id);
        expect(after?.clips).toEqual([padClip]);
    });

    it('refuses bounceToNewTrack on a drum pad child track without rendering or creating a track', async () => {
        const { allTracks, padTrack, padClip } = createTracksFixture();
        trackStore.set({ tracks: allTracks, selectedTrackId: padTrack.id });

        const result = await bounceToNewTrack(padTrack.id);

        expect(result).toBe(false);
        expect(mocks.notifyUser).toHaveBeenCalledWith(DRUM_PAD_REFUSAL_MESSAGE, 'warning');
        expect(renderTrackOffline).not.toHaveBeenCalled();
        expect(trackStore.value?.tracks).toHaveLength(allTracks.length);
        const after = trackStore.value?.tracks.find((track) => track.id === padTrack.id);
        expect(after?.clips).toEqual([padClip]);
    });

    it('refuses bounceSelection on a drum pad child track without rendering or modifying clips/MIDI', async () => {
        const { allTracks, padTrack, padClip } = createTracksFixture();
        trackStore.set({ tracks: allTracks, selectedTrackId: padTrack.id });

        const result = await bounceSelection(padTrack.id, 0, 4);

        expect(result).toBe(false);
        expect(mocks.notifyUser).toHaveBeenCalledWith(DRUM_PAD_REFUSAL_MESSAGE, 'warning');
        expect(renderTrackOffline).not.toHaveBeenCalled();
        expect(mocks.removeMidiClipData).not.toHaveBeenCalled();
        expect(mocks.splitMidiNotesAtBeat).not.toHaveBeenCalled();
        const after = trackStore.value?.tracks.find((track) => track.id === padTrack.id);
        expect(after?.clips).toEqual([padClip]);
    });

    it('still allows rendering a regular MIDI child track inside a folder without a pad-output host', async () => {
        const { allTracks, regularChildTrack } = createTracksFixture();
        trackStore.set({ tracks: allTracks, selectedTrackId: regularChildTrack.id });

        const result = await bounceInPlace(regularChildTrack.id);

        expect(result).toBe(true);
        expect(renderTrackOffline).toHaveBeenCalledTimes(1);
        expect(mocks.notifyUser).not.toHaveBeenCalledWith(DRUM_PAD_REFUSAL_MESSAGE, 'warning');
    });
});
