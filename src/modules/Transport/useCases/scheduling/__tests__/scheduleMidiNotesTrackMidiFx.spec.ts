import { describe, it, expect, vi, beforeEach } from 'vitest';

import { type Clip, type Track, trackStore } from '#/modules/Arrangement/stores';
import { resolveClipsWithComping } from '#/modules/Arrangement/useCases';
import { automationStore } from '#/modules/Automation/stores';
import { midiStore } from '#/modules/MIDI/stores';
import { projectClipMidiEvents, projectCommittedGroove } from '#/modules/MIDI/useCases';

import { defaultTransportState } from '../../../models/TransportState';
import { tempoMapStore } from '../../../stores/tempoMapStore';
import { timeSignatureMapStore } from '../../../stores/timeSignatureMapStore';
import { scheduleMidiNotes } from '../scheduleMidiNotes';

const passTransforms = vi.hoisted(() =>
    vi.fn<typeof import('#/utils/trackMidiFx/applyTrackMidiFx').applyTrackMidiFx>()
);
vi.mock('#/utils/trackMidiFx/applyTrackMidiFx', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/utils/trackMidiFx/applyTrackMidiFx')>();
    passTransforms.mockImplementation(actual.applyTrackMidiFx);
    return { ...actual, applyTrackMidiFx: passTransforms };
});

/** Types withheld only inside tests that exercise the generic admission guard. */
const injectedWithheldDeviceTypes = vi.hoisted(() => new Set<string>());

vi.mock('#/infra/release/deviceReleaseAdmission', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/infra/release/deviceReleaseAdmission')>();
    return {
        ...actual,
        isDeviceReleaseAdmitted: (deviceType: string) =>
            !injectedWithheldDeviceTypes.has(deviceType) && actual.isDeviceReleaseAdmitted(deviceType),
    };
});

const shouldPlayProbability = vi.hoisted(() => vi.fn<typeof import('#/modules/MIDI/useCases').shouldPlayMidiEvent>());
const registerScheduledSourceMock = vi.hoisted(() => vi.fn<(node: AudioScheduledSourceNode) => void>());

vi.mock('#/modules/Arrangement/stores', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Arrangement/stores')>();
    return {
        findActiveVcaTrack: vi.fn(),
        sanitizeTrackSnapshot: actual.sanitizeTrackSnapshot,
        readSoloWithheldPadTrackIds: () => new Set<string>(),
        readSoloPadWithholding: () => ({
            withheldPadTrackIds: new Set<string>(),
            withheldPadHostTrackIds: new Set<string>(),
        }),
        addWarpMarker: actual.addWarpMarker,
        markerStore: actual.markerStore,
        readMusicalRange: actual.readMusicalRange,
        readMusicalRangeInputs: actual.readMusicalRangeInputs,
        resolveEligibleDeviceWriteTarget: actual.resolveEligibleDeviceWriteTarget,
        adjustmentLayerStore: actual.adjustmentLayerStore,
        clampDeviceParamWrite: actual.clampDeviceParamWrite,
        clipHasActiveGainEnvelope: actual.clipHasActiveGainEnvelope,
        clipSelectionStore: actual.clipSelectionStore,
        deriveEffectiveAudibility: actual.deriveEffectiveAudibility,
        deriveVcaMultiplier: actual.deriveVcaMultiplier,
        gainEnvelopeStore: actual.gainEnvelopeStore,
        getGainEnvelopeSeries: actual.getGainEnvelopeSeries,
        getStoredWarpState: actual.getStoredWarpState,
        getTrackEligibility: actual.getTrackEligibility,
        getWarpState: actual.getWarpState,
        setWarpState: actual.setWarpState,
        shouldCreateLiveTrackStrip: actual.shouldCreateLiveTrackStrip,
        soloModeStore: actual.soloModeStore,
        takeLaneStore: actual.takeLaneStore,
        vcaGroupStore: actual.vcaGroupStore,
        trackStore: { value: { tracks: [] } },
    };
});
vi.mock('#/modules/MIDI/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/MIDI/stores')>()),
    midiStore: { value: null },
}));
vi.mock('#/modules/Automation/stores', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Automation/stores')>();
    return {
        modulationStore: actual.modulationStore,
        automationStore: { value: null },
    };
});
vi.mock('#/modules/Automation/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Automation/useCases')>();
    return {
        buildOfflineModulatorPlans: actual.buildOfflineModulatorPlans,
        getAutomationLaneCeiling: actual.getAutomationLaneCeiling,
        getAutomationValueAtBeat: vi.fn(() => null),
        isRecordingAutomation: vi.fn(() => false),
    };
});
vi.mock('#/modules/Toaster/stores', () => ({ toasterStore: { value: null } }));
vi.mock('../../../stores/tempoMapStore', () => ({
    tempoMapStore: { value: { changes: [] } },
}));
vi.mock('../../../stores/timeSignatureMapStore', () => ({
    timeSignatureMapStore: { value: { changes: [] } },
}));
vi.mock('#/modules/Arrangement/useCases', () => ({
    acceptsExternalPluginAutomationParameter: vi.fn(),
    clampDeviceParameterValue: vi.fn(),
    clampExternalPluginAutomationValue: vi.fn(),
    getAutomationDeviceDescriptor: vi.fn(),
    isDeviceParameterAutomatable: vi.fn(),
    resolveClipsWithComping: vi.fn((_trackId: string, clips: Clip[]) =>
        clips.map((clip) => ({
            ...clip,
            regionStartBeat: clip.startBeat,
            regionEndBeat: clip.endBeat,
            sourceStartBeat: clip.startBeat,
        }))
    ),
    getSynthParamsForTrack: vi.fn(() => ({})),
}));
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/AudioEngine/useCases')>();
    return {
        engineParameterAdmissionRegistry: actual.engineParameterAdmissionRegistry,
        isBuiltinSynthDevice: actual.isBuiltinSynthDevice,
        findPadOutputHost: actual.findPadOutputHost,
        hostsStoredControllers: actual.hostsStoredControllers,
        readStoredControllerDefault: actual.readStoredControllerDefault,
        readSoloWithheldPadIndexes: actual.readSoloWithheldPadIndexes,
        resolveStoredControllerHosting: actual.resolveStoredControllerHosting,
        hostsPadOutputs: actual.hostsPadOutputs,
        findMidiTransformDevice: actual.findMidiTransformDevice,
        isMidiTransformDevice: actual.isMidiTransformDevice,
        isBypassedNoteReceiver: actual.isBypassedNoteReceiver,
        resolveDrumKitBy: actual.resolveDrumKitBy,
        resolveDrumKitOutputGain: actual.resolveDrumKitOutputGain,
        resolveDrumKitVoice: actual.resolveDrumKitVoice,
        resolveLiveNoteControls: actual.resolveLiveNoteControls,
        resolveNoteReceivingInstrument: actual.resolveNoteReceivingInstrument,
        builtinSynthVoice: { read: () => synthVoices },
        applyNoteExpression: vi.fn(),
        startNoteExpression: vi.fn(),
        advanceNoteExpression: vi.fn(),
        relocateNoteExpression: vi.fn(),
        registerScheduledSource: registerScheduledSourceMock,
        // The one definition of the MPE member default, as the production barrel
        // exports it (audit MD-8).
        getDefaultBendRangeSemitones: () => 48,
        getNoteExpressionDimensions: () => [],
        getCachedAudioBuffer: vi.fn(() => null),
        getCompensationDelay: vi.fn(() => 0),
        ensureTrackStrip: vi.fn(() => ({ gainNode: {}, preFaderTap: { connect: vi.fn() }, deviceNodes: [] })),
        getTrackStrip: vi.fn(),
        getCurrentTime: vi.fn(() => 0),
        getDrumKitByIndex: vi.fn(() => null),
        getAudioContext: vi.fn(() => ({
            sampleRate: 48000,
            createGain: vi.fn(() => ({ connect: vi.fn() })),
        })),
        scheduleFaustNote: vi.fn(),
    };
});
// The built-in synth voice this spec's notes sound through, read through the AudioEngine port.
const synthVoices = vi.hoisted(() => ({
    getDrumKitDefByIndex: vi.fn(() => null),
    scheduleDrumKitNote: vi.fn(),
    scheduleKitNote: vi.fn(),
    scheduleNote: vi.fn(),
}));
const { scheduleNote } = synthVoices;
vi.mock('#/modules/Yeast/useCases', () => ({
    processYeastMidi: vi.fn(),
    getYeastSchedulingLookahead: vi.fn(() => ({ earlyBeats: 0, lateBeats: 0 })),
}));
vi.mock('#/modules/MIDI/useCases', () => ({
    getChordAtBeat: vi.fn(),
    projectClipControllerEvents: vi.fn(() => []),
    projectClipControllerRestore: vi.fn(() => ({ moves: [], held: new Set() })),
    projectChannelBend: () => [],
    projectClipMidiEvents: vi.fn(),
    projectCommittedGroove: vi.fn(({ events }: { events: readonly unknown[] }) => events),
    resolveMidiNoteArticulationId: ({ deviceType, articulation }: { deviceType: string; articulation?: string }) =>
        deviceType === 'levain' && articulation === 'staccato' ? 8 : null,
    transposeForChordTrack: vi.fn((param: unknown) => param),
    shouldPlayMidiEvent: shouldPlayProbability,
}));
vi.mock('../scheduleFrozenTrack', () => ({
    scheduleFrozenTrack: vi.fn(() => true),
}));

function projectedStartBeat(
    input: { eventsAreAbsolute?: boolean; iterationStartBeat: number; midiOffsetBeats: number },
    startBeat: number
): number {
    if (input.eventsAreAbsolute) {
        return startBeat;
    }
    return input.iterationStartBeat + startBeat - input.midiOffsetBeats;
}

// The Arrangement use-case barrel is doubled whole here, so its `createTrack` is not available: the track is spelled out.
const MIDI_TRACK: Track = {
    id: 'track-1',
    name: 'Track 1',
    kind: 'midi',
    muted: false,
    soloed: false,
    armed: false,
    gain: 0.8,
    pan: 0,
    color: '',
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
    alternatives: [{ id: 'alt-1', name: 'Alternative 1', clips: [] }],
    vcaGroupId: null,
    midiOutputTrackId: null,
    followChordTrack: false,
};

function midiTrack(overrides: Partial<Track> = {}): Track {
    return { ...MIDI_TRACK, ...overrides };
}

function midiClip(overrides: Record<string, unknown> = {}): Clip {
    return {
        id: 'clip-1',
        type: 'midi',
        muted: false,
        startBeat: 0,
        endBeat: 4,
        gain: 1,
        loopEnabled: false,
        ...overrides,
    } as Clip;
}

type MidiFx = Track['midiFx'][number];
type FxCase = { name: string; midiFx: MidiFx[]; expected: number[][] };

const CHORD = [
    { id: 'c4', pitch: 60, startBeat: 1, duration: 1, velocity: 100 },
    { id: 'e4', pitch: 64, startBeat: 1, duration: 1, velocity: 100 },
];

function fx(type: MidiFx['type'], parameterValues: Record<string, number>, overrides: Partial<MidiFx> = {}): MidiFx {
    return { id: `fx-${type}`, name: type, type, bypassed: false, parameterValues, ...overrides };
}

/**
 * The notes each device must produce from CHORD, as [pitch, startBeat, durationBeats, velocity]. The offline route
 * spec (`scheduleTrackClips.spec.ts`) pins the same table, so equal tables are live/offline parity.
 */
const FX_CASES: FxCase[] = [
    {
        name: 'no device',
        midiFx: [],
        expected: [
            [60, 1, 1, 100],
            [64, 1, 1, 100],
        ],
    },
    {
        name: 'an arpeggiator',
        midiFx: [fx('arp', { rate: 0.5, mode: 0 })],
        expected: [
            [60, 1, 0.5, 100],
            [64, 1.5, 0.5, 100],
        ],
    },
    {
        name: 'a velocity device',
        midiFx: [fx('velocity', { scale: 0.5, offset: 10 })],
        expected: [
            [60, 1, 1, 60],
            [64, 1, 1, 60],
        ],
    },
    { name: 'a probability device at 0 percent', midiFx: [fx('probability', { chance: 0 })], expected: [] },
    {
        name: 'a bypassed arpeggiator',
        midiFx: [fx('arp', { rate: 0.5, mode: 0 }, { bypassed: true })],
        expected: [
            [60, 1, 1, 100],
            [64, 1, 1, 100],
        ],
    },
];

describe('scheduleMidiNotes — track MIDI FX', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        injectedWithheldDeviceTypes.clear();
        (automationStore as { value: unknown }).value = null;
        (tempoMapStore as { value: unknown }).value = { changes: [] };
        (timeSignatureMapStore as { value: unknown }).value = { changes: [] };
        vi.mocked(resolveClipsWithComping).mockImplementation((_trackId, clips) =>
            clips.map((clip) => ({
                ...clip,
                regionStartBeat: clip.startBeat,
                regionEndBeat: clip.endBeat,
                sourceStartBeat: clip.startBeat,
            }))
        );
        vi.mocked(projectClipMidiEvents).mockImplementation((input) =>
            input.events.map((event) => ({ ...event, startBeat: projectedStartBeat(input, event.startBeat) }))
        );
        vi.mocked(projectCommittedGroove).mockImplementation(({ events }) => events);
        shouldPlayProbability.mockImplementation(({ probabilityPercent }) => probabilityPercent > 0);
    });

    async function scheduledNotes(
        midiFx: MidiFx[],
        clipOverrides: Record<string, unknown> = {},
        toBeat = 4
    ): Promise<number[][]> {
        (trackStore as { value: unknown }).value = {
            tracks: [midiTrack({ clips: [midiClip(clipOverrides)], midiFx })],
        };
        (midiStore as { value: unknown }).value = { probabilitySeed: 0xdecafbad, notesByClipId: { 'clip-1': CHORD } };

        await scheduleMidiNotes(0, toBeat, 0, new Set<string>(), [], defaultTransportState, 120);

        // 120 bpm: one beat is half a second.
        return vi
            .mocked(scheduleNote)
            .mock.calls.map((call) => [call[2], call[3] * 2, call[4] * 2, call[5]])
            .sort((left, right) => left[1]! - right[1]! || left[0]! - right[0]!);
    }

    it('reuses the unchanged whole-pass transform across scheduler windows', async () => {
        (trackStore as { value: unknown }).value = {
            tracks: [midiTrack({ clips: [midiClip()], midiFx: [fx('arp', { rate: 0.5, mode: 0 })] })],
        };
        (midiStore as { value: unknown }).value = { probabilitySeed: 0xdecafbad, notesByClipId: { 'clip-1': CHORD } };
        const scheduled = new Set<string>();
        for (let fromBeat = 0; fromBeat < 4; fromBeat += 0.25) {
            await scheduleMidiNotes(fromBeat, fromBeat + 0.25, 0, scheduled, [], defaultTransportState, 120);
        }
        const played = vi
            .mocked(scheduleNote)
            .mock.calls.map((call) => [call[2], call[3] * 2, call[4] * 2, call[5]])
            .sort((left, right) => left[1]! - right[1]! || left[0]! - right[0]!);

        expect(played).toEqual([
            [60, 1, 0.5, 100],
            [64, 1.5, 0.5, 100],
        ]);
        expect(passTransforms).toHaveBeenCalledTimes(1);
    });

    it('invalidates a pass after note and chain replacements', async () => {
        const clip = midiClip();
        const originalFx = [fx('velocity', { scale: 0.5, offset: 0 })];
        const setTrack = (midiFx: MidiFx[]) => {
            (trackStore as { value: unknown }).value = { tracks: [midiTrack({ clips: [clip], midiFx })] };
        };
        const setNotes = (notes: typeof CHORD) => {
            (midiStore as { value: unknown }).value = {
                probabilitySeed: 0xdecafbad,
                notesByClipId: { 'clip-1': notes },
            };
        };
        const run = (from: number) =>
            scheduleMidiNotes(from, from + 1, 0, new Set<string>(), [], defaultTransportState, 120);
        setTrack(originalFx);
        setNotes([{ ...CHORD[0]!, startBeat: 0.25 }]);
        await run(0);
        setNotes([
            { ...CHORD[0]!, pitch: 62, startBeat: 1.25 },
            { ...CHORD[0]!, id: 'later', pitch: 65, startBeat: 2.25 },
            { ...CHORD[0]!, id: 'last', pitch: 67, startBeat: 3.25 },
        ]);
        await run(1);
        setTrack([fx('velocity', { scale: 0.25, offset: 0 })]);
        await run(2);
        setTrack([fx('velocity', { scale: 0.25, offset: 0 }, { bypassed: true })]);
        await run(3);

        expect(vi.mocked(scheduleNote).mock.calls.map((call) => [call[2], call[5]])).toEqual([
            [60, 50],
            [62, 50],
            [65, 25],
            [67, 100],
        ]);
        expect(passTransforms).toHaveBeenCalledTimes(4);
    });

    it('invalidates a pass when the selected recording pass changes', async () => {
        const midiFx = [fx('velocity', { scale: 0.5, offset: 0 })];
        const notes = [
            { ...CHORD[0]!, startBeat: 0.25, recordingPassIndex: 0 },
            { ...CHORD[1]!, startBeat: 1.25, recordingPassIndex: 1 },
        ];
        (midiStore as { value: unknown }).value = { probabilitySeed: 0xdecafbad, notesByClipId: { 'clip-1': notes } };
        const setPass = (index: number) => {
            (trackStore as { value: unknown }).value = {
                tracks: [midiTrack({ clips: [midiClip({ midiTakeRecordingPassIndex: index })], midiFx })],
            };
        };
        setPass(0);
        await scheduleMidiNotes(0, 1, 0, new Set<string>(), [], defaultTransportState, 120);
        setPass(1);
        await scheduleMidiNotes(1, 2, 0, new Set<string>(), [], defaultTransportState, 120);
        expect(vi.mocked(scheduleNote).mock.calls.map((call) => [call[2], call[5]])).toEqual([
            [60, 50],
            [64, 50],
        ]);
        expect(passTransforms).toHaveBeenCalledTimes(2);
    });

    it('invalidates a frozen pass when fragment geometry changes', async () => {
        const source = {
            sourceClipId: 'source-clip',
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
            rows: {
                notes: { present: true as const, value: CHORD },
                controlChanges: { present: false as const, value: [] },
                pitchBends: { present: false as const, value: [] },
            },
        };
        vi.mocked(resolveClipsWithComping).mockImplementation((_trackId, clips) =>
            clips.map((clip) => ({
                ...clip,
                regionStartBeat: clip.startBeat,
                regionEndBeat: clip.endBeat,
                sourceStartBeat: 0,
                midiTakeSource: source,
            }))
        );
        const midiFx = [fx('arp', { rate: 0.5, mode: 0 })];
        (midiStore as { value: unknown }).value = { probabilitySeed: 0xdecafbad, notesByClipId: {} };
        const setClip = (endBeat: number) => {
            (trackStore as { value: unknown }).value = {
                tracks: [midiTrack({ clips: [midiClip({ endBeat })], midiFx })],
            };
        };
        setClip(4);
        await scheduleMidiNotes(0, 0.25, 0, new Set<string>(), [], defaultTransportState, 120);
        await scheduleMidiNotes(0.25, 0.5, 0, new Set<string>(), [], defaultTransportState, 120);
        expect(passTransforms).toHaveBeenCalledTimes(1);
        setClip(1.75);
        await scheduleMidiNotes(1, 1.75, 0, new Set<string>(), [], defaultTransportState, 120);
        expect(vi.mocked(scheduleNote).mock.calls.map((call) => [call[2], call[3] * 2, call[4] * 2])).toEqual([
            [60, 1, 0.5],
            [64, 1.5, 0.25],
        ]);
        expect(passTransforms).toHaveBeenCalledTimes(2);
    });

    it.each(FX_CASES)('plays $name as the law says', async ({ midiFx, expected }) => {
        expect(await scheduledNotes(midiFx)).toEqual(expected);
    });

    it('rolls a frozen fragment on its source clip key and later occurrence', async () => {
        // This is the same second-repeat roll the native and offline specs exercise with the real selector.
        shouldPlayProbability.mockImplementation((input) => {
            if (input.probabilityPercent === 100) {
                return true;
            }
            return (
                input.projectProbabilitySeed === 0xdecafba5 &&
                input.clipId === 'source-clip:midi-fx:fx-probability' &&
                input.eventId === 'selected-row' &&
                input.absoluteOccurrenceIndex === 1
            );
        });
        vi.mocked(resolveClipsWithComping).mockImplementation((_trackId, clips) =>
            clips.map((clip) => ({
                ...clip,
                regionStartBeat: clip.startBeat,
                regionEndBeat: clip.endBeat,
                sourceStartBeat: 0,
                midiTakeId: 'selected',
                midiTakeRecordingPassIndex: 1,
                midiTakeSource: {
                    sourceClipId: 'source-clip',
                    sourceEntryBeat: 5,
                    sourceEndBeat: 9,
                    phaseHeadBeat: 0,
                    passLengthBeats: 4,
                    occurrenceOriginDepthBeats: 0,
                    rows: {
                        notes: {
                            present: true,
                            value: [
                                {
                                    id: 'selected-row',
                                    pitch: 67,
                                    startBeat: 5.5,
                                    duration: 1,
                                    velocity: 100,
                                    recordingPassIndex: 1,
                                },
                            ],
                        },
                        controlChanges: { present: false, value: [] },
                        pitchBends: { present: false, value: [] },
                    },
                },
            }))
        );

        const played = await scheduledNotes(
            [fx('probability', { chance: 50, seed: 8 })],
            { endBeat: 8, loopEnabled: true, loopLength: 4 },
            8
        );

        expect(played).toEqual([[67, 4.5, 1, 100]]);
        const firstPass = {
            projectProbabilitySeed: 0xdecafba5,
            clipId: 'source-clip:midi-fx:fx-probability',
            eventId: 'selected-row',
            probabilityPercent: 50,
            absoluteOccurrenceIndex: 0,
        };
        const fxRolls = shouldPlayProbability.mock.calls
            .map(([input]) => input)
            .filter(({ probabilityPercent }) => probabilityPercent === 50);
        expect(fxRolls).toEqual([firstPass, { ...firstPass, absoluteOccurrenceIndex: 1 }]);
    });

    it('applies the chain to every pass of a looping clip', async () => {
        const played = await scheduledNotes([fx('velocity', { scale: 0.5, offset: 10 })], {
            loopEnabled: true,
            loopLength: 2,
        });

        expect(played).toEqual([
            [60, 1, 1, 60],
            [64, 1, 1, 60],
            [60, 3, 1, 60],
            [64, 3, 1, 60],
        ]);
    });
});
