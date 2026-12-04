import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { activeRecordingRef, trackStore, type Track } from '#/modules/Arrangement/stores';
import { defaultTransportState, transportStore } from '#/modules/Transport/stores';
import { stopPlayback, togglePlayback, toggleRecording } from '#/modules/Transport/useCases';

import { setInputMonitoringProjectAccess } from '../../../stores/inputMonitoringProjectAccess';
import { reconcileAutoInputMonitoring } from '../reconcileAutoInputMonitoring';
import { syncAutoInputMonitoring } from '../syncAutoInputMonitoring';

registerDeviceEnginePorts();

const TRACK_ID = 'track-armed-auto';
const INPUT_ID = 'input-1';

const harness = vi.hoisted(() => ({
    monitored: new Map<string, string | null>(),
    startInputMonitoring: vi.fn<(trackId: string, inputId: string | null) => Promise<boolean>>(),
    stopTrackInputMonitoring: vi.fn<(trackId: string) => void>(),
}));

// Only the monitor edge leaves and the audio side effects of a stop are replaced.
// The owner, its subscriptions, the real Stop, Pause and Record use cases and
// the stores are real.
vi.mock('../startInputMonitoring', () => ({ startInputMonitoring: harness.startInputMonitoring }));
vi.mock('../stopTrackInputMonitoring', () => ({ stopTrackInputMonitoring: harness.stopTrackInputMonitoring }));
vi.mock('../../../repositories/audioRecorder/isTrackInputMonitored', () => ({
    isTrackInputMonitored: (trackId: string, inputId: string | null) =>
        harness.monitored.has(trackId) && harness.monitored.get(trackId) === inputId,
}));
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    audioEngine: {
        beginAudioPreviewIntent: () => ({
            signal: new AbortController().signal,
            isCurrent: () => true,
            release: vi.fn(),
        }),
        setTransportInfo: vi.fn(),
    },
    getAudioContext: vi.fn(() => ({ currentTime: 1, sampleRate: 48000 })),
    stopAllScheduled: vi.fn(),
    stopAudioRecording: vi.fn(() => Promise.resolve()),
    stopNativeLiveGraphSession: vi.fn(() => Promise.resolve({ outcome: 'declined', reason: 'no session' })),
}));
vi.mock('#/modules/MIDI/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/MIDI/useCases')>()),
    resetMidiState: vi.fn(),
}));
vi.mock('#/modules/Yeast/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Yeast/useCases')>()),
    yeastPanic: vi.fn(() => Promise.resolve()),
}));

/** Field-identical replica of Arrangement's TrackDummy fixture; specs keep their own copy. */
function armedAutoAudioTrack(): Track {
    return {
        id: TRACK_ID,
        name: 'Audio',
        kind: 'audio',
        muted: false,
        soloed: false,
        armed: true,
        gain: 0.8,
        pan: 0,
        color: '#ff0000',
        clips: [],
        devices: [],
        sends: [],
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
        inputId: INPUT_ID,
        activeAlternativeId: 'alt-1',
        alternatives: [{ id: 'alt-1', name: 'Alternative 1', clips: [] }],
        vcaGroupId: null,
        midiOutputTrackId: null,
        followChordTrack: false,
        midiFx: [],
    };
}

function setTransport(patch: { isPlaying: boolean; isRecording: boolean }): void {
    transportStore.set({ ...defaultTransportState, ...patch, playheadPosition: 4 });
}

/**
 * Lets every promise reaction already queued run, which is when the owner
 * learns the outcome of an open. A timer fires only after the microtask queue
 * has drained, so this waits for completion rather than counting turns.
 */
function drainSettledOpens(): Promise<void> {
    return new Promise((resolve) => {
        setTimeout(resolve, 0);
    });
}

describe('Auto input monitoring across the Stop gestures', () => {
    let unsubscribe: () => void;

    beforeEach(() => {
        fillActionDispatchRegisteredPorts();
        // Committed project truth holds none of the harness tracks.
        setInputMonitoringProjectAccess({
            captureRootIdentity: () => 'root',
            hasTrack: () => false,
            readTrack: () => null,
            subscribe: () => () => undefined,
        });
        activeRecordingRef.current = [];
        harness.monitored.clear();
        harness.startInputMonitoring.mockReset();
        harness.stopTrackInputMonitoring.mockReset();
        harness.startInputMonitoring.mockImplementation((trackId, inputId) => {
            harness.monitored.set(trackId, inputId);
            return Promise.resolve(true);
        });
        harness.stopTrackInputMonitoring.mockImplementation((trackId) => {
            harness.monitored.delete(trackId);
        });
        trackStore.set({ tracks: [armedAutoAudioTrack()], selectedTrackId: null, ghostClips: [] });
        setTransport({ isPlaying: false, isRecording: false });
        unsubscribe = syncAutoInputMonitoring();
    });

    afterEach(() => {
        activeRecordingRef.current = [];
        unsubscribe();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        reconcileAutoInputMonitoring();
    });

    function startRecordingRoll(): void {
        setTransport({ isPlaying: true, isRecording: true });
        expect(harness.monitored.get(TRACK_ID)).toBe(INPUT_ID);
        harness.startInputMonitoring.mockClear();
        harness.stopTrackInputMonitoring.mockClear();
    }

    function startPlainPlaybackRoll(): void {
        setTransport({ isPlaying: true, isRecording: false });
        expect(harness.monitored.has(TRACK_ID)).toBe(false);
        harness.startInputMonitoring.mockClear();
        harness.stopTrackInputMonitoring.mockClear();
    }

    it('keeps the armed Auto edge untouched when one Stop ends a recording', async () => {
        startRecordingRoll();

        await stopPlayback();

        expect(transportStore.value).toMatchObject({ isPlaying: false, isRecording: false });
        expect(harness.stopTrackInputMonitoring).not.toHaveBeenCalled();
        expect(harness.startInputMonitoring).not.toHaveBeenCalled();
        expect(harness.monitored.get(TRACK_ID)).toBe(INPUT_ID);
    });

    it('stops an active audio-only clip without requiring the MIDI event clock', async () => {
        const track = armedAutoAudioTrack();
        track.clips = [
            {
                id: 'audio-recording',
                trackId: TRACK_ID,
                name: 'Recording',
                startBeat: 4,
                endBeat: 4,
                type: 'audio',
                fadeInBeats: 0,
                fadeOutBeats: 0,
                gain: 1,
                color: '#ff0000',
                locked: false,
                muted: false,
            },
        ];
        trackStore.set({ tracks: [track], selectedTrackId: null, ghostClips: [] });
        activeRecordingRef.current = ['audio-recording'];
        startRecordingRoll();

        await stopPlayback();

        expect(activeRecordingRef.current).toEqual([]);
        expect(transportStore.value).toMatchObject({ isPlaying: false, isRecording: false });
        expect(harness.stopTrackInputMonitoring).not.toHaveBeenCalled();
        expect(harness.monitored.get(TRACK_ID)).toBe(INPUT_ID);
    });

    it('closes the edge when a punch-out ends the recording while playback continues', () => {
        startRecordingRoll();

        toggleRecording();

        expect(transportStore.value).toMatchObject({ isPlaying: true, isRecording: false });
        expect(harness.stopTrackInputMonitoring).toHaveBeenCalledExactlyOnceWith(TRACK_ID);
        expect(harness.monitored.has(TRACK_ID)).toBe(false);
    });

    it('opens the edge when Stop ends plain playback', async () => {
        startPlainPlaybackRoll();

        await stopPlayback();

        expect(harness.startInputMonitoring).toHaveBeenCalledExactlyOnceWith(TRACK_ID, INPUT_ID);
        expect(harness.monitored.get(TRACK_ID)).toBe(INPUT_ID);
    });

    it('opens the edge when Pause ends plain playback', () => {
        startPlainPlaybackRoll();

        togglePlayback();

        expect(harness.startInputMonitoring).toHaveBeenCalledExactlyOnceWith(TRACK_ID, INPUT_ID);
        expect(harness.monitored.get(TRACK_ID)).toBe(INPUT_ID);
    });

    it('retries a refused open once at the start of a recording and once when Stop comes to rest', async () => {
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        harness.startInputMonitoring.mockClear();
        harness.startInputMonitoring.mockImplementation(() => Promise.resolve(false));
        trackStore.set({ tracks: [armedAutoAudioTrack()], selectedTrackId: null, ghostClips: [] });
        await drainSettledOpens();
        expect(harness.startInputMonitoring).toHaveBeenCalledTimes(1);

        setTransport({ isPlaying: true, isRecording: true });
        await drainSettledOpens();
        expect(harness.startInputMonitoring).toHaveBeenCalledTimes(2);

        await stopPlayback();
        await drainSettledOpens();
        expect(harness.startInputMonitoring).toHaveBeenCalledTimes(3);
    });

    it('keeps the armed Auto edge untouched when Pause ends a recording', () => {
        startRecordingRoll();

        togglePlayback();

        expect(transportStore.value).toMatchObject({ isPlaying: false, isRecording: false });
        expect(harness.stopTrackInputMonitoring).not.toHaveBeenCalled();
        expect(harness.startInputMonitoring).not.toHaveBeenCalled();
    });
});
