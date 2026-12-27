import { describe, it, expect, vi, beforeEach } from 'vitest';

import { injectDependencies } from '#/infra/di/testing/injectDependencies';

import { resetMidiState as repoReset } from '../../../repositories/webMidi/lifecycle/resetMidiState';
import { resetMidiState } from '../resetMidiState';

const send_native_live_midi_note = vi.hoisted(() => vi.fn(async () => true));

vi.mock('../../../repositories/webMidi/lifecycle/resetMidiState', () => ({
    resetMidiState: vi.fn(),
}));

// The use case reads `audioEngine` through `inject`; the barrel factory only
// supplies the token the injected fake replaces.
vi.mock('#/modules/AudioEngine/useCases', () => ({
    AudioEngineToken: {},
    sendNativeLiveMidiControl: vi.fn(async () => true),
    sendNativeLiveMidiNote: send_native_live_midi_note,
}));

type AudioEngine = ReturnType<(typeof import('#/modules/AudioEngine/useCases'))['readAudioEngine']>;
type ResetEngine = Pick<AudioEngine, 'getTrackStrip'> & { context: { currentTime: number } };

const getTrackStrip = vi.fn();
let engine: ResetEngine;

describe('resetMidiState', () => {
    beforeEach(() => {
        vi.mocked(repoReset).mockClear();
        send_native_live_midi_note.mockClear();
        getTrackStrip.mockReset();
        engine = { context: { currentTime: 4.5 }, getTrackStrip };
        injectDependencies(resetMidiState, { audioEngine: engine });
    });

    it('should delegate to the Web MIDI lifecycle repository', () => {
        resetMidiState();

        expect(repoReset).toHaveBeenCalledTimes(1);
    });

    it('gives the repository the engine clock and strip access', () => {
        resetMidiState();

        const input = vi.mocked(repoReset).mock.calls[0]?.[0] as {
            getCurrentTime: () => number;
            getTrackStrip: (trackId: string) => unknown;
        };
        const strip = { trackId: 'track-9' };
        getTrackStrip.mockReturnValue(strip);
        engine.context.currentTime = 6.25;

        expect(input.getTrackStrip('track-9')).toBe(strip);
        expect(input.getCurrentTime()).toBe(6.25);
        expect(getTrackStrip).toHaveBeenCalledExactlyOnceWith('track-9');
    });

    it('gives the repository a native-note release routed through sendNativeLiveMidiNote', () => {
        resetMidiState();

        const input = vi.mocked(repoReset).mock.calls[0]?.[0] as {
            releaseNativeNote: (release: { trackId: string; deviceId: string; note: number; channel: number }) => void;
        };
        input.releaseNativeNote({ trackId: 't', deviceId: 'd', note: 60, channel: 1 });

        expect(send_native_live_midi_note).toHaveBeenCalledWith({
            trackId: 't',
            deviceId: 'd',
            note: 60,
            velocity: 0,
            channel: 1,
            isNoteOn: false,
        });
    });
});
