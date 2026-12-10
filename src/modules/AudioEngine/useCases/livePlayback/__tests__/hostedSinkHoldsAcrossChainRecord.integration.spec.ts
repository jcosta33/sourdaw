/**
 * What the session's record of carried chains does to a sustain and a bent
 * wheel the player holds on a hosted instrument (#7685), through the live
 * input's own subscriber to that record.
 *
 * The input releases a held pedal and wheel the moment the record stops
 * carrying the device. A topology batch replaces the record whole, and when it
 * carries the same device again the player's hold must survive it. A native
 * stop parks the session, which takes no live input until the next Play, so
 * the stop releases the hold once and the player's later lift reaches nothing.
 *
 * Every other route that rewrites the record (a batch's reports, an unload's
 * release, a refused start's restore, a clear) announces the change itself, so
 * each one, with the strip still claimed, releases a hold on a device it drops.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The keyboard the live input listens on. Stubbed before the MIDI module
 * loads, because its supported-platform check reads `navigator` once at import.
 */
const keyboard = vi.hoisted(() => {
    const input = Object.assign(new EventTarget(), { id: 'keyboard-1', name: 'Keyboard', manufacturer: 'Test' });
    const access = { inputs: new Map([[input.id, input]]), outputs: new Map(), onstatechange: null };
    Object.defineProperty(navigator, 'requestMIDIAccess', {
        configurable: true,
        value: () => Promise.resolve(access),
    });
    return input;
});

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { trackStore, type Device, type Track } from '#/modules/Arrangement/stores';
import {
    destroyWebMidi,
    initWebMidi,
    midiLearnRouting,
    setMidiInputTrack,
    setRecordingMidiAdmissionPort,
    setWebMidiRuntimeEventBus,
} from '#/modules/MIDI/useCases';

import {
    type AudioGraphBackend,
    type AudioGraphCommand,
    type AudioGraphCommandBatch,
} from '../../../models/AudioGraphBackend';
import { claimCarriedStrips } from '../claimCarriedStrips';
import { clearNativeChains } from '../clearNativeChains';
import { nativeLiveGraphSession, queueOnNativeLiveGraphSession } from '../nativeLiveGraphSessionState';
import { recordNativeChainReleases } from '../recordNativeChainReleases';
import { recordNativeChains } from '../recordNativeChains';
import { replaceNativeChains } from '../replaceNativeChains';
import { restoreNativeChains } from '../restoreNativeChains';
import { stopNativeLiveGraphSession } from '../stopNativeLiveGraphSession';

const engine_double = vi.hoisted(() => ({
    context: { currentTime: 2, sampleRate: 48000, baseLatency: 0, outputLatency: 0 },
    getTrackStrip: () => undefined,
    setTrackGain: () => undefined,
    setTrackPan: () => undefined,
    setCueNativeOwned: () => undefined,
    setNativeCarriedTracks: () => undefined,
}));

vi.mock('../../../repositories/createWebAudioEngine', () => ({ audioEngine: engine_double }));

const TRACK_ID = 'track-1';
const INSTRUMENT_ID = 'hosted-1';
const PRESS_SUSTAIN = [0xb0, 64, 127];
const LIFT_SUSTAIN = [0xb0, 64, 0];
const BEND_UP = [0xe0, 0x60, 0x5d];
const BEND_CENTRE = [0xe0, 0x00, 0x40];

function hostedDevice(id: string): Device {
    return { id, name: id, type: 'external-plugin', bypassed: false, parameterValues: {}, externalInstanceId: id };
}

/** Field-identical replica of Arrangement's TrackDummy fixture: specs keep their own copy of a foreign `__tests__` helper. */
function instrumentTrack(devices: Device[]): Track {
    return {
        id: TRACK_ID,
        name: 'Track 1',
        kind: 'midi',
        muted: false,
        soloed: false,
        armed: false,
        gain: 0.8,
        pan: 0,
        color: '#ff0000',
        clips: [],
        devices,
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
        inputId: null,
        activeAlternativeId: 'alt-1',
        alternatives: [{ id: 'alt-1', name: 'Alternative 1', clips: [] }],
        vcaGroupId: null,
        midiOutputTrackId: null,
        followChordTrack: false,
        midiFx: [],
    };
}

/** No control is learning and no mapping owns a controller; one object, because the routing registers once. */
const NO_MIDI_LEARN: Parameters<typeof midiLearnRouting.configure>[0] = {
    getMidiLearnState: () => null,
    completeMidiLearn: () => {},
    applyMidiMappings: () => {},
};

/** The engine: every batch it is handed, answered as applied. */
const appliedBatches: AudioGraphCommandBatch[] = [];
const backend: AudioGraphBackend = {
    backendId: 'stub-backend',
    apply: async (batch) => {
        appliedBatches.push(batch);
        return { acceptance: 'accepted', application: 'applied', runtimeRevision: appliedBatches.length, reports: [] };
    },
    dispose: () => {},
};

function channelMessagesSent(): AudioGraphCommand[] {
    return appliedBatches.flatMap((batch) => batch.commands).filter((command) => command.kind === 'send-midi-channel');
}

/**
 * The keyboard sends one message. With no note in flight on its channel, the
 * input handles a controller or a bend as it arrives, so any send it makes is
 * on the session queue when this returns.
 */
function play(bytes: readonly number[]): void {
    keyboard.dispatchEvent(Object.assign(new Event('midimessage'), { data: new Uint8Array(bytes) }));
}

/** Every send already queued on the session reaches the engine first: the queue runs its work in order. */
async function drainSessionQueue(): Promise<void> {
    await queueOnNativeLiveGraphSession(async () => {});
}

const SUSTAIN_LIFT = expect.objectContaining({ message: { kind: 'control-change', controller: 64, value: 0 } });
const SUSTAIN_PRESS = expect.objectContaining({ message: { kind: 'control-change', controller: 64, value: 127 } });
const CENTRED_BEND = expect.objectContaining({ message: { kind: 'pitch-bend', value: 8192 } });
const BENT = expect.objectContaining({ message: { kind: 'pitch-bend', value: 12_000 } });

function carryInstrument(): void {
    claimCarriedStrips(new Set([TRACK_ID]));
    replaceNativeChains([{ kind: 'track', id: TRACK_ID, deviceIds: [INSTRUMENT_ID] }]);
}

describe('a hold on a hosted instrument across a change to the record of carried chains (#7685)', () => {
    beforeEach(async () => {
        fillAudioEngineToken();
        registerDeviceEnginePorts();
        setWebMidiRuntimeEventBus({ eventBus: { emit: () => Promise.resolve(), on: () => () => {} } });
        midiLearnRouting.configure(NO_MIDI_LEARN);
        setRecordingMidiAdmissionPort({
            isRecordingMidiInputExcluded: () => false,
            admitRecordingMidiNoteOn: () => null,
            admitRecordingMidiNoteOff: () => {},
            admitRecordingMidiExpression: () => {},
            findOpenRecordingMidiAdmission: () => undefined,
            findOpenRecordingMidiMemberAdmission: () => undefined,
            getRecordingMidiAdmission: () => undefined,
            retireRecordingMidiAdmission: () => {},
            takeOwnsRecordingRoot: () => true,
            recordingMidiSourceBeatAt: () => null,
        });
        trackStore.set({
            tracks: [instrumentTrack([hostedDevice(INSTRUMENT_ID)])],
            selectedTrackId: TRACK_ID,
            ghostClips: [],
        });
        nativeLiveGraphSession.backend = backend;
        carryInstrument();
        expect(await initWebMidi()).toBe(true);
        setMidiInputTrack(TRACK_ID);

        play(PRESS_SUSTAIN);
        play(BEND_UP);
        await drainSessionQueue();
        expect(channelMessagesSent(), 'the player holds the sustain and the bend').toEqual([SUSTAIN_PRESS, BENT]);
        appliedBatches.length = 0;
    });

    afterEach(async () => {
        destroyWebMidi();
        // The teardown releases what the test left held; let the engine take it before the session goes.
        await drainSessionQueue();
        claimCarriedStrips(new Set());
        clearNativeChains();
        nativeLiveGraphSession.backend = null;
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        appliedBatches.length = 0;
    });

    it('a replace that carries the instrument again sends it nothing, and the player’s own lift and recentre arrive', async () => {
        replaceNativeChains([{ kind: 'track', id: TRACK_ID, deviceIds: [INSTRUMENT_ID] }]);
        await drainSessionQueue();

        expect(channelMessagesSent()).toEqual([]);

        play(LIFT_SUSTAIN);
        play(BEND_CENTRE);
        await drainSessionQueue();

        expect(channelMessagesSent()).toEqual([SUSTAIN_LIFT, CENTRED_BEND]);
    });

    it('a replace that drops the instrument releases its pedal and wheel once', async () => {
        replaceNativeChains([{ kind: 'track', id: TRACK_ID, deviceIds: [] }]);
        await drainSessionQueue();

        expect(channelMessagesSent()).toEqual([SUSTAIN_LIFT, CENTRED_BEND]);
    });

    it('a batch whose report no longer holds the instrument releases its pedal and wheel once', async () => {
        recordNativeChains([{ kind: 'track', id: TRACK_ID, deviceIds: [] }]);
        await drainSessionQueue();

        expect(channelMessagesSent()).toEqual([SUSTAIN_LIFT, CENTRED_BEND]);
    });

    it('an unload release that narrows the instrument off its strip releases its pedal and wheel once', async () => {
        await recordNativeChainReleases([{ id: TRACK_ID, deviceIds: [] }]);
        await drainSessionQueue();

        expect(channelMessagesSent()).toEqual([SUSTAIN_LIFT, CENTRED_BEND]);
    });

    it('restoring a record that does not hold the instrument releases its pedal and wheel once', async () => {
        restoreNativeChains({ nativeChainByStripId: new Map(), grandBoulePreviewTargetsByStripId: new Map() });
        await drainSessionQueue();

        expect(channelMessagesSent()).toEqual([SUSTAIN_LIFT, CENTRED_BEND]);
    });

    it('clearing the record while the strip is still claimed releases the pedal and wheel once', async () => {
        clearNativeChains();
        await drainSessionQueue();

        expect(channelMessagesSent()).toEqual([SUSTAIN_LIFT, CENTRED_BEND]);
    });

    it('a native stop releases the pedal and wheel once, and the parked session takes none of the player’s input', async () => {
        expect(await stopNativeLiveGraphSession({ positionSeconds: 0 })).toEqual({ outcome: 'stopped' });
        await drainSessionQueue();

        expect(channelMessagesSent()).toEqual([SUSTAIN_LIFT, CENTRED_BEND]);

        play(LIFT_SUSTAIN);
        play(BEND_CENTRE);
        // The next Play carries the instrument again; what the player sends then is the first to reach it.
        carryInstrument();
        play(PRESS_SUSTAIN);
        play(BEND_UP);
        await drainSessionQueue();

        expect(channelMessagesSent(), 'the lift and recentre sent while parked reached nothing').toEqual([
            SUSTAIN_LIFT,
            CENTRED_BEND,
            SUSTAIN_PRESS,
            BENT,
        ]);
    });
});
