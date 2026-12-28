/**
 * Live MIDI input starts before bootstrap settles, so one registrar fills the
 * two ports a note's handler path reads. Every case loads a fresh module graph
 * because the gesture clock keeps its registration in module state.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const audioContext = vi.hoisted(() => ({ currentTime: 0 }));
const nativeCursor = vi.hoisted(() => ({ beats: null as number | null }));
const admissionPortFills = vi.hoisted(() => [] as unknown[]);
const synthOnsetPortFills = vi.hoisted(() => [] as unknown[]);
const prepareSynthOnset = vi.hoisted(() => vi.fn());
const prepareMonitored = vi.hoisted(() => vi.fn());
const monitoredFills = vi.hoisted(() => [] as unknown[]);

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    getAudioContext: () => audioContext,
}));
vi.mock('#/modules/Transport/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Transport/useCases')>()),
    readNativeEngineCursorBeats: () => nativeCursor.beats,
    prepareLiveSynthOnset: prepareSynthOnset,
    prepareMonitoredSynthVoice: prepareMonitored,
}));
vi.mock('#/modules/MIDI/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/MIDI/useCases')>()),
    setMonitoredSynthVoicePort: (port: unknown) => {
        monitoredFills.push(port);
    },
    setLiveSynthOnsetPort: (port: unknown) => {
        synthOnsetPortFills.push(port);
    },
    setRecordingMidiAdmissionPort: (port: unknown) => {
        admissionPortFills.push(port);
    },
}));

async function loadFreshModules() {
    vi.resetModules();
    const [registrar, arrangement, transportStores] = await Promise.all([
        import('../registerLiveMidiInputPorts'),
        import('#/modules/Arrangement/useCases'),
        import('#/modules/Transport/stores'),
    ]);
    preparePlayingTransport(transportStores);
    return { registrar, arrangement, transportStores };
}

// A parked transport answers from its own store and never reads the clock source.
function preparePlayingTransport(transportStores: typeof import('#/modules/Transport/stores')): void {
    transportStores.transportStore.set({
        ...transportStores.defaultTransportState,
        isPlaying: true,
        tempo: 120,
        playheadPosition: 2,
    });
    transportStores.playheadClockRef.beat = 2;
    transportStores.playheadClockRef.audioTimeSeconds = 1;
    transportStores.playheadClockRef.hold = null;
    transportStores.playheadClockRef.pendingLoopSeam = null;
}

describe('registerLiveMidiInputPorts', () => {
    let modules: Awaited<ReturnType<typeof loadFreshModules>>;

    beforeEach(async () => {
        audioContext.currentTime = 0;
        nativeCursor.beats = null;
        admissionPortFills.length = 0;
        synthOnsetPortFills.length = 0;
        monitoredFills.length = 0;
        modules = await loadFreshModules();
    });

    it('leaves the gesture clock throwing until it runs, then lets a capture read it', () => {
        expect(() => modules.transportStores.captureGestureClock()).toThrow(
            'registerLiveMidiInputPorts() in src/app/registerLiveMidiInputPorts.ts'
        );

        modules.registrar.registerLiveMidiInputPorts();

        expect(() => modules.transportStores.captureGestureClock()).not.toThrow();
    });

    it('reads the audio clock and the native cursor live, not at registration', () => {
        modules.registrar.registerLiveMidiInputPorts();
        audioContext.currentTime = 4.5;

        expect(modules.transportStores.captureGestureClock().audioTimeSeconds).toBe(4.5);

        nativeCursor.beats = 12.25;

        expect(modules.transportStores.captureGestureClock().beat).toBe(12.25);
    });

    it('binds the Transport synth onset preparation', () => {
        modules.registrar.registerLiveMidiInputPorts();

        expect(synthOnsetPortFills).toEqual([prepareSynthOnset]);
        expect(monitoredFills).toEqual([prepareMonitored]);
    });

    it('fills the recording admission port with the Arrangement admission functions', () => {
        modules.registrar.registerLiveMidiInputPorts();

        expect(admissionPortFills).toEqual([
            {
                admitRecordingMidiNoteOn: modules.arrangement.admitRecordingMidiNoteOn,
                admitRecordingMidiNoteOff: modules.arrangement.admitRecordingMidiNoteOff,
                admitRecordingMidiExpression: modules.arrangement.admitRecordingMidiExpression,
                findOpenRecordingMidiAdmission: modules.arrangement.findOpenRecordingMidiAdmission,
                findOpenRecordingMidiMemberAdmission: modules.arrangement.findOpenRecordingMidiMemberAdmission,
                getRecordingMidiAdmission: modules.arrangement.getRecordingMidiAdmission,
                retireRecordingMidiAdmission: modules.arrangement.retireRecordingMidiAdmission,
                takeOwnsRecordingRoot: modules.arrangement.takeOwnsRecordingRoot,
                recordingMidiSourceBeatAt: modules.arrangement.recordingMidiSourceBeatAt,
                isRecordingMidiInputExcluded: modules.arrangement.isRecordingMidiInputExcluded,
            },
        ]);
    });
});
