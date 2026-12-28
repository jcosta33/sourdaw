import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { asAudioNode, createMockAudioNode } from '#/helpers/__tests__/audioContext.mock';
import { type Track } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';
import { registerFaustDSP } from '#/modules/PluginHost/useCases';
import * as synthVoices from '#/modules/Synth/useCases';
import {
    scheduleDrumKitNote as scheduleDrumKitNoteReal,
    getDrumKitDefByIndex as getDrumKitDefByIndexReal,
    scheduleKitNote as scheduleKitNoteReal,
} from '#/modules/Synth/useCases';
import { dbToGain } from '#/utils/audioLevelLaw';

import { createAudioPreviewIntents } from '../../services/audioPreview/createAudioPreviewIntents';
import { getDrumKitByIndex as getDrumKitByIndexReal } from '../audioEngineQueries/getDrumKitByIndex';
import { playAuditionNote } from '../audition';
import { createAudioEngine } from '../engineAccess/createAudioEngine';
import { startFaustNote as startFaustNoteReal } from '../faustScheduler/startFaustNote';
import { builtinSynthVoice } from '../scheduling/builtinSynthVoice';

import type { AudioEngine, BuiltinDeviceNode, TrackChannelStrip } from '../../models/AudioEngineState';

// The voices this spec's notes sound through, as the composition root registers them.
builtinSynthVoice.configure(synthVoices);

const scheduleDrumKitNote = vi.mocked(scheduleDrumKitNoteReal);
const getDrumKitDefByIndex = vi.mocked(getDrumKitDefByIndexReal);
const scheduleKitNote = vi.mocked(scheduleKitNoteReal);
// Real AudioEngine lookup over the real factory table: the regression oracle
// must observe the production kit data the fallback resolves, not a stub.
const getDrumKitByIndex = vi.mocked(getDrumKitByIndexReal);
const startFaustNote = vi.mocked(startFaustNoteReal);

/**
 * Registered through the real `registerFaustDSP` so the `isInstrument` flag under
 * test is the one production records, not a stubbed lookup.
 */
const PASSTHROUGH_DSP = 'process = _,_;';
const FAUST_INSTRUMENT_TYPE = registerFaustDSP('Osc', PASSTHROUGH_DSP, [], true).id;
const FAUST_EFFECT_TYPE = registerFaustDSP('Audition Fixture Reverb', PASSTHROUGH_DSP, [], false).id;

/** The production 808 definition, so a drum receiver would have a real kit to voice. */
const { getDrumKitDefByIndex: productionDrumKitDefByIndex } =
    await vi.importActual<typeof import('#/modules/Synth/useCases')>('#/modules/Synth/useCases');
const KIT_808_DEF = productionDrumKitDefByIndex(0);

type DrumKitDef = NonNullable<ReturnType<typeof getDrumKitDefByIndexReal>>;

function toAudioParam(param: ReturnType<typeof createMockAudioNode<'gain'>>['gain']): AudioParam {
    return { ...param, setValueCurveAtTime: vi.fn() };
}

function createTestGainNode(): GainNode {
    const node = createMockAudioNode('gain');
    return { ...node, gain: toAudioParam(node.gain) };
}

function createTestStereoPannerNode(): StereoPannerNode {
    const node = createMockAudioNode('stereo-panner');
    return { ...node, pan: toAudioParam(node.pan) };
}

function createTestTrackStrip(trackId: string, deviceNodes: BuiltinDeviceNode[] = []): TrackChannelStrip {
    return {
        trackId,
        preFaderTap: createTestGainNode(),
        gainNode: createTestGainNode(),
        faderNode: createTestGainNode(),
        vcaGainNode: createTestGainNode(),
        postFaderGain: createTestGainNode(),
        panNode: createTestStereoPannerNode(),
        meterNode: null,
        analyserNode: createMockAudioNode('analyser'),
        carrierGate: createTestGainNode(),
        postFaderSendGate: createTestGainNode(),
        preFaderSendGate: createTestGainNode(),
        muted: false,
        nativeCarried: false,
        directOutputMuted: false,
        soloGated: false,
        soloed: false,
        deviceNodes,
        midiFxNodes: [],
        meterBuffer: new Float32Array(0),
    };
}

function createDeviceNodeBase(deviceId: string, type: string): BuiltinDeviceNode {
    const node = createMockAudioNode('gain');
    return { deviceId, type, nodes: [node], inputNode: node, outputNode: node };
}

function createToasterDeviceNode(
    deviceId: string,
    type: string,
    controls: Pick<NonNullable<BuiltinDeviceNode['toasterControls']>, 'ready' | 'noteOn' | 'noteOff'>
): BuiltinDeviceNode {
    return {
        ...createDeviceNodeBase(deviceId, type),
        toasterControls: {
            ...controls,
            scheduleHit: vi.fn(),
            cancelScheduled: vi.fn(),
            allNotesOff: vi.fn(),
            setFillActive: vi.fn(),
            setParam: vi.fn(),
            setPadParam: vi.fn(),
            setPadDryRouted: vi.fn(),
            setBypass: vi.fn(),
            destroy: vi.fn(),
        },
    };
}

function createFermenterDeviceNode(
    deviceId: string,
    type: string,
    controls: Pick<NonNullable<BuiltinDeviceNode['fermenterControls']>, 'ready' | 'noteOn' | 'noteOff'>
): BuiltinDeviceNode {
    return {
        ...createDeviceNodeBase(deviceId, type),
        fermenterControls: {
            ...controls,
            noteExpression: vi.fn(),
            allNotesOff: vi.fn(),
            setParam: vi.fn(),
            setBypass: vi.fn(),
            destroy: vi.fn(),
        },
    };
}

function createGrandBouleDeviceNode(
    deviceId: string,
    type: string,
    controls: Pick<NonNullable<BuiltinDeviceNode['grandBouleControls']>, 'ready' | 'noteOn' | 'noteOff'>
): BuiltinDeviceNode {
    return {
        ...createDeviceNodeBase(deviceId, type),
        grandBouleControls: {
            ...controls,
            noteExpression: vi.fn(),
            setParam: vi.fn(),
            setSustain: vi.fn(),
            setUnaCorda: vi.fn(),
            setSostenuto: vi.fn(),
            noteOnMidi2: vi.fn(),
            setTemperament: vi.fn(),
            allNotesOff: vi.fn(),
            startPreviewNote: vi.fn(),
            setBypass: vi.fn(),
            destroy: vi.fn(),
        },
    };
}

function createLevainDeviceNode(
    deviceId: string,
    type: string,
    controls: Pick<NonNullable<BuiltinDeviceNode['levainControls']>, 'ready' | 'noteOn' | 'noteOff'>
): BuiltinDeviceNode {
    return {
        ...createDeviceNodeBase(deviceId, type),
        levainControls: {
            ...controls,
            noteExpression: vi.fn(),
            allNotesOff: vi.fn(),
            handleCc: vi.fn(),
            setParam: vi.fn(),
            setBypass: vi.fn(),
            destroy: vi.fn(),
        },
    };
}

function createCrumbsDeviceNode(
    deviceId: string,
    type: string,
    controls: Pick<NonNullable<BuiltinDeviceNode['crumbsControls']>, 'ready' | 'noteOn' | 'noteOff'>
): BuiltinDeviceNode {
    return {
        ...createDeviceNodeBase(deviceId, type),
        crumbsControls: {
            ...controls,
            startPadAudition: vi.fn(),
            allNotesOff: vi.fn(),
            setParam: vi.fn(),
            setMode: vi.fn(),
            setBypass: vi.fn(),
            destroy: vi.fn(),
        },
    };
}

const { mocks } = vi.hoisted(() => {
    const previewIntents: {
        current: ReturnType<
            typeof import('../../services/audioPreview/createAudioPreviewIntents').createAudioPreviewIntents
        > | null;
    } = { current: null };
    const previewReady: { current: Promise<void> | undefined } = { current: undefined };
    const cancelScheduledValues = vi.fn();
    const setTargetAtTime = vi.fn();
    const stop = vi.fn();
    const synthParams = { release: 0.3 };
    const trackStrips = new Map<string, TrackChannelStrip>();
    const defaultStrip: { current: TrackChannelStrip | null } = { current: null };
    const ensureTrackStrip = vi.fn((trackId: string) => {
        const existing = trackStrips.get(trackId);
        if (existing) {
            return existing;
        }
        if (defaultStrip.current === null) {
            throw new Error('The default track strip fixture is unavailable.');
        }
        return defaultStrip.current;
    });

    const trackStoreValue: unknown = null;

    return {
        mocks: {
            previewIntents,
            previewReady,
            trackStoreValue,
            synthParams,
            defaultStrip,
            trackStrips,
            ensureTrackStrip,
            cancelScheduledValues,
            setTargetAtTime,
            stop,
            getSynthParamsFromDevices: vi.fn(() => synthParams),
            // Factory-kit fallback voice dispatch (issue #3725). The mock returns
            // the same `_env`-carrying shape the real scheduleKitNote produces
            // through the builtin synth scheduler.
            scheduleKitNote: vi.fn<() => (OscillatorNode & { _env: GainNode }) | null>(() => null),
            // scheduleNote always attaches the amplitude-envelope GainNode as
            // `_env` (see the built-in synth scheduler). The audition note-off applies the
            // exponential smooth release through it.
            scheduleNote: vi.fn<() => OscillatorNode & { _env: GainNode }>(),
        },
    };
});

function createMockOscillatorWithEnv(): OscillatorNode & { _env: GainNode } {
    const envBase = createMockAudioNode('gain');
    const env: GainNode = {
        ...envBase,
        gain: {
            ...toAudioParam(envBase.gain),
            cancelScheduledValues: mocks.cancelScheduledValues,
            setTargetAtTime: mocks.setTargetAtTime,
        },
    };
    const osc = createMockAudioNode('oscillator');
    return {
        ...osc,
        frequency: toAudioParam(osc.frequency),
        detune: toAudioParam(osc.detune),
        stop: mocks.stop,
        _env: env,
    };
}

const defaultTrackStrip = createTestTrackStrip('default');
mocks.defaultStrip.current = defaultTrackStrip;
mocks.scheduleKitNote.mockImplementation(createMockOscillatorWithEnv);
mocks.scheduleNote.mockImplementation(createMockOscillatorWithEnv);
mocks.previewIntents.current = createAudioPreviewIntents();

const baseAudioEngine = createAudioEngine();
const audioEngine: AudioEngine = {
    ...baseAudioEngine,
    context: { ...baseAudioEngine.context, currentTime: 0 },
    ensureTrackStrip: mocks.ensureTrackStrip,
    beginAudioPreviewIntent: () => {
        const registry = mocks.previewIntents.current;
        if (registry === null) {
            throw new Error('The real preview intent fixture is unavailable.');
        }
        const intent = registry.beginOrdinary();
        if (mocks.previewReady.current === undefined) {
            return intent;
        }
        return { ...intent, ready: mocks.previewReady.current };
    },
};

vi.mock('#/modules/Synth/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Synth/useCases')>();
    return {
        ...actual,
        getDrumKitDefByIndex: vi.fn(() => null),
        scheduleDrumKitNote: vi.fn(),
        scheduleKitNote: mocks.scheduleKitNote,
        scheduleNote: mocks.scheduleNote,
        getSynthParamsFromDevices: mocks.getSynthParamsFromDevices,
    };
});

vi.mock('../faustScheduler/startFaustNote', () => ({
    startFaustNote: vi.fn(() => () => {}),
}));

vi.mock('#/modules/Arrangement/stores', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Arrangement/stores')>();
    return {
        ...actual,
        trackStore: {
            get value() {
                return mocks.trackStoreValue;
            },
        },
    };
});

describe('playAuditionNote', () => {
    beforeEach(() => {
        fillAudioEngineToken(audioEngine);
        mocks.previewIntents.current?.dispose();
        mocks.previewIntents.current = createAudioPreviewIntents();
        mocks.previewReady.current = undefined;
        mocks.trackStoreValue = null;
        mocks.trackStrips.clear();
        mocks.ensureTrackStrip.mockClear();
        mocks.cancelScheduledValues.mockClear();
        mocks.setTargetAtTime.mockClear();
        mocks.stop.mockClear();
        mocks.scheduleNote.mockClear();
        mocks.getSynthParamsFromDevices.mockClear();
    });

    it('cannot start a stopped pending note after actual restoration settles', async () => {
        let restore = () => {};
        const readiness = new Promise<void>((resolve) => {
            restore = resolve;
        });
        mocks.previewReady.current = readiness;
        const stop = playAuditionNote('track-a', 60, 100);
        expect(mocks.ensureTrackStrip).not.toHaveBeenCalled();
        stop();
        restore();
        await readiness;
        expect(mocks.ensureTrackStrip).not.toHaveBeenCalled();
        expect(mocks.scheduleNote).not.toHaveBeenCalled();
    });

    it('a newer exclusive intent cancels pending preparation and only its own sounding notes', async () => {
        playAuditionNote('track-a', 60, 100);
        expect(mocks.scheduleNote).toHaveBeenCalledTimes(1);
        let restore = () => {};
        const readiness = new Promise<void>((resolve) => {
            restore = resolve;
        });
        mocks.previewReady.current = readiness;
        playAuditionNote('track-a', 64, 100);
        const exclusive = mocks.previewIntents.current?.beginExclusive();
        expect(exclusive?.isCurrent()).toBe(true);
        expect(mocks.stop).toHaveBeenCalledTimes(1);
        restore();
        await readiness;
        expect(mocks.scheduleNote).toHaveBeenCalledTimes(1);
        expect(mocks.ensureTrackStrip).toHaveBeenCalledTimes(1);
    });

    it('stopping one inherited child preserves its group and permits the later note', () => {
        const group = mocks.previewIntents.current?.beginOrdinary();
        if (group === undefined) {
            throw new Error('The actual group registry must be installed.');
        }
        const first = playAuditionNote('track-a', 60, 100, group);
        first();
        expect(group.isCurrent()).toBe(true);
        expect(mocks.stop).toHaveBeenCalledTimes(1);
        const later = playAuditionNote('track-a', 64, 80, group);
        expect(mocks.scheduleNote).toHaveBeenCalledTimes(2);
        expect(group.isCurrent()).toBe(true);
        group.release();
        expect(mocks.stop).toHaveBeenCalledTimes(2);
        later();
        expect(mocks.stop).toHaveBeenCalledTimes(2);
    });

    it('falls back to scheduled note when track is missing', () => {
        mocks.trackStoreValue = null;
        playAuditionNote('track-a', 60, 100);
        expect(mocks.scheduleNote).toHaveBeenCalledWith(
            audioEngine.context,
            defaultTrackStrip.gainNode,
            60,
            0,
            60,
            100,
            mocks.synthParams
        );
    });

    it('uses track devices to derive synth params when track exists', () => {
        const trackDevices = [
            {
                id: 'synth-device',
                type: 'builtin-poly-synth',
                parameterValues: { attack: 0.1, release: 0.2 },
            },
        ];
        mocks.trackStoreValue = {
            tracks: [{ id: 'track-a', devices: trackDevices, parentId: null }],
        };
        playAuditionNote('track-a', 60, 100);
        expect(mocks.getSynthParamsFromDevices).toHaveBeenCalledWith(trackDevices);
    });

    it('applies the exponential smooth release through _env on note-off (not a hard stop)', () => {
        // Regression: scheduleNote now attaches _env, so the note-off must run
        // the smooth release (cancel + setTargetAtTime) before stopping the
        // oscillator. Before the fix _env was never set and this branch was dead.
        mocks.trackStoreValue = null;
        const stopNote = playAuditionNote('track-a', 60, 100);
        stopNote();

        expect(mocks.cancelScheduledValues).toHaveBeenCalledTimes(1);
        expect(mocks.setTargetAtTime).toHaveBeenCalledTimes(1);
        // setTargetAtTime(target=0, startTime, timeConstant=release/3)
        expect(mocks.setTargetAtTime).toHaveBeenCalledWith(0, expect.any(Number), 0.3 / 3);
        // The oscillator still stops after the release tail.
        expect(mocks.stop).toHaveBeenCalledTimes(1);
    });

    it.each([
        [36, 0],
        [50, 14],
        [51, 15],
        [60, 0],
        [74, 14],
        [75, 15],
    ])('auditions parent key %i on pad %i at neutral pitch and releases once', (key, pad) => {
        const noteOn = vi.fn();
        const noteOff = vi.fn();
        mocks.trackStrips.set(
            'parent',
            createTestTrackStrip('parent', [
                createToasterDeviceNode('toaster', 'toaster', { ready: true, noteOn, noteOff }),
            ])
        );
        mocks.trackStoreValue = {
            tracks: [{ id: 'parent', devices: [{ id: 'toaster', type: 'toaster', parameterValues: {} }] }],
        };
        const stop = playAuditionNote('parent', key, 100);
        expect(noteOn).toHaveBeenCalledExactlyOnceWith(pad, 100, 60);
        stop();
        stop();
        expect(noteOff).toHaveBeenCalledExactlyOnceWith(pad);
    });

    it.each([-1, 35, 52, 59, 76, 36.5, NaN, Infinity])('does not dispatch or release invalid parent key %s', (key) => {
        const noteOn = vi.fn();
        const noteOff = vi.fn();
        mocks.trackStrips.set(
            'parent',
            createTestTrackStrip('parent', [
                createToasterDeviceNode('toaster', 'toaster', { ready: true, noteOn, noteOff }),
            ])
        );
        mocks.trackStoreValue = {
            tracks: [{ id: 'parent', devices: [{ id: 'toaster', type: 'toaster', parameterValues: {} }] }],
        };
        const stop = playAuditionNote('parent', key, 100);
        stop();
        expect(noteOn).not.toHaveBeenCalled();
        expect(noteOff).not.toHaveBeenCalled();
    });

    it('maps a parent toaster audition pitch to the expected pad and releases it', () => {
        const toasterNoteOn = vi.fn();
        const toasterNoteOff = vi.fn();
        mocks.trackStrips.set(
            'parent-track',
            createTestTrackStrip('parent-track', [
                createToasterDeviceNode('toaster-device', 'toaster', {
                    ready: true,
                    noteOn: toasterNoteOn,
                    noteOff: toasterNoteOff,
                }),
            ])
        );
        mocks.trackStoreValue = {
            tracks: [
                {
                    id: 'parent-track',
                    devices: [{ id: 'toaster-device', type: 'toaster', parameterValues: {} }],
                    parentId: null,
                },
            ],
        };

        const stopNote = playAuditionNote('parent-track', 43, 91);

        expect(toasterNoteOn).toHaveBeenCalledWith(7, 91, 60);
        stopNote();
        expect(toasterNoteOff).toHaveBeenCalledWith(7);
    });

    it('uses the parent toaster strip and matched device when auditioning a child track', () => {
        const decoyNoteOn = vi.fn();
        const toasterNoteOn = vi.fn();
        const toasterNoteOff = vi.fn();
        mocks.trackStrips.set('child-b', createTestTrackStrip('child-b'));
        mocks.trackStrips.set(
            'parent-track',
            createTestTrackStrip('parent-track', [
                createToasterDeviceNode('other-device', 'toaster', {
                    ready: true,
                    noteOn: decoyNoteOn,
                    noteOff: vi.fn(),
                }),
                createToasterDeviceNode('toaster-device', 'plugin-wrapper', {
                    ready: true,
                    noteOn: toasterNoteOn,
                    noteOff: toasterNoteOff,
                }),
            ])
        );
        mocks.trackStoreValue = {
            tracks: [
                {
                    id: 'parent-track',
                    devices: [{ id: 'toaster-device', type: 'toaster', parameterValues: {} }],
                    parentId: null,
                },
                {
                    id: 'child-a',
                    devices: [],
                    parentId: 'parent-track',
                },
                {
                    id: 'child-b',
                    devices: [],
                    parentId: 'parent-track',
                },
            ],
        };

        const stopNote = playAuditionNote('child-b', 48, 64);

        expect(mocks.ensureTrackStrip).toHaveBeenNthCalledWith(1, 'child-b');
        expect(mocks.ensureTrackStrip).toHaveBeenNthCalledWith(2, 'parent-track');
        expect(decoyNoteOn).not.toHaveBeenCalled();
        expect(toasterNoteOn).toHaveBeenCalledWith(1, 64, 48);
        stopNote();
        expect(toasterNoteOff).toHaveBeenCalledWith(1);
    });
});

describe('playAuditionNote of a kit pad under solo', () => {
    const noteOn = vi.fn<(pad: number, velocity: number, pitch: number) => void>();
    const noteOff = vi.fn<(pad: number) => void>();

    /** The solo is planned from the project store itself, past the spec's track store double. */
    async function publish(tracks: Track[]): Promise<void> {
        const { trackStore } =
            await vi.importActual<typeof import('#/modules/Arrangement/stores')>('#/modules/Arrangement/stores');
        trackStore.set({ tracks, selectedTrackId: null, ghostClips: [] });
        mocks.trackStoreValue = { tracks };
    }

    function kitTracks({ soloed, soloSafe }: { soloed: string[]; soloSafe: string[] }): Track[] {
        const track = (id: string, kind: Track['kind'], over: Partial<Track>): Track => ({
            ...createTrack({ id, name: id, kind, withoutDefaultDevice: true }),
            ...over,
            soloed: soloed.includes(id),
            soloSafe: soloSafe.includes(id),
        });
        const pad = { parentId: 'kit', outputId: 'kit' };
        return [
            track('kit', 'folder', {
                devices: [
                    { id: 'toaster-dev', name: 'Toaster', type: 'toaster', bypassed: false, parameterValues: {} },
                ],
            }),
            track('pad-0', 'midi', pad),
            track('pad-1', 'midi', pad),
        ];
    }

    beforeEach(() => {
        fillAudioEngineToken(audioEngine as unknown as Parameters<typeof fillAudioEngineToken>[0]);
        noteOn.mockClear();
        noteOff.mockClear();
        mocks.previewIntents.current?.dispose();
        mocks.previewIntents.current = createAudioPreviewIntents();
        mocks.previewReady.current = undefined;
        mocks.trackStrips.clear();
        mocks.trackStrips.set('kit', {
            gainNode: {} as AudioNode,
            deviceNodes: [
                { deviceId: 'toaster-dev', type: 'toaster', toasterControls: { ready: true, noteOn, noteOff } },
            ],
        });
    });

    afterEach(async () => {
        await publish([]);
    });

    it.each([
        { name: 'pad 1 is soloed', soloed: ['pad-1'], soloSafe: [], pads: [1] },
        { name: 'nothing is soloed', soloed: [], soloSafe: [], pads: [0, 1] },
        { name: 'the kit is Solo Safe', soloed: ['pad-1'], soloSafe: ['kit'], pads: [0, 1] },
    ])('starts and releases pads $pads when $name', async ({ soloed, soloSafe, pads }) => {
        await publish(kitTracks({ soloed, soloSafe }));

        const stops = [playAuditionNote('pad-0', 48, 64), playAuditionNote('pad-1', 48, 64)];
        for (const stop of stops) {
            stop();
        }

        expect(noteOn.mock.calls.map(([pad]) => pad)).toEqual(pads);
        expect(noteOff.mock.calls.map(([pad]) => pad)).toEqual(pads);
    });

    it("starts only the soloed pad's key when previewing on the kit folder itself", async () => {
        await publish(kitTracks({ soloed: ['pad-1'], soloSafe: [] }));

        const stops = [playAuditionNote('kit', 36, 64), playAuditionNote('kit', 37, 64)];
        for (const stop of stops) {
            stop();
        }

        expect(noteOn.mock.calls.map(([pad]) => pad)).toEqual([1]);
        expect(noteOff.mock.calls.map(([pad]) => pad)).toEqual([1]);
    });
});

describe('playAuditionNote device dispatch', () => {
    function setTrack(track: unknown): void {
        mocks.trackStoreValue = track;
    }

    function setStrip(trackId: string, deviceNodes: BuiltinDeviceNode[]): void {
        mocks.trackStrips.set(trackId, createTestTrackStrip(trackId, deviceNodes));
    }

    beforeEach(() => {
        fillAudioEngineToken(audioEngine);
        mocks.trackStoreValue = null;
        mocks.trackStrips.clear();
        mocks.ensureTrackStrip.mockClear();
        mocks.scheduleNote.mockClear();
        mocks.getSynthParamsFromDevices.mockClear();
        scheduleDrumKitNote.mockClear();
        getDrumKitDefByIndex.mockReset();
        startFaustNote.mockClear();
    });

    it.each([
        ['builtin-drum-kit', 2],
        ['drum-kit', 3],
        ['builtin-drum-machine-808', 4],
    ] as const)('dispatches a %s device to the drum-kit scheduler using kit index', (type, kitIndex) => {
        const kitDef: DrumKitDef = { id: 'kit', name: 'kit', voices: [] };
        getDrumKitDefByIndex.mockReturnValueOnce(kitDef);
        setTrack({
            tracks: [
                {
                    id: 'tk',
                    devices: [{ id: 'd', type, parameterValues: { kit: kitIndex, level: -6 } }],
                    parentId: null,
                },
            ],
        });

        playAuditionNote('tk', 38, 90);

        expect(getDrumKitDefByIndex).toHaveBeenCalledWith(kitIndex);
        expect(scheduleDrumKitNote).toHaveBeenCalledWith(
            audioEngine.context,
            defaultTrackStrip.gainNode,
            kitDef,
            38,
            expect.any(Number),
            90,
            1,
            dbToGain(-6)
        );
    });

    it.each([{ kit: 0 }, { kit: 0, gain: 0.8 }, { kit: 0, gain: 0.6 }])(
        'auditions a saved kit with no level ($gain legacy gain) at unity, as it played before the level existed',
        (parameterValues) => {
            const kitDef: DrumKitDef = { id: 'kit', name: 'kit', voices: [] };
            getDrumKitDefByIndex.mockReturnValueOnce(kitDef);
            setTrack({
                tracks: [
                    { id: 'tk', devices: [{ id: 'd', type: 'builtin-drum-kit', parameterValues }], parentId: null },
                ],
            });

            playAuditionNote('tk', 36, 100);

            expect(scheduleDrumKitNote.mock.calls[0]?.slice(5)).toEqual([100, 1, 1]);
        }
    );

    it('resolves a missing dedicated kit def through the factory table, deriving the index from kitId', () => {
        // kit absent → uses kitId (5). No dedicated def exists for 5, but the
        // factory table declares it (Trap), so a voice must dispatch (issue #3725).
        setTrack({
            tracks: [
                { id: 'tk', devices: [{ id: 'd', type: 'drum-kit', parameterValues: { kitId: 5 } }], parentId: null },
            ],
        });
        playAuditionNote('tk', 38, 90);
        expect(getDrumKitDefByIndex).toHaveBeenCalledWith(5);
        expect(scheduleDrumKitNote).not.toHaveBeenCalled();
        expect(scheduleKitNote).toHaveBeenCalledTimes(1);
    });

    it('fermenter device: triggers noteOn when ready and noteOff on release', () => {
        const noteOn = vi.fn();
        const noteOff = vi.fn();
        setStrip('tk', [createFermenterDeviceNode('fermenter-d', 'fermenter', { ready: true, noteOn, noteOff })]);
        setTrack({
            tracks: [
                { id: 'tk', devices: [{ id: 'fermenter-d', type: 'fermenter', parameterValues: {} }], parentId: null },
            ],
        });
        const stop = playAuditionNote('tk', 64, 110);
        expect(noteOn).toHaveBeenCalledWith(64, 110);
        stop();
        expect(noteOff).toHaveBeenCalledWith(64);
    });

    it('fermenter device: no-ops when controls not ready', () => {
        setStrip('tk', [
            createFermenterDeviceNode('fermenter-d', 'fermenter', {
                ready: false,
                noteOn: vi.fn(),
                noteOff: vi.fn(),
            }),
        ]);
        setTrack({
            tracks: [
                { id: 'tk', devices: [{ id: 'fermenter-d', type: 'fermenter', parameterValues: {} }], parentId: null },
            ],
        });
        const stop = playAuditionNote('tk', 64, 110);
        expect(() => stop()).not.toThrow();
        expect(mocks.scheduleNote).not.toHaveBeenCalled();
    });

    it('grand-boule device: triggers noteOn with normalized velocity (0..1) and noteOff on release', () => {
        const noteOn = vi.fn();
        const noteOff = vi.fn();
        setStrip('tk', [createGrandBouleDeviceNode('gb-d', 'grand-boule', { ready: true, noteOn, noteOff })]);
        setTrack({
            tracks: [{ id: 'tk', devices: [{ id: 'gb-d', type: 'grand-boule', parameterValues: {} }], parentId: null }],
        });
        const stop = playAuditionNote('tk', 60, 127);
        expect(noteOn).toHaveBeenCalledWith(60, 1); // 127/127
        stop();
        expect(noteOff).toHaveBeenCalledWith(60);
    });

    it('grand-boule device: no-ops when controls not ready (does not trigger noteOn)', () => {
        const noteOn = vi.fn();
        setStrip('tk', [createGrandBouleDeviceNode('gb-d', 'grand-boule', { ready: false, noteOn, noteOff: vi.fn() })]);
        setTrack({
            tracks: [{ id: 'tk', devices: [{ id: 'gb-d', type: 'grand-boule', parameterValues: {} }], parentId: null }],
        });
        playAuditionNote('tk', 60, 127);
        // Not ready → noteOn never called (the ready guard skips the trigger).
        expect(noteOn).not.toHaveBeenCalled();
    });

    it('levain device: triggers noteOn and noteOff on release', () => {
        const noteOn = vi.fn();
        const noteOff = vi.fn();
        setStrip('tk', [createLevainDeviceNode('lev-d', 'levain', { ready: true, noteOn, noteOff })]);
        setTrack({
            tracks: [{ id: 'tk', devices: [{ id: 'lev-d', type: 'levain', parameterValues: {} }], parentId: null }],
        });
        const stop = playAuditionNote('tk', 55, 80);
        expect(noteOn).toHaveBeenCalledWith(55, 80);
        stop();
        expect(noteOff).toHaveBeenCalledWith(55);
    });

    it('faust instrument: delegates to startFaustNote', () => {
        setTrack({
            tracks: [
                {
                    id: 'tk',
                    devices: [{ id: 'faust-d', type: FAUST_INSTRUMENT_TYPE, parameterValues: {} }],
                    parentId: null,
                },
            ],
        });
        playAuditionNote('tk', 60, 100);
        expect(startFaustNote).toHaveBeenCalledWith('tk', 'faust-d', 60, 100, expect.any(Number));
    });

    /**
     * Same selector defect as the live scheduler: every Faust module carries the
     * `faust-` prefix, so matching it auditioned notes into the first Faust
     * *effect* on the track. `startFaustNote` writes freq/gain/gate params a
     * reverb does not have, so the preview was silent — and the guard is an early
     * `return`, so the builtin-synth fallback below never ran.
     */
    it('faust effect: does not take the audition note, and the builtin synth voices it', () => {
        setTrack({
            tracks: [
                {
                    id: 'tk',
                    devices: [{ id: 'faust-fx', type: FAUST_EFFECT_TYPE, parameterValues: {} }],
                    parentId: null,
                },
            ],
        });
        playAuditionNote('tk', 60, 100);
        expect(startFaustNote).not.toHaveBeenCalled();
        expect(mocks.scheduleNote).toHaveBeenCalledTimes(1);
        // Pitch 60 at velocity 100 — the fallback voices the audition, it does
        // not merely get reached.
        expect(mocks.scheduleNote).toHaveBeenCalledWith(
            audioEngine.context,
            defaultTrackStrip.gainNode,
            60,
            0,
            60,
            100,
            mocks.synthParams
        );
    });

    it('toaster device: no-ops when controls not ready', () => {
        setStrip('tk', [
            createToasterDeviceNode('toaster-d', 'toaster', { ready: false, noteOn: vi.fn(), noteOff: vi.fn() }),
        ]);
        setTrack({
            tracks: [
                { id: 'tk', devices: [{ id: 'toaster-d', type: 'toaster', parameterValues: {} }], parentId: null },
            ],
        });
        playAuditionNote('tk', 43, 100);
        expect(mocks.scheduleNote).not.toHaveBeenCalled();
    });

    // ── kit default and device-node-by-type fallbacks (wiring assertions) ──────

    it('drum-kit defaults to kit index 0 when neither kit nor kitId is set', () => {
        const kitDef: DrumKitDef = { id: 'default-kit', name: 'default-kit', voices: [] };
        getDrumKitDefByIndex.mockReturnValueOnce(kitDef);
        setTrack({
            tracks: [{ id: 'tk', devices: [{ id: 'd', type: 'drum-kit', parameterValues: {} }], parentId: null }],
        });
        playAuditionNote('tk', 38, 90);
        // Both kit and kitId absent ⇒ `?? 0` default.
        expect(getDrumKitDefByIndex).toHaveBeenCalledWith(0);
    });

    it('fermenter device node is resolved by type when no node matches the device id', () => {
        const noteOn = vi.fn();
        const noteOff = vi.fn();
        // The device-node entry has a different id but type 'fermenter' ⇒ the
        // `|| data.type === 'fermenter'` arm resolves it.
        setStrip('tk', [createFermenterDeviceNode('mismatch', 'fermenter', { ready: true, noteOn, noteOff })]);
        setTrack({
            tracks: [
                { id: 'tk', devices: [{ id: 'fermenter-d', type: 'fermenter', parameterValues: {} }], parentId: null },
            ],
        });
        const stop = playAuditionNote('tk', 64, 110);
        expect(noteOn).toHaveBeenCalledWith(64, 110);
        stop();
        expect(noteOff).toHaveBeenCalledWith(64);
    });

    it('toaster device node falls back to a type match when the exact device id is absent', () => {
        const noteOn = vi.fn();
        const noteOff = vi.fn();
        // exactDeviceNode (by id) is undefined; the `?? parentStrip...find(type)` arm
        // resolves the node carrying toasterControls.
        setStrip('tk', [createToasterDeviceNode('unrelated', 'toaster', { ready: true, noteOn, noteOff })]);
        setTrack({
            tracks: [
                { id: 'tk', devices: [{ id: 'toaster-d', type: 'toaster', parameterValues: {} }], parentId: null },
            ],
        });
        const stop = playAuditionNote('tk', 40, 88);
        // pitch 40 - 36 = pad 4.
        expect(noteOn).toHaveBeenCalledWith(4, 88, 60);
        stop();
        expect(noteOff).toHaveBeenCalledWith(4);
    });

    it('grand-boule device node is resolved by type when no node matches the device id', () => {
        const noteOn = vi.fn();
        const noteOff = vi.fn();
        setStrip('tk', [createGrandBouleDeviceNode('mismatch', 'grand-boule', { ready: true, noteOn, noteOff })]);
        setTrack({
            tracks: [{ id: 'tk', devices: [{ id: 'gb-d', type: 'grand-boule', parameterValues: {} }], parentId: null }],
        });
        const stop = playAuditionNote('tk', 60, 127);
        expect(noteOn).toHaveBeenCalledWith(60, 1);
        stop();
        expect(noteOff).toHaveBeenCalledWith(60);
    });

    it('levain device node is resolved by type and triggers noteOn when no node matches the device id', () => {
        const noteOn = vi.fn();
        const noteOff = vi.fn();
        setStrip('tk', [createLevainDeviceNode('mismatch', 'levain', { ready: true, noteOn, noteOff })]);
        setTrack({
            tracks: [{ id: 'tk', devices: [{ id: 'lev-d', type: 'levain', parameterValues: {} }], parentId: null }],
        });
        const stop = playAuditionNote('tk', 55, 80);
        expect(noteOn).toHaveBeenCalledWith(55, 80);
        stop();
        expect(noteOff).toHaveBeenCalledWith(55);
    });

    // The first instrument in chain order takes the note, as playback, export
    // and live input voice it: a kit behind Levain is not the receiver.
    it('auditions a levain ahead of an 808 on the levain, never the kit', () => {
        scheduleKitNote.mockClear();
        expect(KIT_808_DEF).not.toBeNull();
        getDrumKitDefByIndex.mockReturnValue(KIT_808_DEF);
        const noteOn = vi.fn();
        setStrip('tk', [createLevainDeviceNode('lev-d', 'levain', { ready: true, noteOn, noteOff: vi.fn() })]);
        setTrack({
            tracks: [
                {
                    id: 'tk',
                    devices: [
                        { id: 'lev-d', type: 'levain', parameterValues: {} },
                        { id: 'drum-d', type: 'builtin-drum-machine-808', parameterValues: { kit: 0 } },
                    ],
                    parentId: null,
                },
            ],
        });

        playAuditionNote('tk', 55, 80);

        expect(noteOn).toHaveBeenCalledWith(55, 80);
        expect(scheduleDrumKitNote).not.toHaveBeenCalled();
        expect(scheduleKitNote).not.toHaveBeenCalled();
        expect(mocks.scheduleNote).not.toHaveBeenCalled();
    });

    it('auditions a crumbs ahead of a levain on the crumbs and releases the same voice', () => {
        const crumbsNoteOn = vi.fn();
        const crumbsNoteOff = vi.fn();
        const levainNoteOn = vi.fn();
        setStrip('tk', [
            createCrumbsDeviceNode('crumbs-d', 'builtin-crumbs', {
                ready: true,
                noteOn: crumbsNoteOn,
                noteOff: crumbsNoteOff,
            }),
            createLevainDeviceNode('lev-d', 'levain', { ready: true, noteOn: levainNoteOn, noteOff: vi.fn() }),
        ]);
        setTrack({
            tracks: [
                {
                    id: 'tk',
                    devices: [
                        { id: 'crumbs-d', type: 'builtin-crumbs', parameterValues: {} },
                        { id: 'lev-d', type: 'levain', parameterValues: {} },
                    ],
                    parentId: null,
                },
            ],
        });

        const stop = playAuditionNote('tk', 48, 90);

        expect(crumbsNoteOn).toHaveBeenCalledWith(48, 90);
        expect(levainNoteOn).not.toHaveBeenCalled();
        expect(mocks.scheduleNote).not.toHaveBeenCalled();
        stop();
        expect(crumbsNoteOff).toHaveBeenCalledWith(48);
    });

    // A note auditioned on a Toaster child is a pad of the parent's kit, whatever
    // instrument sits ahead of the Toaster in the parent's chain.
    it.each([
        {
            name: 'levain',
            ahead: { id: 'lev-d', type: 'levain' },
            node: (noteOn: () => void): BuiltinDeviceNode =>
                createLevainDeviceNode('lev-d', 'levain', { ready: true, noteOn, noteOff: vi.fn() }),
        },
        {
            name: 'faust instrument',
            ahead: { id: 'faust-d', type: FAUST_INSTRUMENT_TYPE },
            node: (): BuiltinDeviceNode => createDeviceNodeBase('faust-d', FAUST_INSTRUMENT_TYPE),
        },
    ])('auditions a Toaster child on the pad, never on the $name ahead of the Toaster', ({ ahead, node }) => {
        const aheadNoteOn = vi.fn();
        const toasterNoteOn = vi.fn();
        const toasterNoteOff = vi.fn();
        setStrip('parent', [
            node(aheadNoteOn),
            createToasterDeviceNode('toaster-d', 'toaster', {
                ready: true,
                noteOn: toasterNoteOn,
                noteOff: toasterNoteOff,
            }),
        ]);
        setTrack({
            tracks: [
                {
                    id: 'parent',
                    devices: [
                        { ...ahead, parameterValues: {} },
                        { id: 'toaster-d', type: 'toaster', parameterValues: {} },
                    ],
                    parentId: null,
                },
                { id: 'child-a', devices: [], parentId: 'parent' },
                { id: 'child-b', devices: [], parentId: 'parent' },
            ],
        });

        const stop = playAuditionNote('child-b', 55, 80);

        expect(toasterNoteOn).toHaveBeenCalledExactlyOnceWith(1, 80, 55);
        expect(aheadNoteOn).not.toHaveBeenCalled();
        expect(startFaustNote).not.toHaveBeenCalled();
        expect(mocks.scheduleNote).not.toHaveBeenCalled();
        stop();
        expect(toasterNoteOff).toHaveBeenCalledExactlyOnceWith(1);
    });

    // A bypassed instrument is silent on every route: the note neither reaches
    // the instrument behind it nor falls back to the default synth.
    it('plays nothing for a bypassed receiving instrument', () => {
        const levainNoteOn = vi.fn();
        const fermenterNoteOn = vi.fn();
        setStrip('tk', [
            createLevainDeviceNode('lev-d', 'levain', { ready: true, noteOn: levainNoteOn, noteOff: vi.fn() }),
            createFermenterDeviceNode('fermenter-d', 'fermenter', {
                ready: true,
                noteOn: fermenterNoteOn,
                noteOff: vi.fn(),
            }),
        ]);
        setTrack({
            tracks: [
                {
                    id: 'tk',
                    devices: [
                        { id: 'lev-d', type: 'levain', bypassed: true, parameterValues: {} },
                        { id: 'fermenter-d', type: 'fermenter', parameterValues: {} },
                    ],
                    parentId: null,
                },
            ],
        });

        const stop = playAuditionNote('tk', 55, 80);

        expect(() => stop()).not.toThrow();
        expect(levainNoteOn).not.toHaveBeenCalled();
        expect(fermenterNoteOn).not.toHaveBeenCalled();
        expect(mocks.scheduleNote).not.toHaveBeenCalled();
    });
});

/**
 * Issue #3725 regression oracle: piano-roll audition was silent for drum kit
 * selections 1-5 because it consulted only the dedicated 808 kit-definition
 * table and returned even when no kit was found. The hardware MIDI path falls
 * back to the factory kit table; the audition must too.
 *
 * The drum-kit descriptor declares exactly six kit choices in this order
 * (`Arrangement` BuiltinInstrumentDescriptors, `kit` parameter, maxValue 5:
 * 808 Kit, Analog Kit, Electronic Kit, Acoustic Kit, Lo-fi Vinyl, Trap), and
 * AudioEngine's factory table declares the same six selections in the same
 * order, so iterating indices 0-5 here covers every descriptor choice through
 * the real production lookup the fallback uses.
 */
describe('playAuditionNote resolves every declared drum kit selection (issue #3725)', () => {
    const DECLARED_KIT_INDICES = [0, 1, 2, 3, 4, 5] as const;
    // Mirrors the real dedicated table: only index 0 (808) has a kit definition.
    const KIT_808_DEF_STUB = { id: 'kit-808', name: '808 Drum Machine', voices: [] };

    function setKitDevice(kitIndex: number): TrackChannelStrip {
        mocks.trackStoreValue = {
            tracks: [
                {
                    id: 'tk',
                    // A legacy gain and no level: every selection plays at unity.
                    devices: [{ id: 'd', type: 'builtin-drum-kit', parameterValues: { kit: kitIndex, gain: 0.45 } }],
                    parentId: null,
                },
            ],
        };
        const strip = createTestTrackStrip('tk');
        mocks.trackStrips.set('tk', strip);
        return strip;
    }

    beforeEach(() => {
        fillAudioEngineToken(audioEngine);
        mocks.trackStoreValue = null;
        mocks.trackStrips.clear();
        mocks.ensureTrackStrip.mockClear();
        mocks.scheduleNote.mockClear();
        mocks.getSynthParamsFromDevices.mockClear();
        mocks.cancelScheduledValues.mockClear();
        mocks.setTargetAtTime.mockClear();
        mocks.stop.mockClear();
        scheduleDrumKitNote.mockClear();
        scheduleKitNote.mockClear();
        getDrumKitDefByIndex.mockReset();
        getDrumKitDefByIndex.mockImplementation((index: number) => (index === 0 ? KIT_808_DEF_STUB : null));
    });

    it.each(DECLARED_KIT_INDICES)('dispatches a voice for declared kit selection %i', (kitIndex) => {
        const strip = setKitDevice(kitIndex);

        const stopNote = playAuditionNote('tk', 36, 100);

        if (kitIndex === 0) {
            expect(scheduleDrumKitNote).toHaveBeenCalledTimes(1);
            expect(scheduleKitNote).not.toHaveBeenCalled();
            expect(scheduleDrumKitNote.mock.calls[0]?.slice(6)).toEqual([1, 1]);
        } else {
            // The dedicated table has no definition for this selection, so the
            // factory-kit fallback must dispatch — the exact hunk whose removal
            // made selections 1-5 silent.
            expect(scheduleKitNote).toHaveBeenCalledTimes(1);
            expect(scheduleDrumKitNote).not.toHaveBeenCalled();
            const [ctx, destination, kit, pitch, startTime, duration, velocity, clipGain, kitGain] =
                scheduleKitNote.mock.calls[0]!;
            expect(ctx).toBe(audioEngine.context);
            expect(destination).toBe(strip.gainNode);
            expect(pitch).toBe(36);
            expect(startTime).toBe(0);
            expect(duration).toBe(60);
            expect(velocity).toBe(100);
            expect(clipGain).toBe(1);
            expect(kitGain).toBe(1);
            expect(kit).toEqual(getDrumKitByIndex(kitIndex));
        }
        expect(() => stopNote()).not.toThrow();
    });

    it('kit 1 (Analog) voices with factory analog parameters, not 808 or default synth params', () => {
        setKitDevice(1);

        playAuditionNote('tk', 36, 100);

        expect(scheduleKitNote).toHaveBeenCalledTimes(1);
        const kit = scheduleKitNote.mock.calls[0]![2];
        expect(kit.id).toBe('factory-analog');
        expect(kit.name).toBe('Analog Kit');
        const kick = kit.voices.find((voice) => voice.pitchRange[0] === 36 && voice.pitchRange[1] === 36);
        expect(kick).toBeDefined();
        if (!kick) {
            return;
        }
        // KIT_ANALOG kick values. Each differs from both the 808 factory kit
        // (sine / decay 0.4 / cutoff 200 / gain 0.8) and defaultSynthParams
        // (sawtooth / decay 0.2 / cutoff 5000 / gain 0.3), so a dispatch of
        // either wrong kit fails these assertions.
        expect(kick?.params.waveform).toBe('sine');
        expect(kick?.params.decay).toBe(0.5);
        expect(kick?.params.filterCutoff).toBe(150);
        expect(kick?.params.gain).toBe(0.9);
    });

    it('factory-kit audition releases through the amplitude envelope on note-off', () => {
        setKitDevice(1);

        const stopNote = playAuditionNote('tk', 36, 100);
        stopNote();

        expect(mocks.cancelScheduledValues).toHaveBeenCalledTimes(1);
        // setTargetAtTime(target=0, startTime, timeConstant=release/3); the
        // track-device synth params mock carries release 0.3.
        expect(mocks.setTargetAtTime).toHaveBeenCalledWith(0, expect.any(Number), mocks.synthParams.release / 3);
        expect(mocks.stop).toHaveBeenCalledTimes(1);
    });

    it('dispatches nothing for an undeclared kit index', () => {
        setKitDevice(99);

        const stopNote = playAuditionNote('tk', 36, 100);

        expect(scheduleDrumKitNote).not.toHaveBeenCalled();
        expect(scheduleKitNote).not.toHaveBeenCalled();
        expect(() => stopNote()).not.toThrow();
    });
});
