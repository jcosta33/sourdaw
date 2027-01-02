import { describe, it, expect, vi, beforeEach } from 'vitest';

import { type Clip, type Track, trackStore } from '#/modules/Arrangement/stores';
import { resolveClipsWithComping } from '#/modules/Arrangement/useCases';
import { scheduleFaustNote } from '#/modules/AudioEngine/useCases';
import { automationStore } from '#/modules/Automation/stores';
import { midiStore } from '#/modules/MIDI/stores';
import { projectClipMidiEvents, projectCommittedGroove } from '#/modules/MIDI/useCases';
import { registerFaustDSP } from '#/modules/PluginHost/useCases';
import { getDrumKitDefByIndex, scheduleDrumKitNote } from '#/modules/Synth/useCases';
import { toasterStore } from '#/modules/Toaster/stores';
import { processYeastMidi } from '#/modules/Yeast/useCases';

import { defaultTransportState } from '../../../models/TransportState';
import { tempoMapStore } from '../../../stores/tempoMapStore';
import { timeSignatureMapStore } from '../../../stores/timeSignatureMapStore';
import { kitSwing } from '../kitSwing';
import { liveMidiProcessor } from '../liveMidiProcessor';
import { prepareInitialMidiWindow } from '../prepareInitialMidiWindow';
import { scheduleMidiNotes } from '../scheduleMidiNotes';

const passTransforms = vi.hoisted(() =>
    vi.fn<typeof import('#/utils/trackMidiFx/applyTrackMidiFx').applyTrackMidiFx>()
);
const acceptPreparedOutputNotes = vi.hoisted(() => vi.fn());
const liveDeviceNodes = vi.hoisted(() => ({ value: [] as unknown[] }));
vi.mock('#/utils/trackMidiFx/applyTrackMidiFx', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/utils/trackMidiFx/applyTrackMidiFx')>();
    passTransforms.mockImplementation(actual.applyTrackMidiFx);
    return { ...actual, applyTrackMidiFx: passTransforms };
});

// The engine and Arrangement barrels are mocked whole here, so the composition
// root's registrar cannot load; the device ports it registers are filled
// directly, from the Yeast and Toaster barrels this spec doubles. Scheduling a
// window never reads a rack, and the Yeast store cannot load over the mocked
// track store, so a rack read fails the spec rather than answering.
liveMidiProcessor.configure({
    processBlock: processYeastMidi,
    readRackProcessors: (rackId) => {
        throw new Error(`scheduleMidiNotes read the rack of ${rackId}`);
    },
    acceptPreparedOutputNotes,
});
kitSwing.configure({ currentSwing: (deviceId) => toasterStore.value?.[deviceId]?.kit.swing });

/** Types withheld only inside tests that exercise the generic admission guard. */
const injectedWithheldDeviceTypes = vi.hoisted(() => new Set<string>());

// The real committed-groove projection, captured by the barrel mock below so a
// beforeEach can point the mocked barrel export back at it. Typed through the
// barrel: tests reach foreign modules only through contract folders.
const realCommittedGrooveProjection = vi.hoisted(() => ({
    projectCommittedGroove: null as null | (typeof import('#/modules/MIDI/useCases'))['projectCommittedGroove'],
}));

// The swept `midiStore` view; the barrel mock below serves this holder so the
// existing per-test writes keep working while the rest of the barrel stays real.
const midiStoreView = vi.hoisted(() => ({ value: null as unknown }));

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
        getHeldClips: actual.getHeldClips,
        sanitizeTrackSnapshot: actual.sanitizeTrackSnapshot,
        readSoloWithheldPadTrackIds: () => new Set<string>(),
        readSoloPadWithholding: () => ({
            withheldPadTrackIds: new Set<string>(),
            withheldPadHostTrackIds: new Set<string>(),
        }),
        isFrozenTrackRefusingRecording: actual.isFrozenTrackRefusingRecording,
        addWarpMarker: actual.addWarpMarker,
        markerStore: actual.markerStore,
        readMusicalRange: actual.readMusicalRange,
        readMusicalRangeInputs: actual.readMusicalRangeInputs,
        adjustmentLayerStore: actual.adjustmentLayerStore,
        clipSelectionStore: actual.clipSelectionStore,
        clampDeviceParamWrite: actual.clampDeviceParamWrite,
        clipHasActiveGainEnvelope: actual.clipHasActiveGainEnvelope,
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
        activeRecordingRef: { current: [] },
        trackStore: { value: { tracks: [] } },
        // Pulled in transitively: the real MIDI use-case barrel below reaches
        // Levain's param bridge, whose dependency bundle destructures these off
        // this barrel at module scope. A factory that omits them fails the whole
        // file at import, not at a test.
        persistDeviceParam: vi.fn(),
        resolveEligibleDeviceWriteTarget: vi.fn(),
    };
});
vi.mock('#/modules/MIDI/stores', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/MIDI/stores')>();
    return {
        ...actual,
        // The scheduler reads notes through this one binding; everything else in
        // the barrel — `grooveTemplateStore` included — stays real so the
        // committed-groove projection below runs the production lookup.
        midiStore: {
            get value() {
                return midiStoreView.value;
            },
            set value(next: unknown) {
                midiStoreView.value = next;
            },
        },
    };
});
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
        readSoloWithheldPadIndexes: actual.readSoloWithheldPadIndexes,
        isBuiltinSynthDevice: actual.isBuiltinSynthDevice,
        findPadOutputHost: actual.findPadOutputHost,
        hostsStoredControllers: actual.hostsStoredControllers,
        readStoredControllerDefault: actual.readStoredControllerDefault,
        resolveStoredControllerHosting: actual.resolveStoredControllerHosting,
        hasPadOutputHost: actual.hasPadOutputHost,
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
        getMixLatencySeconds: vi.fn(() => 0),
        ensureTrackStrip: vi.fn(() => ({
            gainNode: {},
            preFaderTap: { connect: vi.fn() },
            deviceNodes: liveDeviceNodes.value,
        })),
        getTrackStrip: vi.fn(),
        getCurrentTime: vi.fn(() => 0),
        getDrumKitByIndex: vi.fn(() => null),
        getAudioContext: vi.fn(() => ({
            sampleRate: 48000,
            createGain: vi.fn(() => ({ connect: vi.fn() })),
        })),
        scheduleFaustNote: vi.fn(),
        startFaustNote: vi.fn(),
        AudioEngineToken: actual.AudioEngineToken,
        readAudioEngine: actual.readAudioEngine,
        // Pulled in transitively by Levain's param bridge and the web-MIDI
        // message-handler bundle through the real MIDI use-case barrel below;
        // omitted members fail the file at import.
        getFactoryDrumKitByIndex: vi.fn(() => null),
        isDeviceCarriedByNativeSession: vi.fn(() => false),
        sendNativeLiveMidiChannel: vi.fn(),
        releaseNativeLiveHolds: vi.fn(),
        discardNativeLiveHoldReleases: vi.fn(),
        sendNativeLiveMidiControl: vi.fn(),
        sendNativeLiveMidiNote: vi.fn(),
        takesCarriedNativeNotes: vi.fn(() => false),
        writeNativeBuiltinParameters: vi.fn(),
    };
});
// The built-in synth voice this spec's notes sound through, read through the AudioEngine port.
const synthVoices = vi.hoisted(() => ({
    getDrumKitDefByIndex: vi.fn<typeof import('#/modules/Synth/useCases').getDrumKitDefByIndex>(() => null),
    // Web-MIDI message-handler bundle, via the real MIDI use-case barrel.
    getSynthParamsFromDevices: vi.fn(() => ({})),
    scheduleDrumKitNote: vi.fn<typeof import('#/modules/Synth/useCases').scheduleDrumKitNote>(() => true),
    scheduleKitNote: vi.fn(),
    scheduleNote: vi.fn(),
}));
const { scheduleNote } = synthVoices;
vi.mock('#/modules/Yeast/useCases', () => ({
    processYeastMidi: vi.fn(),
    getYeastSchedulingLookahead: vi.fn(() => ({ earlyBeats: 0, lateBeats: 0 })),
}));
vi.mock('#/modules/MIDI/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/MIDI/useCases')>();
    // The groove projection stays real: the offset spec below seeds the real
    // `grooveTemplateStore` and the production `applyGrooveTemplate` math must
    // decide the displacement — an identity stub here is what let a
    // groove-displaced start escape the looped phase index (#4657 finding).
    realCommittedGrooveProjection.projectCommittedGroove = actual.projectCommittedGroove;
    return {
        ...actual,
        getChordAtBeat: vi.fn(),
        projectClipMidiEvents: vi.fn(),
        projectCommittedGroove: vi.fn(actual.projectCommittedGroove),
        resolveMidiNoteArticulationId: ({ deviceType, articulation }: { deviceType: string; articulation?: string }) =>
            deviceType === 'levain' && articulation === 'staccato' ? 8 : null,
        transposeForChordTrack: vi.fn((param: unknown) => param),
        shouldPlayMidiEvent: shouldPlayProbability,
    };
});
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

// Audit #4591 — on a track with a Yeast rack, the live scheduler selects and
// owns note-ons on the note's un-offset beat, then shifts the output back by
// the clip's `midiOffsetBeats` and drops it for falling outside the window.
// A clip with a content offset (slip, punch lead-in, comp displacement) wider
// than one scheduler window therefore plays none of its notes live.

type MidiFx = Track['midiFx'][number];
type FxCase = { name: string; midiFx: MidiFx[]; expected: number[][] };

const CHORD = [
    { id: 'c4', pitch: 60, startBeat: 1, duration: 1, velocity: 100 },
    { id: 'e4', pitch: 64, startBeat: 1, duration: 1, velocity: 100 },
];

const FAUST_INSTRUMENT_TYPE = registerFaustDSP('Prepared Playback Synth', 'process = _,_;', [], true).id;

function fx(type: MidiFx['type'], parameterValues: Record<string, number>, overrides: Partial<MidiFx> = {}): MidiFx {
    return { id: `fx-${type}`, name: type, type, bypassed: false, parameterValues, ...overrides };
}

/**
 * The notes each device must produce from CHORD, as [pitch, startBeat, durationBeats, velocity]. The same table is
 * pinned by `scheduleMidiNotesTrackMidiFx.spec.ts` (live synth), `scheduleTrackClips.spec.ts` (offline) and
 * `projectLiveMidiProgramme.spec.ts` (native programme), so equal tables are parity on every route.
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

describe('scheduleMidiNotes — track MIDI FX on a Yeast track', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        liveDeviceNodes.value = [];
        injectedWithheldDeviceTypes.clear();
        synthVoices.getDrumKitDefByIndex.mockImplementation(() => null);
        synthVoices.scheduleDrumKitNote.mockImplementation(() => true);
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
        vi.mocked(processYeastMidi).mockImplementation((input) => Promise.resolve([...input.events]));
        vi.mocked(projectCommittedGroove).mockImplementation(({ events }) => events);
        shouldPlayProbability.mockImplementation(({ probabilityPercent }) => probabilityPercent > 0);
    });

    // 120 bpm: one beat is half a second. Windows tile the clip, as the playhead scheduler's ticks do.
    const WINDOW_BEATS = 0.25;

    async function scheduledNotes(midiFx: MidiFx[], clipOverrides: Record<string, unknown> = {}): Promise<number[][]> {
        const track = midiTrack({
            clips: [midiClip(clipOverrides)],
            devices: [{ id: 'yeast-rack', name: 'Yeast', type: 'yeast', bypassed: false, parameterValues: {} }],
            midiFx,
        });
        (trackStore as { value: unknown }).value = { tracks: [track] };
        (midiStore as { value: unknown }).value = { probabilitySeed: 0xdecafbad, notesByClipId: { 'clip-1': CHORD } };
        const scheduled = new Set<string>();
        for (let fromBeat = 0; fromBeat < 4; fromBeat += WINDOW_BEATS) {
            await scheduleMidiNotes(fromBeat, fromBeat + WINDOW_BEATS, 0, scheduled, [], defaultTransportState, 120);
        }
        return vi
            .mocked(scheduleNote)
            .mock.calls.map((call) => [call[2], call[3] * 2, call[4] * 2, call[5]])
            .sort((left, right) => left[1]! - right[1]! || left[0]! - right[0]!);
    }

    async function prepareWindow(track: Track, notes: Record<string, unknown>[]) {
        (trackStore as { value: unknown }).value = { tracks: [track] };
        (midiStore as { value: unknown }).value = {
            probabilitySeed: 0xdecafbad,
            notesByClipId: { 'clip-1': notes },
        };
        const ticket = {
            isCurrent: () => true,
            claimColdStart: () => true,
            allowExtendedStartup: true,
        };
        const cancellation = {
            generation: 1,
            discontinuityEpoch: 0,
            isCurrent: () => true,
            yeastRouteLineage: new Map(),
        };
        const prepared = await prepareInitialMidiWindow(0, 2, defaultTransportState, cancellation, {
            trackState: trackStore.value,
            midiState: midiStore.value,
            tempoState: tempoMapStore.value,
            isCurrent: () => true,
            browserPlayStartup: ticket,
        });
        expect(prepared).not.toBeNull();
        return { prepared: prepared!, cancellation };
    }

    it('reuses the unchanged whole-pass transform across scheduler windows', async () => {
        const played = await scheduledNotes([fx('arp', { rate: 0.5, mode: 0 })]);

        expect(played).toEqual([
            [60, 1, 0.5, 100],
            [64, 1.5, 0.5, 100],
        ]);
        expect(passTransforms).toHaveBeenCalledTimes(1);
    });

    it.each(FX_CASES)('plays $name as the law says', async ({ midiFx, expected }) => {
        expect(await scheduledNotes(midiFx)).toEqual(expected);
    });

    it('rolls the raw Yeast loop on each absolute occurrence', async () => {
        const { shouldPlayMidiEvent } =
            await vi.importActual<typeof import('#/modules/MIDI/useCases')>('#/modules/MIDI/useCases');
        shouldPlayProbability.mockImplementation(shouldPlayMidiEvent);

        const played = await scheduledNotes([fx('probability', { chance: 50, seed: 8 })], {
            loopEnabled: true,
            loopLength: 2,
        });

        expect(played).toEqual([
            [64, 1, 1, 100],
            [60, 3, 1, 100],
        ]);
        const firstNoteRolls = shouldPlayProbability.mock.calls
            .map(([input]) => input)
            .filter(({ eventId, probabilityPercent }) => eventId === 'c4' && probabilityPercent === 50);
        for (const roll of firstNoteRolls) {
            expect(roll).toMatchObject({
                projectProbabilitySeed: 0xdecafba5,
                clipId: 'clip-1:midi-fx:fx-probability',
            });
        }
        expect(new Set(firstNoteRolls.map(({ absoluteOccurrenceIndex }) => absoluteOccurrenceIndex))).toEqual(
            new Set([0, 1])
        );
    });

    it('applies the chain to the notes of a frozen take', async () => {
        vi.mocked(resolveClipsWithComping).mockImplementation((_trackId, clips) =>
            clips.map((clip) => ({
                ...clip,
                regionStartBeat: clip.startBeat,
                regionEndBeat: clip.endBeat,
                sourceStartBeat: clip.startBeat,
                midiTakeId: 'selected',
                midiTakeRecordingPassIndex: 1,
                midiTakeSource: {
                    sourceClipId: 'clip-1',
                    sourceEntryBeat: 5,
                    sourceEndBeat: 9,
                    phaseHeadBeat: 0,
                    passLengthBeats: 4,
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

        expect(await scheduledNotes([fx('velocity', { scale: 0.5, offset: 0 })])).toEqual([[67, 0.5, 1, 50]]);
    });

    it('accepts prepared outputs only after the scheduler emits them', async () => {
        const track = midiTrack({
            clips: [midiClip()],
            devices: [{ id: 'yeast-rack', name: 'Yeast', type: 'yeast', bypassed: false, parameterValues: {} }],
        });
        (trackStore as { value: unknown }).value = { tracks: [track] };
        (midiStore as { value: unknown }).value = {
            probabilitySeed: 0xdecafbad,
            notesByClipId: { 'clip-1': CHORD },
        };
        const current = true;
        const ticket = {
            isCurrent: () => current,
            claimColdStart: () => true,
            allowExtendedStartup: true,
        };
        const cancellation = {
            generation: 1,
            discontinuityEpoch: 0,
            isCurrent: () => current,
            yeastRouteLineage: new Map(),
        };
        const prepared = await prepareInitialMidiWindow(0, 2, defaultTransportState, cancellation, {
            trackState: trackStore.value,
            midiState: midiStore.value,
            tempoState: tempoMapStore.value,
            isCurrent: () => current,
            browserPlayStartup: ticket,
        });
        expect(prepared).not.toBeNull();
        const preparedYeast = prepared!.yeastByTrack.get('track-1');
        expect(preparedYeast?.processedEvents.length).toBeGreaterThan(0);
        expect(preparedYeast?.preparedStartup?.isCurrent()).toBe(true);
        expect(acceptPreparedOutputNotes).not.toHaveBeenCalled();

        await scheduleMidiNotes(0, 2, 0, new Set(), [], defaultTransportState, 120, cancellation, false, prepared!);

        expect(acceptPreparedOutputNotes).toHaveBeenCalledExactlyOnceWith(
            preparedYeast!.processedEvents,
            'track-1',
            preparedYeast!.preparedStartup
        );
        const acceptedEvents = acceptPreparedOutputNotes.mock.calls[0]?.[0] ?? [];
        const voicedPitches = new Set(vi.mocked(scheduleNote).mock.calls.map((call) => call[2]));
        const acceptedNotePitches = acceptedEvents.flatMap((event: { kind: { type: string; note: number } }) =>
            event.kind.type === 'noteOn' ? [event.kind.note] : []
        );
        expect(acceptedNotePitches.length).toBeGreaterThan(0);
        expect(acceptedNotePitches.every((pitch: number) => voicedPitches.has(pitch))).toBe(true);
    });

    it('accepts no prepared note events for a track whose receiving instrument is bypassed', async () => {
        const track = midiTrack({
            clips: [midiClip()],
            devices: [
                { id: 'yeast-rack', name: 'Yeast', type: 'yeast', bypassed: false, parameterValues: {} },
                { id: 'levain-1', name: 'Levain', type: 'levain', bypassed: true, parameterValues: {} },
            ],
        });
        (trackStore as { value: unknown }).value = { tracks: [track] };
        (midiStore as { value: unknown }).value = {
            probabilitySeed: 0xdecafbad,
            notesByClipId: { 'clip-1': CHORD },
        };
        const current = true;
        const ticket = {
            isCurrent: () => current,
            claimColdStart: () => true,
            allowExtendedStartup: true,
        };
        const cancellation = {
            generation: 1,
            discontinuityEpoch: 0,
            isCurrent: () => current,
            yeastRouteLineage: new Map(),
        };
        const prepared = await prepareInitialMidiWindow(0, 2, defaultTransportState, cancellation, {
            trackState: trackStore.value,
            midiState: midiStore.value,
            tempoState: tempoMapStore.value,
            isCurrent: () => current,
            browserPlayStartup: ticket,
        });
        expect(prepared).not.toBeNull();
        const preparedYeast = prepared!.yeastByTrack.get('track-1');
        expect(preparedYeast?.processedEvents.length).toBeGreaterThan(0);

        await scheduleMidiNotes(0, 2, 0, new Set(), [], defaultTransportState, 120, cancellation, false, prepared!);

        expect(scheduleNote).not.toHaveBeenCalled();
        expect(acceptPreparedOutputNotes).toHaveBeenCalledExactlyOnceWith(
            [],
            'track-1',
            preparedYeast!.preparedStartup
        );
    });

    it('accepts only the prepared notes the worklet receiver voices, skipping a zero-duration note', async () => {
        const noteOn = vi.fn();
        liveDeviceNodes.value = [
            {
                type: 'levain',
                deviceId: 'levain-1',
                levainControls: { ready: true, noteOn, noteOff: vi.fn(), noteExpression: vi.fn() },
            },
        ];
        const track = midiTrack({
            clips: [midiClip()],
            devices: [
                { id: 'yeast-rack', name: 'Yeast', type: 'yeast', bypassed: false, parameterValues: {} },
                { id: 'levain-1', name: 'Levain', type: 'levain', bypassed: false, parameterValues: {} },
            ],
        });
        (trackStore as { value: unknown }).value = { tracks: [track] };
        (midiStore as { value: unknown }).value = {
            probabilitySeed: 0xdecafbad,
            notesByClipId: {
                'clip-1': [
                    { id: 'sounding', pitch: 60, startBeat: 1, duration: 0.5, velocity: 100 },
                    { id: 'zero-duration', pitch: 62, startBeat: 1.25, duration: 0.5, velocity: 100 },
                ],
            },
        };
        // The rack releases this note on its own onset, the zero-length output a
        // processor's timing can produce even when the source note has length.
        vi.mocked(processYeastMidi).mockImplementation(({ events }) => {
            const zeroOnset = events.find((event) => event.kind.type === 'noteOn' && event.kind.note === 62);
            return Promise.resolve(
                events.map((event) => {
                    if (event.kind.type !== 'noteOn' && event.kind.type !== 'noteOff') {
                        return event;
                    }
                    if (event.kind.note !== 62 || zeroOnset?.kind.type !== 'noteOn') {
                        return event;
                    }
                    if (event.kind.type === 'noteOn') {
                        return { ...event, durationSamples: 0, durationPpq: 0 };
                    }
                    return {
                        ...event,
                        timeSamples: zeroOnset.timeSamples,
                        timePpq: zeroOnset.timePpq ?? 1.25,
                    };
                })
            );
        });
        const current = true;
        const ticket = {
            isCurrent: () => current,
            claimColdStart: () => true,
            allowExtendedStartup: true,
        };
        const cancellation = {
            generation: 1,
            discontinuityEpoch: 0,
            isCurrent: () => current,
            yeastRouteLineage: new Map(),
        };
        const prepared = await prepareInitialMidiWindow(0, 2, defaultTransportState, cancellation, {
            trackState: trackStore.value,
            midiState: midiStore.value,
            tempoState: tempoMapStore.value,
            isCurrent: () => current,
            browserPlayStartup: ticket,
        });
        expect(prepared).not.toBeNull();
        const preparedYeast = prepared!.yeastByTrack.get('track-1');
        expect(preparedYeast?.processedEvents.filter((event) => event.kind.type === 'noteOn')).toHaveLength(2);

        await scheduleMidiNotes(0, 2, 0, new Set(), [], defaultTransportState, 120, cancellation, false, prepared!);

        expect(noteOn).toHaveBeenCalledTimes(1);
        expect(noteOn.mock.calls[0]?.[0]).toBe(60);
        expect(acceptPreparedOutputNotes).toHaveBeenCalledOnce();
        expect(acceptPreparedOutputNotes.mock.calls[0]?.[1]).toBe('track-1');
        expect(acceptPreparedOutputNotes.mock.calls[0]?.[2]).toBe(preparedYeast!.preparedStartup);
        const acceptedEvents = acceptPreparedOutputNotes.mock.calls[0]?.[0] ?? [];
        expect(
            acceptedEvents.map((event: { kind: { type: string; note: number } }) => [event.kind.type, event.kind.note])
        ).toEqual([
            ['noteOn', 60],
            ['noteOff', 60],
        ]);
    });

    it('accepts no prepared output for a synthesized drum kit pitch that has no voice', async () => {
        const kit = getDrumKitDefByIndex(0);
        expect(kit?.voices.some((voice) => voice.midiNote === 41)).toBe(false);
        synthVoices.getDrumKitDefByIndex.mockImplementation(getDrumKitDefByIndex);
        synthVoices.scheduleDrumKitNote.mockImplementation(scheduleDrumKitNote);
        const track = midiTrack({
            clips: [midiClip()],
            devices: [
                { id: 'yeast-rack', name: 'Yeast', type: 'yeast', bypassed: false, parameterValues: {} },
                {
                    id: 'drum-1',
                    name: '808 Drum Machine',
                    type: 'builtin-drum-machine-808',
                    bypassed: false,
                    parameterValues: { kit: 0 },
                },
            ],
        });
        const { prepared, cancellation } = await prepareWindow(track, [
            { id: 'uncovered', pitch: 41, startBeat: 1, duration: 0.5, velocity: 100 },
        ]);
        const preparedYeast = prepared.yeastByTrack.get('track-1');
        expect(preparedYeast?.processedEvents.some((event) => event.kind.type === 'noteOn')).toBe(true);

        await scheduleMidiNotes(0, 2, 0, new Set(), [], defaultTransportState, 120, cancellation, false, prepared);

        expect(synthVoices.scheduleDrumKitNote).toHaveBeenCalledOnce();
        expect(synthVoices.scheduleDrumKitNote).toHaveBeenCalledWith(
            expect.anything(),
            expect.anything(),
            kit,
            41,
            expect.any(Number),
            100,
            1,
            1
        );
        expect(acceptPreparedOutputNotes).toHaveBeenCalledOnce();
        expect(acceptPreparedOutputNotes.mock.calls[0]?.[0]).toEqual([]);
    });

    it('accepts no prepared output for a loading worklet receiver', async () => {
        const noteOn = vi.fn();
        const noteOff = vi.fn();
        liveDeviceNodes.value = [
            {
                type: 'levain',
                deviceId: 'levain-1',
                levainControls: { ready: false, noteOn, noteOff, noteExpression: vi.fn() },
            },
        ];
        const track = midiTrack({
            clips: [midiClip()],
            devices: [
                { id: 'yeast-rack', name: 'Yeast', type: 'yeast', bypassed: false, parameterValues: {} },
                { id: 'levain-1', name: 'Levain', type: 'levain', bypassed: false, parameterValues: {} },
            ],
        });
        const { prepared, cancellation } = await prepareWindow(track, CHORD);
        const preparedYeast = prepared.yeastByTrack.get('track-1');
        expect(preparedYeast?.processedEvents.length).toBeGreaterThan(0);

        await scheduleMidiNotes(0, 2, 0, new Set(), [], defaultTransportState, 120, cancellation, false, prepared);

        expect(noteOn).not.toHaveBeenCalled();
        expect(noteOff).not.toHaveBeenCalled();
        expect(acceptPreparedOutputNotes).toHaveBeenCalledOnce();
        expect(acceptPreparedOutputNotes.mock.calls[0]?.[0]).toEqual([]);
    });

    it('accepts no prepared output for a toaster whose controls are not ready', async () => {
        const noteOn = vi.fn();
        liveDeviceNodes.value = [
            {
                type: 'toaster',
                deviceId: 'toaster-1',
                toasterControls: { ready: false, noteOn },
            },
        ];
        const track = midiTrack({
            clips: [midiClip()],
            devices: [
                { id: 'yeast-rack', name: 'Yeast', type: 'yeast', bypassed: false, parameterValues: {} },
                { id: 'toaster-1', name: 'Toaster', type: 'toaster', bypassed: false, parameterValues: {} },
            ],
        });
        const { prepared, cancellation } = await prepareWindow(track, [
            { id: 'pad', pitch: 36, startBeat: 1, duration: 0.5, velocity: 100 },
        ]);
        const preparedYeast = prepared.yeastByTrack.get('track-1');
        expect(preparedYeast?.processedEvents.length).toBeGreaterThan(0);

        await scheduleMidiNotes(0, 2, 0, new Set(), [], defaultTransportState, 120, cancellation, false, prepared);

        expect(noteOn).not.toHaveBeenCalled();
        expect(acceptPreparedOutputNotes).toHaveBeenCalledOnce();
        expect(acceptPreparedOutputNotes.mock.calls[0]?.[0]).toEqual([]);
    });

    it('dispatches to a not-ready Faust placeholder without accepting its prepared output', async () => {
        liveDeviceNodes.value = [
            {
                type: FAUST_INSTRUMENT_TYPE,
                deviceId: 'faust-1',
                controller: { keyOn: vi.fn(), keyOff: vi.fn() },
            },
        ];
        const track = midiTrack({
            clips: [midiClip()],
            devices: [
                { id: 'yeast-rack', name: 'Yeast', type: 'yeast', bypassed: false, parameterValues: {} },
                {
                    id: 'faust-1',
                    name: 'Faust Instrument',
                    type: FAUST_INSTRUMENT_TYPE,
                    bypassed: false,
                    parameterValues: {},
                },
            ],
        });
        const { prepared, cancellation } = await prepareWindow(track, CHORD);
        const preparedYeast = prepared.yeastByTrack.get('track-1');
        expect(preparedYeast?.processedEvents.length).toBeGreaterThan(0);

        await scheduleMidiNotes(0, 2, 0, new Set(), [], defaultTransportState, 120, cancellation, false, prepared);

        expect(scheduleFaustNote).toHaveBeenCalledTimes(2);
        expect(vi.mocked(scheduleFaustNote).mock.calls.map((call) => call[2])).toEqual([60, 64]);
        expect(acceptPreparedOutputNotes).toHaveBeenCalledOnce();
        expect(acceptPreparedOutputNotes.mock.calls[0]?.[0]).toEqual([]);
    });

    it('dispatches to a missing Faust receiver node without accepting its prepared output', async () => {
        const track = midiTrack({
            clips: [midiClip()],
            devices: [
                { id: 'yeast-rack', name: 'Yeast', type: 'yeast', bypassed: false, parameterValues: {} },
                {
                    id: 'faust-1',
                    name: 'Faust Instrument',
                    type: FAUST_INSTRUMENT_TYPE,
                    bypassed: false,
                    parameterValues: {},
                },
            ],
        });
        const { prepared, cancellation } = await prepareWindow(track, CHORD);
        const preparedYeast = prepared.yeastByTrack.get('track-1');
        expect(preparedYeast?.processedEvents.length).toBeGreaterThan(0);

        await scheduleMidiNotes(0, 2, 0, new Set(), [], defaultTransportState, 120, cancellation, false, prepared);

        expect(scheduleFaustNote).toHaveBeenCalledTimes(2);
        expect(acceptPreparedOutputNotes).toHaveBeenCalledOnce();
        expect(acceptPreparedOutputNotes.mock.calls[0]?.[0]).toEqual([]);
    });

    it('dispatches to a ready Faust receiver without a real keyOn without accepting its prepared output', async () => {
        liveDeviceNodes.value = [
            {
                type: FAUST_INSTRUMENT_TYPE,
                deviceId: 'faust-1',
                controller: { ready: true, keyOff: vi.fn() },
            },
        ];
        const track = midiTrack({
            clips: [midiClip()],
            devices: [
                { id: 'yeast-rack', name: 'Yeast', type: 'yeast', bypassed: false, parameterValues: {} },
                {
                    id: 'faust-1',
                    name: 'Faust Instrument',
                    type: FAUST_INSTRUMENT_TYPE,
                    bypassed: false,
                    parameterValues: {},
                },
            ],
        });
        const { prepared, cancellation } = await prepareWindow(track, CHORD);
        const preparedYeast = prepared.yeastByTrack.get('track-1');
        expect(preparedYeast?.processedEvents.length).toBeGreaterThan(0);

        await scheduleMidiNotes(0, 2, 0, new Set(), [], defaultTransportState, 120, cancellation, false, prepared);

        expect(scheduleFaustNote).toHaveBeenCalledTimes(2);
        expect(acceptPreparedOutputNotes).toHaveBeenCalledOnce();
        expect(acceptPreparedOutputNotes.mock.calls[0]?.[0]).toEqual([]);
    });

    it('dispatches to a withheld Faust instrument without accepting its prepared output', async () => {
        injectedWithheldDeviceTypes.add(FAUST_INSTRUMENT_TYPE);
        liveDeviceNodes.value = [
            {
                type: FAUST_INSTRUMENT_TYPE,
                deviceId: 'faust-1',
                controller: { ready: true, keyOn: vi.fn(), keyOff: vi.fn() },
            },
        ];
        const track = midiTrack({
            clips: [midiClip()],
            devices: [
                { id: 'yeast-rack', name: 'Yeast', type: 'yeast', bypassed: false, parameterValues: {} },
                {
                    id: 'faust-1',
                    name: 'Faust Instrument',
                    type: FAUST_INSTRUMENT_TYPE,
                    bypassed: false,
                    parameterValues: {},
                },
            ],
        });
        const { prepared, cancellation } = await prepareWindow(track, CHORD);
        const preparedYeast = prepared.yeastByTrack.get('track-1');
        expect(preparedYeast?.processedEvents.length).toBeGreaterThan(0);

        await scheduleMidiNotes(0, 2, 0, new Set(), [], defaultTransportState, 120, cancellation, false, prepared);

        expect(scheduleFaustNote).toHaveBeenCalledTimes(2);
        expect(acceptPreparedOutputNotes).toHaveBeenCalledOnce();
        expect(acceptPreparedOutputNotes.mock.calls[0]?.[0]).toEqual([]);
    });

    it('schedules and accepts a prepared note for a ready Faust receiver with keyOn', async () => {
        liveDeviceNodes.value = [
            {
                type: FAUST_INSTRUMENT_TYPE,
                deviceId: 'faust-1',
                controller: { ready: true, keyOn: vi.fn(), keyOff: vi.fn() },
            },
        ];
        const track = midiTrack({
            clips: [midiClip()],
            devices: [
                { id: 'yeast-rack', name: 'Yeast', type: 'yeast', bypassed: false, parameterValues: {} },
                {
                    id: 'faust-1',
                    name: 'Faust Instrument',
                    type: FAUST_INSTRUMENT_TYPE,
                    bypassed: false,
                    parameterValues: {},
                },
            ],
        });
        const { prepared, cancellation } = await prepareWindow(track, [
            { id: 'sounding', pitch: 60, startBeat: 1, duration: 0.5, velocity: 100 },
        ]);
        const preparedYeast = prepared.yeastByTrack.get('track-1');
        expect(preparedYeast?.processedEvents.some((event) => event.kind.type === 'noteOn')).toBe(true);

        await scheduleMidiNotes(0, 2, 0, new Set(), [], defaultTransportState, 120, cancellation, false, prepared);

        expect(scheduleFaustNote).toHaveBeenCalledOnce();
        expect(vi.mocked(scheduleFaustNote).mock.calls[0]?.slice(0, 3)).toEqual(['track-1', 'faust-1', 60]);
        expect(acceptPreparedOutputNotes).toHaveBeenCalledOnce();
        const acceptedEvents = acceptPreparedOutputNotes.mock.calls[0]?.[0] ?? [];
        expect(
            acceptedEvents.some(
                (event: { kind: { type: string; note: number } }) =>
                    event.kind.type === 'noteOn' && event.kind.note === 60
            )
        ).toBe(true);
    });

    it('does not accept a prepared window after it is no longer current', async () => {
        const track = midiTrack({
            clips: [midiClip()],
            devices: [{ id: 'yeast-rack', name: 'Yeast', type: 'yeast', bypassed: false, parameterValues: {} }],
        });
        (trackStore as { value: unknown }).value = { tracks: [track] };
        (midiStore as { value: unknown }).value = {
            probabilitySeed: 0xdecafbad,
            notesByClipId: { 'clip-1': CHORD },
        };
        let current = true;
        const ticket = {
            isCurrent: () => current,
            claimColdStart: () => true,
            allowExtendedStartup: true,
        };
        const cancellation = {
            generation: 1,
            discontinuityEpoch: 0,
            isCurrent: () => current,
            yeastRouteLineage: new Map(),
        };
        const prepared = await prepareInitialMidiWindow(0, 2, defaultTransportState, cancellation, {
            trackState: trackStore.value,
            midiState: midiStore.value,
            tempoState: tempoMapStore.value,
            isCurrent: () => current,
            browserPlayStartup: ticket,
        });
        expect(prepared).not.toBeNull();

        current = false;
        await scheduleMidiNotes(0, 2, 0, new Set(), [], defaultTransportState, 120, cancellation, false, prepared!);

        expect(acceptPreparedOutputNotes).not.toHaveBeenCalled();
    });
});
