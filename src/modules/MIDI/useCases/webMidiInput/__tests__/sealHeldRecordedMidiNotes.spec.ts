import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { injectDependencies } from '#/infra/di/testing/injectDependencies';

import { fillMidiRegisteredPorts } from '../../../__tests__/fillRegisteredPorts';
import { createWebMidiNoteKey } from '../../../models/WebMidiTypes';
import { setMpeEnabledInternal } from '../../../repositories/webMidi/setMpeEnabledInternal';
import { activeNotes } from '../../../repositories/webMidi/state';

const appended = vi.hoisted(() => [] as { clipId: string; note: Record<string, unknown> }[]);

vi.mock('../../appendRecordedMidiNote', () => ({
    appendRecordedMidiNote: (input: { clipId: string; note: Record<string, unknown> }) => {
        appended.push(input);
    },
}));

vi.mock('../resolveRecordingPlacement', () => ({
    resolveRecordingPlacement: () => ({
        clipId: 'clip-1',
        clipBeat: 4,
        latencyAdjustedBeat: 4,
        originSeconds: 0,
        defaultTempo: 120,
        flatTimeline: true,
    }),
}));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    resolveStoredControllerHosting: (await importOriginal<typeof import('#/modules/AudioEngine/useCases')>())
        .resolveStoredControllerHosting,
    builtinSynthVoice: { read: vi.fn() },
    AudioEngineToken: {},
    getCompensationDelay: () => 0,
    getMixLatencySeconds: () => 0,
    getFactoryDrumKitByIndex: () => null,
    isDeviceCarriedByNativeSession: () => false,
    sendNativeLiveMidiChannel: async () => true,
    releaseNativeLiveHolds: async () => undefined,
    discardNativeLiveHoldReleases: async () => undefined,
    sendNativeLiveMidiControl: async () => true,
    sendNativeLiveMidiNote: async () => true,
    takesCarriedNativeNotes: vi.fn(() => false),
}));

const { sealHeldRecordedMidiNotes } = await import('../sealHeldRecordedMidiNotes');

type SealEngine = { context: { currentTime: number } };

let engine: SealEngine;

describe('sealHeldRecordedMidiNotes', () => {
    beforeEach(() => {
        engine = { context: { currentTime: 2 } };
        injectDependencies(sealHeldRecordedMidiNotes, { audioEngine: engine });
        fillMidiRegisteredPorts();
    });

    afterEach(() => {
        activeNotes.clear();
        appended.length = 0;
        setMpeEnabledInternal(false);
    });

    it.each([false, true])('keeps the channel a key held through Stop sounded on (MPE %s)', (mpe) => {
        // Stored playback bends a note only by its own channel's recorded wheel, as the live input does.
        setMpeEnabledInternal(mpe);
        activeNotes.set(createWebMidiNoteKey(6, 64), {
            channel: 6,
            note: 64,
            velocity: 70,
            trackId: 'track-1',
            instrumentTrackId: 'track-1',
            recordingClipId: 'clip-1',
            startTime: 1,
            startBeat: 4,
        });

        sealHeldRecordedMidiNotes({ clipId: 'clip-1', trackId: 'track-1', endAudioTime: 2 });

        expect(appended).toHaveLength(1);
        expect(appended[0]?.note).toMatchObject({ pitch: 64, startBeat: 4, duration: 2, channel: 6 });
    });

    it('closes a held key at the engine clock when Stop names no end time', () => {
        // A seal with nothing held resolves the use case first, so a clock read once at resolution would miss the move to 3.
        sealHeldRecordedMidiNotes({ clipId: 'clip-1', trackId: 'track-1' });
        engine.context.currentTime = 3;
        activeNotes.set(createWebMidiNoteKey(1, 60), {
            channel: 1,
            note: 60,
            velocity: 70,
            trackId: 'track-1',
            instrumentTrackId: 'track-1',
            recordingClipId: 'clip-1',
            startTime: 1,
            startBeat: 4,
        });

        sealHeldRecordedMidiNotes({ clipId: 'clip-1', trackId: 'track-1' });

        expect(appended).toHaveLength(1);
        expect(appended[0]?.note).toMatchObject({ pitch: 60, startBeat: 4, duration: 4 });
    });

    it('retains captured MPE expression when a held note is sealed at Stop after MPE is switched off', () => {
        setMpeEnabledInternal(false);
        activeNotes.set(createWebMidiNoteKey(2, 64), {
            channel: 2,
            note: 64,
            velocity: 70,
            trackId: 'track-1',
            instrumentTrackId: 'track-1',
            recordingClipId: 'clip-1',
            startTime: 1,
            startBeat: 4,
            pitchBend: -4096,
            pitchBendRangeSemitones: 12,
        });

        sealHeldRecordedMidiNotes({ clipId: 'clip-1', trackId: 'track-1', endAudioTime: 2 });

        expect(appended).toHaveLength(1);
        expect(appended[0]?.note).toMatchObject({
            pitch: 64,
            channel: 2,
            pitchBend: -4096,
            pitchBendRangeSemitones: 12,
        });
    });
});
