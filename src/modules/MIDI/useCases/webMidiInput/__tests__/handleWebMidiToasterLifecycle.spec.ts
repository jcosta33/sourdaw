import { beforeEach, describe, expect, it, vi } from 'vitest';

import { activeRecordingRef, trackStore, type Track } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';

import { createWebMidiNoteKey } from '../../../models/WebMidiTypes';

const targetTrackId = vi.hoisted(() => ({ value: 'child-a-0' }));
const ensureTrackStrip = vi.hoisted(() => vi.fn());
const getTrackStrip = vi.hoisted(() => vi.fn());

vi.mock('../../../repositories/webMidi/getMpeEnabled', () => ({
    getMpeEnabled: () => false,
}));

vi.mock('../../../repositories/webMidi/getTargetTrackId', () => ({
    getTargetTrackId: () => targetTrackId.value,
}));

vi.mock('../recordingMidiAdmissionPort', () => ({
    recordingMidiAdmissionPort: {
        getRecordingMidiAdmission: () => undefined,
        retireRecordingMidiAdmission: () => undefined,
        takeOwnsRecordingRoot: () => true,
        isRecordingMidiInputExcluded: () => false,
        admitRecordingMidiNoteOn: () => null,
        admitRecordingMidiNoteOff: () => undefined,
        findOpenRecordingMidiAdmission: () => undefined,
    },
}));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/AudioEngine/useCases')>();
    const engine_double = {
        context: {
            currentTime: 2,
            sampleRate: 48000,
            baseLatency: 0,
            outputLatency: 0,
        },
        ensureTrackStrip,
        getTrackStrip,
    };
    return {
        ...actual,
        resolveStoredControllerHosting: actual.resolveStoredControllerHosting,
        findPadOutputHost: actual.findPadOutputHost,
        hasPadOutputHost: actual.hasPadOutputHost,
        findMidiTransformDevice: actual.findMidiTransformDevice,
        isMidiTransformDevice: actual.isMidiTransformDevice,
        isBypassedNoteReceiver: actual.isBypassedNoteReceiver,
        resolveDrumKitBy: actual.resolveDrumKitBy,
        resolveDrumKitOutputGain: actual.resolveDrumKitOutputGain,
        resolveDrumKitVoice: actual.resolveDrumKitVoice,
        readSoloWithheldPadIndexes: actual.readSoloWithheldPadIndexes,
        resolveLiveNoteControls: actual.resolveLiveNoteControls,
        resolveNoteReceivingInstrument: actual.resolveNoteReceivingInstrument,
        builtinSynthVoice: { read: vi.fn() },
        writeNativeBuiltinParameters: vi.fn(),
        applyNoteExpression: vi.fn(),
        startFaustNote: vi.fn(),
        takesCarriedNativeNotes: vi.fn(() => false),
        AudioEngineToken: engine_double,
        readAudioEngine: () => engine_double,
        getCompensationDelay: () => 0,
        getMixLatencySeconds: () => 0,
        getDefaultBendRangeSemitones: () => 48,
        getFactoryDrumKitByIndex: () => null,
        isDeviceCarriedByNativeSession: () => false,
        sendNativeLiveMidiChannel: async () => true,
        releaseNativeLiveHolds: async () => undefined,
        discardNativeLiveHoldReleases: async () => undefined,
        sendNativeLiveMidiControl: async () => true,
        sendNativeLiveMidiNote: async () => true,
    };
});

const { handleWebMidiNoteOn } = await import('../handleWebMidiNoteOn');
const { handleWebMidiNoteOff } = await import('../handleWebMidiNoteOff');
const { activeNotes, channelToNote } = await import('../../../repositories/webMidi/state');

/**
 * Frame a live pad hit lands on with the harness clock at 2 s / 48 kHz and no
 * event timestamp: the arrival frame plus the one-render-quantum scheduling
 * budget `resolveInputDispatchFrame` applies (audit MD-1).
 */
const LIVE_DISPATCH_FRAME = 96_128;

type NoteOnDependencies = Parameters<typeof handleWebMidiNoteOn._factory>[0];
type NoteOffDependencies = Parameters<typeof handleWebMidiNoteOff._factory>[0];

type TestTrack = {
    id: string;
    parentId: string | null;
    devices: Array<{ id: string; type: string }>;
    clips: never[];
    armed: boolean;
};

const parentA: TestTrack = {
    id: 'parent-a',
    parentId: null,
    devices: [{ id: 'toaster-a', type: 'toaster' }],
    clips: [],
    armed: false,
};
const childA0: TestTrack = {
    id: 'child-a-0',
    parentId: 'parent-a',
    devices: [],
    clips: [],
    armed: false,
};
const childA1: TestTrack = {
    id: 'child-a-1',
    parentId: 'parent-a',
    devices: [],
    clips: [],
    armed: false,
};
const parentB: TestTrack = {
    id: 'parent-b',
    parentId: null,
    devices: [{ id: 'toaster-b', type: 'toaster' }],
    clips: [],
    armed: false,
};
const childB0: TestTrack = {
    id: 'child-b-0',
    parentId: 'parent-b',
    devices: [],
    clips: [],
    armed: false,
};

const trackState = {
    value: {
        tracks: [parentA, childA0, childA1, parentB, childB0],
        selectedTrackId: 'child-a-0',
    },
};

function makeNoteOffDependencies(): NoteOffDependencies {
    return {
        getMixLatencySeconds: () => 0,
        getTrackStoreState: () => trackState.value,
        getTransportStoreValue: () => ({ isRecording: false }),
        playheadPositionRef: { current: 0 },
        createMidiNote: () => ({
            id: 'recorded-note',
            pitch: 60,
            startBeat: 0,
            duration: 1,
            velocity: 100,
        }),
        appendRecordedMidiNote: () => {},
        bufferRecordedMidiNote: () => {},
        getSynthParamsForTrack: () => ({ release: 0.3 }),
        processRealtimeMidiInput: () => Promise.resolve([]),
        stepRecordNoteOff: () => {},
        eventBus: { emit: () => Promise.resolve(), on: () => () => {} },
    };
}

function makeNoteOnDependencies(
    noteOff: (channel: number, note: number, velocity?: number) => Promise<void>
): NoteOnDependencies {
    return {
        getTrackStoreState: () => trackState.value,
        getTransportStoreValue: () => ({ isRecording: false }),
        playheadPositionRef: { current: 0 },
        stepRecordNoteOn: () => {},
        processRealtimeMidiInput: () => Promise.resolve([]),
        getSynthParamsForTrack: () => ({ detune: 0, release: 0.3 }),
        scheduleNote: () => null,
        scheduleKitNote: () => null,
        getDrumKitByIndex: () => null,
        getDrumKitDefByIndex: () => null,
        scheduleDrumKitNote: () => {},
        eventBus: { emit: () => Promise.resolve(), on: () => () => {} },
        handleWebMidiNoteOff: noteOff,
        isDeviceCarriedByNativeSession: () => false,
        sendNativeLiveMidiNote: () => Promise.resolve(true),
    };
}

type ToasterNoteOnCall = (
    pad: number,
    velocity: number,
    midiNote?: number,
    sampleFrameOrOptions?: number | { sampleFrame?: number; channel?: number; voiceId?: number }
) => void;

type ToasterNoteOffCall = (pad: number, sampleFrame?: number, channel?: number, voiceId?: number) => void;

function installToasterStrips() {
    const toasterANoteOn = vi.fn<ToasterNoteOnCall>();
    const toasterANoteOff = vi.fn<ToasterNoteOffCall>();
    const toasterBNoteOn = vi.fn<ToasterNoteOnCall>();
    const toasterBNoteOff = vi.fn<ToasterNoteOffCall>();
    const strips = new Map([
        [
            'parent-a',
            {
                gainNode: {},
                deviceNodes: [
                    {
                        type: 'toaster',
                        deviceId: 'toaster-a',
                        toasterControls: { noteOn: toasterANoteOn, noteOff: toasterANoteOff },
                    },
                ],
            },
        ],
        [
            'parent-b',
            {
                gainNode: {},
                deviceNodes: [
                    {
                        type: 'toaster',
                        deviceId: 'toaster-b',
                        toasterControls: { noteOn: toasterBNoteOn, noteOff: toasterBNoteOff },
                    },
                ],
            },
        ],
    ]);
    ensureTrackStrip.mockImplementation((trackId: string) => strips.get(trackId));
    getTrackStrip.mockImplementation((trackId: string) => strips.get(trackId));
    return { toasterANoteOn, toasterANoteOff, toasterBNoteOn, toasterBNoteOff };
}

/** Publishes kit A to the project store, which is where the solo is read from. */
function publishKitA({ soloed = [], soloSafe = [] }: { soloed?: string[]; soloSafe?: string[] }): void {
    const track = (id: string, kind: Track['kind'], over: Partial<Track>): Track => ({
        ...createTrack({ id, name: id, kind, withoutDefaultDevice: true }),
        ...over,
        soloed: soloed.includes(id),
        soloSafe: soloSafe.includes(id),
    });
    const pad = { parentId: 'parent-a', outputId: 'parent-a' };
    trackStore.set({
        tracks: [
            track('parent-a', 'folder', {
                devices: [{ id: 'toaster-a', name: 'Toaster', type: 'toaster', bypassed: false, parameterValues: {} }],
            }),
            track('child-a-0', 'midi', pad),
            track('child-a-1', 'midi', pad),
        ],
        selectedTrackId: null,
        ghostClips: [],
    });
}

const SOLO_CASES = [
    { name: 'pad 1 is soloed', soloed: ['child-a-1'], soloSafe: [], pads: [1] },
    { name: 'nothing is soloed', soloed: [], soloSafe: [], pads: [0, 1] },
    { name: 'the kit is Solo Safe', soloed: ['child-a-1'], soloSafe: ['parent-a'], pads: [0, 1] },
];

/** A rack that plays back the key it was given. */
const echo = async ({ note, channel, isNoteOn }: { note: number; channel: number; isNoteOn: boolean }) => [
    {
        kind: { type: isNoteOn ? ('noteOn' as const) : ('noteOff' as const), channel, note, velocity: 100 },
        timeSamples: 0,
    },
];

describe('Web MIDI Toaster note lifecycle', () => {
    beforeEach(() => {
        activeRecordingRef.current = [];
        activeNotes.clear();
        channelToNote.clear();
        ensureTrackStrip.mockReset();
        getTrackStrip.mockReset();
        targetTrackId.value = 'child-a-0';
        trackState.value = {
            tracks: [parentA, childA0, childA1, parentB, childB0],
            selectedTrackId: 'child-a-0',
        };
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
    });

    it.each(SOLO_CASES)('starts pads $pads from the pad tracks when $name', async ({ soloed, soloSafe, pads }) => {
        const { toasterANoteOn } = installToasterStrips();
        const noteOn = handleWebMidiNoteOn._factory(
            makeNoteOnDependencies(handleWebMidiNoteOff._factory(makeNoteOffDependencies()))
        );
        publishKitA({ soloed, soloSafe });

        targetTrackId.value = 'child-a-0';
        await noteOn(1, 61, 100);
        targetTrackId.value = 'child-a-1';
        await noteOn(2, 61, 100);

        expect(toasterANoteOn.mock.calls.map(([pad]) => pad)).toEqual(pads);
    });

    it.each(SOLO_CASES)('starts pads $pads from kit folder keys when $name', async ({ soloed, soloSafe, pads }) => {
        const { toasterANoteOn } = installToasterStrips();
        const noteOn = handleWebMidiNoteOn._factory(
            makeNoteOnDependencies(handleWebMidiNoteOff._factory(makeNoteOffDependencies()))
        );
        publishKitA({ soloed, soloSafe });
        targetTrackId.value = 'parent-a';

        await noteOn(1, 36, 100);
        await noteOn(2, 37, 100);

        expect(toasterANoteOn.mock.calls.map(([pad]) => pad)).toEqual(pads);
    });

    it('records a withheld note and sends no release for it', async () => {
        const { toasterANoteOn, toasterANoteOff } = installToasterStrips();
        const appendRecordedMidiNote = vi.fn();
        const recording = () => ({ isRecording: true });
        trackState.value.tracks = [
            parentA,
            { ...childA0, armed: true, clips: [{ id: 'take', type: 'midi', startBeat: 0, endBeat: 8 }] },
            childA1,
        ] as TestTrack[];
        activeRecordingRef.current = ['take'];
        const noteOff = handleWebMidiNoteOff._factory({
            ...makeNoteOffDependencies(),
            getTransportStoreValue: recording,
            appendRecordedMidiNote,
        });
        const noteOn = handleWebMidiNoteOn._factory({
            ...makeNoteOnDependencies(noteOff),
            getTransportStoreValue: recording,
        });
        publishKitA({ soloed: ['child-a-1'] });

        await noteOn(1, 61, 100);
        await noteOff(1, 61);

        expect(toasterANoteOn).not.toHaveBeenCalled();
        expect(toasterANoteOff).not.toHaveBeenCalled();
        expect(appendRecordedMidiNote).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ clipId: 'take' }));
    });

    it('releases a pad that was sounding when the solo started', async () => {
        const { toasterANoteOff } = installToasterStrips();
        const noteOff = handleWebMidiNoteOff._factory(makeNoteOffDependencies());
        const noteOn = handleWebMidiNoteOn._factory(makeNoteOnDependencies(noteOff));
        publishKitA({});
        await noteOn(1, 61, 100);
        publishKitA({ soloed: ['child-a-1'] });

        await noteOff(1, 61);

        expect(toasterANoteOff).toHaveBeenCalledExactlyOnceWith(0, undefined, 1, expect.any(Number));
    });

    it.each(SOLO_CASES)(
        'starts and releases pads $pads from Yeast-generated notes when $name',
        async ({ soloed, soloSafe, pads }) => {
            const { toasterANoteOn, toasterANoteOff } = installToasterStrips();
            const yeastKit = {
                ...parentA,
                devices: [{ id: 'yeast-a', type: 'yeast' }, ...parentA.devices],
            };
            trackState.value.tracks = [yeastKit, childA0, childA1];
            const noteOff = handleWebMidiNoteOff._factory({
                ...makeNoteOffDependencies(),
                processRealtimeMidiInput: echo,
            });
            const noteOn = handleWebMidiNoteOn._factory({
                ...makeNoteOnDependencies(noteOff),
                processRealtimeMidiInput: echo,
            });
            publishKitA({ soloed, soloSafe });

            targetTrackId.value = 'child-a-0';
            await noteOn(1, 61, 100);
            targetTrackId.value = 'child-a-1';
            await noteOn(2, 61, 100);
            await noteOff(1, 61);
            await noteOff(2, 61);

            expect(toasterANoteOn.mock.calls.map(([pad]) => pad)).toEqual(pads);
            expect(toasterANoteOff.mock.calls.map(([pad]) => pad)).toEqual(pads);
        }
    );

    it('starts only the soloed pad from Yeast-generated notes of kit folder keys', async () => {
        const { toasterANoteOn, toasterANoteOff } = installToasterStrips();
        const yeastKit = {
            ...parentA,
            devices: [{ id: 'yeast-a', type: 'yeast' }, ...parentA.devices],
        };
        trackState.value.tracks = [yeastKit, childA0, childA1];
        const noteOff = handleWebMidiNoteOff._factory({
            ...makeNoteOffDependencies(),
            processRealtimeMidiInput: echo,
        });
        const noteOn = handleWebMidiNoteOn._factory({
            ...makeNoteOnDependencies(noteOff),
            processRealtimeMidiInput: echo,
        });
        publishKitA({ soloed: ['child-a-1'] });
        targetTrackId.value = 'parent-a';

        await noteOn(1, 36, 100);
        await noteOn(2, 37, 100);
        await noteOff(1, 36);
        await noteOff(2, 37);

        expect(toasterANoteOn.mock.calls.map(([pad]) => pad)).toEqual([1]);
        expect(toasterANoteOff.mock.calls.map(([pad]) => pad)).toEqual([1]);
    });

    it('releases the exact resolved pad after selection changes and the source track is removed', async () => {
        const { toasterANoteOn, toasterANoteOff, toasterBNoteOff } = installToasterStrips();
        const noteOff = handleWebMidiNoteOff._factory(makeNoteOffDependencies());
        const noteOn = handleWebMidiNoteOn._factory(makeNoteOnDependencies(noteOff));

        await noteOn(1, 61, 100);

        expect(toasterANoteOn).toHaveBeenCalledWith(0, 100, 61, {
            sampleFrame: LIVE_DISPATCH_FRAME,
            channel: 1,
            voiceId: expect.any(Number),
        });
        expect(activeNotes.get(createWebMidiNoteKey(1, 61))).toEqual(
            expect.objectContaining({
                trackId: 'child-a-0',
                instrumentTrackId: 'parent-a',
                toasterRoute: { deviceId: 'toaster-a', pad: 0 },
            })
        );

        trackState.value = {
            tracks: [parentA, parentB, childB0],
            selectedTrackId: 'child-b-0',
        };
        await noteOff(1, 61);

        expect(toasterANoteOff).toHaveBeenCalledExactlyOnceWith(0, undefined, 1, expect.any(Number));
        expect(toasterBNoteOff).not.toHaveBeenCalled();
        expect(activeNotes.size).toBe(0);
    });

    it('keeps same-pitch child-pad routes distinct across channels and parents', async () => {
        const { toasterANoteOn, toasterANoteOff, toasterBNoteOn, toasterBNoteOff } = installToasterStrips();
        const noteOff = handleWebMidiNoteOff._factory(makeNoteOffDependencies());
        const noteOn = handleWebMidiNoteOn._factory(makeNoteOnDependencies(noteOff));

        targetTrackId.value = 'child-a-1';
        await noteOn(1, 61, 90);
        targetTrackId.value = 'child-b-0';
        await noteOn(2, 61, 80);

        expect(toasterANoteOn).toHaveBeenCalledWith(1, 90, 61, {
            sampleFrame: LIVE_DISPATCH_FRAME,
            channel: 1,
            voiceId: expect.any(Number),
        });
        expect(toasterBNoteOn).toHaveBeenCalledWith(0, 80, 61, {
            sampleFrame: LIVE_DISPATCH_FRAME,
            channel: 2,
            voiceId: expect.any(Number),
        });

        trackState.value.selectedTrackId = 'child-a-0';
        await noteOff(2, 61);
        await noteOff(1, 61);

        expect(toasterANoteOff).toHaveBeenCalledExactlyOnceWith(1, undefined, 1, expect.any(Number));
        expect(toasterBNoteOff).toHaveBeenCalledExactlyOnceWith(0, undefined, 2, expect.any(Number));
    });

    it('settles the stored route before a same-key retrigger replaces it', async () => {
        const { toasterANoteOn, toasterANoteOff } = installToasterStrips();
        const noteOff = handleWebMidiNoteOff._factory(makeNoteOffDependencies());
        const noteOn = handleWebMidiNoteOn._factory(makeNoteOnDependencies(noteOff));

        await noteOn(4, 61, 100);
        targetTrackId.value = 'child-a-1';
        await noteOn(4, 61, 110);

        expect(toasterANoteOn.mock.calls.map(([pad]) => pad)).toEqual([0, 1]);
        expect(toasterANoteOff.mock.calls.map(([pad]) => pad)).toEqual([0]);
        expect(activeNotes.get(createWebMidiNoteKey(4, 61))).toEqual(
            expect.objectContaining({
                trackId: 'child-a-1',
                instrumentTrackId: 'parent-a',
                toasterRoute: { deviceId: 'toaster-a', pad: 1 },
            })
        );
    });
});
