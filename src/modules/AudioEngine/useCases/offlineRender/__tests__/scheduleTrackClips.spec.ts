import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import { type TakeLaneStoreState, type Track } from '#/modules/Arrangement/stores';
import { modulationStore } from '#/modules/Automation/stores';
import { setModulationDependencies } from '#/modules/Automation/useCases';
import { type MidiStoreState } from '#/modules/MIDI/stores';
// The real projection, as the composition root injects it: a controller's
// placement is the behaviour under test and it carries no store or groove state.
import {
    createGrooveMidiEventProjector,
    projectChannelBend,
    projectClipControllerEvents,
    shouldPlayMidiEvent,
} from '#/modules/MIDI/useCases';
import * as synthVoices from '#/modules/Synth/useCases';
import {
    beatAtSecondsFromAnchor,
    projectPpqEndpoints as projectTransportEndpoints,
    resolveTempoAtBeat,
} from '#/modules/Transport/useCases';
import { dbToGain } from '#/utils/audioLevelLaw';

import { makeCeilingClipCurve } from '../../../repositories/devices/dynamics/makeCeilingClipCurve';
import {
    type DeviceNoteExpressionRequest,
    type DeviceNoteOnRequest,
} from '../../../repositories/deviceStrategy/AudioDeviceStrategy';
import { type ScheduleCall } from '../../../repositories/offlineScheduler/makeOfflineFrameScheduler';
import { offlineDeviceParameterLawState } from '../../../repositories/offlineScheduler/offlineDeviceParameterLawState';
import { type OfflineMidiProbabilitySelector } from '../../../repositories/offlineScheduler/offlineMidiEventProjectorState';
import { type OfflineYeastMidiProcessor } from '../../../repositories/offlineScheduler/offlineYeastMidiProcessorState';
import { type DeviceNodeEntry } from '../../buildDeviceChain';
import { configureOfflineDeviceParameterLaw } from '../../configureOfflineDeviceParameterLaw';
import { builtinSynthVoice } from '../../scheduling/builtinSynthVoice';
import { acquireRenderLock } from '../acquireRenderLock';
import { cancelExport } from '../exportCancellation';
import { exportCancellationState } from '../exportCancellationState';
import { isCancelRequested } from '../isCancelRequested';
import { schedulePendingSuspends } from '../schedulePendingSuspends';
import { scheduleTrackClips } from '../scheduleTrackClips';
import { type PendingControlWorkletEvent, type PendingNoteWorkletEvent, type PendingWorkletEvent } from '../types';

// The voices this spec's notes sound through, as the composition root registers them.
builtinSynthVoice.configure(synthVoices);

function isPendingNoteWorkletEvent(event: PendingWorkletEvent): event is PendingNoteWorkletEvent {
    return event.type === 'on' || event.type === 'off';
}

function isPendingControlWorkletEvent(event: PendingWorkletEvent): event is PendingControlWorkletEvent {
    return event.type === 'control' || event.type === 'closing-control';
}

/** The events that address a voice (notes and their expression), which carry a pitch; a controller does not. */
function voiceEvents(
    events: readonly PendingWorkletEvent[]
): Exclude<PendingWorkletEvent, PendingControlWorkletEvent>[] {
    return events.filter(
        (event): event is Exclude<PendingWorkletEvent, PendingControlWorkletEvent> =>
            !isPendingControlWorkletEvent(event)
    );
}

// Local, field-identical replica of Arrangement's TrackDummy fixture — foreign
// test fixtures have no compliant cross-module path (models are not re-exported).
const TrackDummy = {
    create: (overrides?: Partial<Track>): Track => ({
        id: 'track-1',
        name: 'Track 1',
        kind: 'audio',
        muted: false,
        soloed: false,
        armed: false,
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
        inputId: null,
        activeAlternativeId: 'alt-1',
        alternatives: [{ id: 'alt-1', name: 'Alternative 1', clips: [] }],
        vcaGroupId: null,
        midiOutputTrackId: null,
        followChordTrack: false,
        midiFx: [],
        ...overrides,
    }),
};

const mocks = vi.hoisted(() => {
    const projection: {
        startOffset: number;
        velocity: number | null;
        yeastTranspose: number;
        /** Events the Yeast stand-in adds to the ones it was handed, as a generator would. */
        yeastGenerated: Parameters<OfflineYeastMidiProcessor>[0]['events'];
    } = {
        startOffset: 0,
        velocity: null,
        yeastTranspose: 0,
        yeastGenerated: [],
    };
    return {
        getCompensationDelay: vi.fn<(trackId: string) => number>(() => 0),
        scheduleTrackAutomation: vi.fn(),
        transportValue: { value: null as { scheduleGrainMs: number } | null },
        takeLaneValue: { value: null as TakeLaneStoreState | null },
        automationValue: {
            value: null as {
                lanes: Array<{
                    id: string;
                    trackId: string;
                    parameterId: string;
                    enabled: boolean;
                }>;
            } | null,
        },
        audioBufferCache: { get: vi.fn(() => undefined) },
        projectMidiEvents: vi.fn<(input: unknown) => void>(),
        processYeastMidi: vi.fn<(input: unknown) => void>(),
        projectChordPitch: vi.fn(
            ({ pitch, referenceBeat, targetBeat }: { pitch: number; referenceBeat: number; targetBeat: number }) =>
                pitch + targetBeat - referenceBeat
        ),
        evaluateAutomationValue: vi.fn<(laneId: string, beat: number) => number | null>(() => null),
        resolveArticulationId: vi.fn(({ articulation }: { articulation: string | undefined }) =>
            articulation === 'staccato' ? 8 : null
        ),
        getDrumKitDefByIndex: vi.fn<() => unknown>(() => null),
        getSynthParamsFromDevices: vi.fn<() => unknown>(() => null),
        scheduleDrumKitNote: vi.fn(),
        scheduleKitNote: vi.fn(),
        scheduleNoteOffline: vi.fn(),
        resolveDrumKit: vi.fn<() => unknown>(() => null),
        shouldPlayMidiEvent: vi.fn<OfflineMidiProbabilitySelector>(({ probabilityPercent }) => probabilityPercent > 0),
        /** Flips the scheduler double onto the real `scheduleTrackAutomation`. */
        runProductionScheduler: false,
        projection,
    };
});

type ProjectableMidiEvent = {
    id: string;
    startBeat: number;
    duration: number;
    velocity: number;
};

type ClipMidiEventsInput<Event extends ProjectableMidiEvent> = {
    events: readonly Event[];
    clipId: string;
    clipStartBeat: number;
    clipEndBeat: number;
    iterationStartBeat: number;
    loopLengthBeats: number;
    midiOffsetBeats: number;
    loopEnabled?: boolean;
    clipGrooveAlreadyApplied?: boolean;
    eventsAreAbsolute?: boolean;
    phase?: 'clip-groove' | 'complete';
};

type SequencerMidiEventsInput<Event extends ProjectableMidiEvent> = {
    events: readonly Event[];
    phase: 'sequencer-groove';
};

function projectMidiEvents<Event extends ProjectableMidiEvent>(
    input: ClipMidiEventsInput<Event> | SequencerMidiEventsInput<Event>
): readonly Event[] {
    mocks.projectMidiEvents(input);
    if (input.phase === 'sequencer-groove') {
        return input.events;
    }
    return input.events.map((event) => {
        let startBeat = event.startBeat + mocks.projection.startOffset;
        if (input.phase !== 'clip-groove' && !input.eventsAreAbsolute) {
            startBeat =
                input.iterationStartBeat + event.startBeat - input.midiOffsetBeats + mocks.projection.startOffset;
        }
        if (mocks.projection.velocity === null) {
            return { ...event, startBeat };
        }
        return { ...event, startBeat, velocity: mocks.projection.velocity };
    });
}

function processYeastMidi(input: Parameters<OfflineYeastMidiProcessor>[0]): ReturnType<OfflineYeastMidiProcessor> {
    mocks.processYeastMidi(input);
    const events = [...input.events, ...mocks.projection.yeastGenerated].map((event) => ({
        ...event,
        timePpq: event.timePpq ?? event.timeSamples / 24_000,
    }));
    if (mocks.projection.yeastTranspose === 0) {
        return events;
    }
    return events.map((event) => {
        if (event.kind.type !== 'noteOn' && event.kind.type !== 'noteOff') {
            return event;
        }
        return {
            ...event,
            kind: { ...event.kind, note: event.kind.note + mocks.projection.yeastTranspose },
        };
    });
}

function projectPpqEndpoints({
    startPpq,
    endPpq,
    defaultTempo,
    sampleRate,
}: {
    startPpq: number;
    endPpq: number;
    defaultTempo: number;
    sampleRate: number;
}) {
    const startSamples = Math.round((startPpq / defaultTempo) * 60 * sampleRate);
    const endSamples = Math.round((endPpq / defaultTempo) * 60 * sampleRate);
    return {
        startSamples,
        endSamples,
        durationSamples: endSamples - startSamples,
        startSeconds: startSamples / sampleRate,
        endSeconds: endSamples / sampleRate,
        durationSeconds: (endSamples - startSamples) / sampleRate,
    };
}

vi.mock('../../latencyCompensation/compensation/getCompensationDelay', () => ({
    getCompensationDelay: mocks.getCompensationDelay,
}));

// The cases below observe the input `scheduleTrackClips` builds for the
// scheduler, so the scheduler is doubled by default. `runProductionScheduler`
// flips the double onto the real `scheduleTrackAutomation`, which is what lets
// the #4424 propagation case observe the production
// `scheduleTrackClips -> scheduleTrackAutomation` chain end to end.
vi.mock('../../../repositories/offlineScheduler/automationScheduling', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../../repositories/offlineScheduler/automationScheduling')>();
    return {
        scheduleTrackAutomation: (input: Parameters<typeof actual.scheduleTrackAutomation>[0]) => {
            mocks.scheduleTrackAutomation(input);
            if (mocks.runProductionScheduler) {
                actual.scheduleTrackAutomation(input);
            }
        },
    };
});

vi.mock('#/modules/Arrangement/stores', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Arrangement/stores')>();
    return {
        ...actual,
        takeLaneStore: mocks.takeLaneValue,
    };
});

vi.mock('#/modules/Automation/stores', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Automation/stores')>();
    return {
        ...actual,
        automationStore: mocks.automationValue,
    };
});

// The scheduler grain the offline slew has to read is transport state, so the
// spec has to be able to move it off the shipping default.
vi.mock('#/modules/Transport/stores', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Transport/stores')>();
    return {
        ...actual,
        transportStore: mocks.transportValue,
    };
});

vi.mock('../../../stores/audioBufferCache', () => ({
    audioBufferCache: mocks.audioBufferCache,
}));

// Synth note-scheduling helpers are unused on the worklet-instrument path
// (instrumentControls present → events go to pendingWorkletEvents), but the
// module is imported so we stub it to keep it inert.
// Partial: the offline path only calls these five, but the Arrangement barrel
// scheduleTrackClips reads the device-parameter law from also reaches MIDI's
// live-input wiring, which imports other members of this barrel at module load.
vi.mock('#/modules/Synth/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Synth/useCases')>();
    return {
        ...actual,
        getDrumKitDefByIndex: mocks.getDrumKitDefByIndex,
        getSynthParamsFromDevices: mocks.getSynthParamsFromDevices,
        scheduleDrumKitNote: mocks.scheduleDrumKitNote,
        scheduleKitNote: mocks.scheduleKitNote,
        scheduleNoteOffline: mocks.scheduleNoteOffline,
    };
});

vi.mock('#/modules/AudioEngine/services/deviceResolution', () => ({
    resolveDrumKit: mocks.resolveDrumKit,
}));

/** Minimal OfflineAudioContext stub; the connector mints its unity leaves on it. */
function makeOfflineCtx(): OfflineAudioContext {
    return {
        sampleRate: 48_000,
        currentTime: 0,
        createGain: vi.fn(() => ({ gain: { value: 0 }, connect: vi.fn(), disconnect: vi.fn() })),
    } as unknown as OfflineAudioContext;
}

function makeInstrumentEntry(): DeviceNodeEntry {
    return {
        deviceId: 'inst-1',
        deviceType: 'fermenter',
        contributesAudio: true,
        node: {} as DeviceNodeEntry['node'],
        strategy: {} as DeviceNodeEntry['strategy'],
        instrumentControls: {
            noteOn: vi.fn(),
            noteOff: vi.fn(),
        },
    };
}

function makeMidiTrack(): Track {
    return TrackDummy.create({
        id: 'track-inst',
        name: 'Instrument',
        kind: 'midi',
        devices: [{ id: 'inst-1', name: 'Fermenter', type: 'fermenter', bypassed: false, parameterValues: {} }],
        clips: [
            {
                id: 'clip-1',
                trackId: 'track-inst',
                name: 'MIDI Clip',
                startBeat: 0,
                endBeat: 4,
                type: 'midi',
                fadeInBeats: 0,
                fadeOutBeats: 0,
                gain: 1,
                color: '#fff',
                locked: false,
                muted: false,
            },
        ],
    });
}

type MidiPitchBendRow = NonNullable<MidiStoreState>['pitchBendByClipId'][string][number];
type MidiControllerRow = NonNullable<MidiStoreState>['ccByClipId'][string][number];

function makeMidi(): NonNullable<MidiStoreState> {
    return {
        probabilitySeed: 0xdecafbad,
        notesByClipId: {
            'clip-1': [{ id: 'note-1', pitch: 60, startBeat: 1, duration: 1, velocity: 100 }],
        },
        ccByClipId: {},
        pitchBendByClipId: {},
    };
}

type RunScheduleInput = {
    withYeast?: boolean;
    withStoredControl?: boolean;
    withToaster?: boolean;
    followChordTrack?: boolean;
    loopLengthBeats?: number;
    clipEndBeat?: number;
    includeSecondClip?: boolean;
    emptyNotes?: boolean;
    /** The clip has no note list at all, as a clip derived from a controller-only one does. */
    noNoteList?: boolean;
    removeClips?: boolean;
    probability?: number;
    probabilityCorpus?: boolean;
    regionStartBeat?: number;
    automationMode?: Track['automationMode'];
    instrumentParameterValues?: Record<string, number>;
    clipGain?: number;
    noteExpression?: {
        pressure: number;
        slide: number;
        pitchBend: number;
        pitchBendRangeSemitones: number;
    };
    useLegacyScheduler?: boolean;
    trackDeviceType?: string;
    includeSecondNote?: boolean;
    /** Replaces the clip's note list. */
    notes?: NonNullable<MidiStoreState>['notesByClipId'][string];
    abortSignal?: AbortSignal;
    /** Places notes through the groove projector the composition root injects, loop folding included. */
    productionProjection?: boolean;
    /** The track's MIDI FX chain. */
    midiFx?: Track['midiFx'];
    /** The render's frame scheduler, as every production root passes it. */
    scheduleFrame?: ScheduleCall;
};

async function runSchedule({
    withYeast = false,
    withStoredControl = false,
    withToaster = false,
    followChordTrack = false,
    loopLengthBeats,
    clipEndBeat,
    includeSecondClip = false,
    emptyNotes = false,
    noNoteList = false,
    removeClips = false,
    probability,
    probabilityCorpus = false,
    regionStartBeat = 0,
    automationMode,
    instrumentParameterValues,
    clipGain,
    noteExpression,
    useLegacyScheduler = false,
    trackDeviceType,
    includeSecondNote = false,
    notes,
    abortSignal,
    productionProjection = false,
    midiFx,
    scheduleFrame,
}: RunScheduleInput = {}): Promise<PendingWorkletEvent[]> {
    const offlineCtx = makeOfflineCtx();
    const track = makeMidiTrack();
    if (midiFx) {
        track.midiFx = midiFx;
    }
    if (clipEndBeat !== undefined) {
        track.clips[0]!.endBeat = clipEndBeat;
    }
    track.followChordTrack = followChordTrack;
    if (automationMode !== undefined) {
        track.automationMode = automationMode;
    }
    if (instrumentParameterValues) {
        track.devices[0]!.parameterValues = instrumentParameterValues;
    }
    if (trackDeviceType !== undefined) {
        track.devices[0]!.type = trackDeviceType;
    }
    if (clipGain !== undefined) {
        track.clips[0]!.gain = clipGain;
    }
    const midi = makeMidi();
    if (noteExpression) {
        Object.assign(midi.notesByClipId['clip-1']![0]!, noteExpression);
    }
    if (includeSecondNote) {
        midi.notesByClipId['clip-1']!.push({ id: 'note-2', pitch: 62, startBeat: 2, duration: 1, velocity: 90 });
    }
    if (notes) {
        midi.notesByClipId['clip-1'] = notes;
    }
    if (probability !== undefined) {
        midi.notesByClipId['clip-1']![0]!.probability = probability;
    }
    if (probabilityCorpus) {
        midi.notesByClipId['clip-1'] = [
            { id: 'event-alpha', pitch: 60, startBeat: 1, duration: 0.25, velocity: 100, probability: 50 },
            { id: 'event-beta', pitch: 61, startBeat: 1, duration: 0.25, velocity: 100, probability: 50 },
        ];
    }
    if (withYeast) {
        track.devices.push({ id: 'yeast-1', name: 'Yeast', type: 'yeast', bypassed: false, parameterValues: {} });
    }
    if (emptyNotes) {
        midi.notesByClipId['clip-1'] = [];
    }
    if (noNoteList) {
        delete midi.notesByClipId['clip-1'];
    }
    if (removeClips) {
        track.clips = [];
    }
    if (loopLengthBeats !== undefined) {
        track.clips[0]!.loopEnabled = true;
        track.clips[0]!.loopLength = loopLengthBeats;
    }
    if (includeSecondClip) {
        track.clips.push({
            ...track.clips[0]!,
            id: 'clip-2',
            name: 'Second MIDI Clip',
            startBeat: 4,
            endBeat: 8,
            loopEnabled: false,
            loopLength: undefined,
        });
        midi.notesByClipId['clip-2'] = [{ id: 'note-2', pitch: 64, startBeat: 1, duration: 1, velocity: 90 }];
    }
    const entry = makeInstrumentEntry();
    if (withStoredControl) {
        entry.strategy.controlChange = vi.fn();
    }
    if (withToaster) {
        entry.deviceType = 'toaster';
    }
    const deviceEntriesByTrack = new Map<string, DeviceNodeEntry[]>([[track.id, useLegacyScheduler ? [] : [entry]]]);
    const pendingWorkletEvents: PendingWorkletEvent[] = [];

    const inputNode = {} as GainNode;
    const gainNode = {} as GainNode;
    const panNode = {} as StereoPannerNode;
    const destination = {} as AudioNode;

    const projections: Parameters<typeof scheduleTrackClips>[0]['projections'] = {
        projectMidiEvents: productionProjection ? createGrooveMidiEventProjector() : projectMidiEvents,
        projectPpqEndpoints,
        processYeastMidi,
        resolveTempoAtBeat: ({ defaultTempo: tempo }) => tempo,
        selectMidiEventProbability: mocks.shouldPlayMidiEvent,
        projectChordPitch: mocks.projectChordPitch,
        evaluateAutomationValue: mocks.evaluateAutomationValue,
        resolveArticulationId: mocks.resolveArticulationId,
    };
    if (withStoredControl) {
        projections.projectClipControllers = projectClipControllerEvents;
    }

    await scheduleTrackClips({
        offlineCtx,
        track,
        midi,
        trackInputNode: inputNode,
        trackGainNode: gainNode,
        trackPanNode: panNode,
        destination,
        durationSeconds: 60,
        defaultTempo: 120,
        changes: [],
        projections,
        pendingWorkletEvents,
        allTracks: [track],
        deviceEntriesByTrack,
        regionStartBeat,
        abortSignal,
        scheduleFrame,
    });

    return pendingWorkletEvents;
}

const modulationWriter = vi.fn();

let modulatedParamRange = { min: 0, max: 100, defaultValue: 0, automatable: true };

function getModulatedParamRange() {
    return modulatedParamRange;
}

function quantiseIdentity({ value }: { value: number }): number {
    return value;
}

describe('scheduleTrackClips — legacy instrument parity', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.getDrumKitDefByIndex.mockReturnValue(null);
        mocks.getSynthParamsFromDevices.mockReturnValue(null);
        mocks.resolveDrumKit.mockReturnValue(null);
    });

    afterEach(() => {
        mocks.getDrumKitDefByIndex.mockReturnValue(null);
        mocks.getSynthParamsFromDevices.mockReturnValue(null);
        mocks.resolveDrumKit.mockReturnValue(null);
    });

    it('passes clip gain and recorded MPE expression to the offline built-in synth', async () => {
        const synthParams = { waveform: 'sawtooth' };
        const mpe = {
            pressure: 90,
            slide: 45,
            pitchBend: 4_096,
            pitchBendRangeSemitones: 12,
        };
        mocks.getSynthParamsFromDevices.mockReturnValue(synthParams);

        await runSchedule({ useLegacyScheduler: true, clipGain: 0.25, noteExpression: mpe });

        expect(mocks.scheduleNoteOffline).toHaveBeenCalledWith(
            expect.anything(),
            expect.anything(),
            60,
            0.5,
            0.5,
            100,
            synthParams,
            mpe,
            0.25,
            expect.any(Function)
        );
    });

    it('passes clip gain and the kit level as a linear gain to the fixed drum-kit scheduler', async () => {
        const kitDefinition = { name: '808' };
        mocks.getDrumKitDefByIndex.mockReturnValue(kitDefinition);

        await runSchedule({
            useLegacyScheduler: true,
            trackDeviceType: 'builtin-drum-kit',
            instrumentParameterValues: { kit: 0, level: -6 },
            clipGain: 0.35,
        });

        expect(mocks.scheduleDrumKitNote).toHaveBeenCalledWith(
            expect.anything(),
            expect.anything(),
            kitDefinition,
            60,
            0.5,
            100,
            0.35,
            dbToGain(-6),
            expect.any(Function)
        );
    });

    it('passes clip gain and the kit level as a linear gain to the resolved drum-kit scheduler', async () => {
        const drumKit = { name: 'Acoustic' };
        mocks.resolveDrumKit.mockReturnValue(drumKit);

        await runSchedule({
            useLegacyScheduler: true,
            trackDeviceType: 'builtin-drum-machine-analog',
            instrumentParameterValues: { kit: 1, level: -6 },
            clipGain: 0.35,
        });

        expect(mocks.scheduleKitNote).toHaveBeenCalledWith(
            expect.anything(),
            expect.anything(),
            drumKit,
            60,
            0.5,
            0.5,
            100,
            0.35,
            dbToGain(-6),
            expect.any(Function)
        );
    });

    it.each(['builtin-drum-kit', 'builtin-drum-machine-analog'])(
        'keeps kit level and the captured tempo inverse together for a %s region export',
        async (deviceType) => {
            const kit = { name: 'Region kit' };
            if (deviceType === 'builtin-drum-kit') {
                mocks.getDrumKitDefByIndex.mockReturnValue(kit);
            } else {
                mocks.resolveDrumKit.mockReturnValue(kit);
            }
            const changes = [
                { id: 'ramp', beat: 0, tempo: 100, curve: 'linear' as const },
                { id: 'end', beat: 8, tempo: 200, curve: 'instant' as const },
            ];
            const track = makeMidiTrack();
            track.devices[0]!.type = deviceType;
            track.devices[0]!.parameterValues = { kit: 0, level: -6 };
            track.clips[0]!.endBeat = 8;
            track.clips[0]!.gain = 0.35;
            const midi = makeMidi();
            midi.notesByClipId['clip-1']![0]!.startBeat = 5;
            await scheduleTrackClips({
                offlineCtx: makeOfflineCtx(),
                track,
                midi,
                trackInputNode: {} as GainNode,
                trackGainNode: {} as GainNode,
                trackPanNode: {} as StereoPannerNode,
                destination: {} as AudioNode,
                durationSeconds: 10,
                defaultTempo: 120,
                changes,
                regionStartBeat: 4,
                projections: {
                    projectMidiEvents,
                    projectPpqEndpoints: projectTransportEndpoints,
                    beatAtSecondsFromAnchor,
                    resolveTempoAtBeat,
                    processYeastMidi,
                    selectMidiEventProbability: mocks.shouldPlayMidiEvent,
                    projectChordPitch: mocks.projectChordPitch,
                    evaluateAutomationValue: mocks.evaluateAutomationValue,
                },
                allTracks: [track],
                deviceEntriesByTrack: new Map([[track.id, []]]),
                pendingWorkletEvents: [],
            });
            const elapsedToNote = 4.8 * Math.log(162.5 / 150);
            // Notes and the export region each start on their projected sample frame.
            const expectedStart =
                (Math.round(4.8 * Math.log(162.5 / 100) * 48_000) - Math.round(4.8 * Math.log(150 / 100) * 48_000)) /
                48_000;
            const call =
                deviceType === 'builtin-drum-kit'
                    ? mocks.scheduleDrumKitNote.mock.calls[0]
                    : mocks.scheduleKitNote.mock.calls[0];
            expect(call?.[4]).toBeCloseTo(expectedStart, 10);
            expect(call?.slice(-3, -1)).toEqual([0.35, dbToGain(-6)]);
            const automationInput = mocks.scheduleTrackAutomation.mock.calls[0]?.[0] as {
                projectSecondsToBeat: (seconds: number) => number;
            };
            expect(automationInput.projectSecondsToBeat(0)).toBe(4);
            expect(automationInput.projectSecondsToBeat(elapsedToNote)).toBeCloseTo(5, 10);
        }
    );

    it.each<Record<string, number>>([{ kit: 0 }, { kit: 0, gain: 0.8 }, { kit: 0, gain: 0.6 }])(
        'renders a saved kit with no level ($gain legacy gain) at unity, as it rendered before the level existed',
        async (instrumentParameterValues) => {
            mocks.getDrumKitDefByIndex.mockReturnValue({ name: '808' });

            await runSchedule({
                useLegacyScheduler: true,
                trackDeviceType: 'builtin-drum-kit',
                instrumentParameterValues,
            });

            expect(mocks.scheduleDrumKitNote.mock.calls[0]?.slice(5, -1)).toEqual([100, 1, 1]);
        }
    );

    it('preserves routed clip expression and gain through Yeast', async () => {
        const synthParams = { waveform: 'sawtooth' };
        const mpe = { pressure: 90, slide: 45, pitchBend: 4_096, pitchBendRangeSemitones: 12 };
        mocks.getSynthParamsFromDevices.mockReturnValue(synthParams);

        await runSchedule({ useLegacyScheduler: true, withYeast: true, clipGain: 0.25, noteExpression: mpe });

        expect(mocks.scheduleNoteOffline.mock.calls[0]?.slice(7, -1)).toEqual([mpe, 0.25]);
    });

    it('normalizes persisted expression before it reaches oscillator math', async () => {
        mocks.getSynthParamsFromDevices.mockReturnValue({ waveform: 'sawtooth' });

        await runSchedule({
            useLegacyScheduler: true,
            noteExpression: { pressure: 999, slide: -4, pitchBend: 90_000, pitchBendRangeSemitones: 999 },
        });

        expect(mocks.scheduleNoteOffline.mock.calls[0]?.[7]).toEqual({
            pressure: 127,
            slide: 0,
            pitchBend: 8_191,
            pitchBendRangeSemitones: 127,
        });
    });
});

describe('scheduleTrackClips — MIDI plugin-delay compensation', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.takeLaneValue.value = null;
        mocks.automationValue.value = null;
        mocks.getCompensationDelay.mockReturnValue(0);
        mocks.projection.startOffset = 0;
        mocks.projection.velocity = null;
        mocks.projection.yeastTranspose = 0;
        mocks.evaluateAutomationValue.mockReturnValue(null);
        mocks.shouldPlayMidiEvent.mockImplementation(({ probabilityPercent }) => probabilityPercent > 0);
    });

    it.each([
        { recordingPassIndex: 1, heard: [[67, 0.5]] },
        {
            recordingPassIndex: 0,
            heard: [[72, 0.125]],
        },
    ])(
        'renders only the selected pass of a raw recording clip (pass $recordingPassIndex)',
        async ({ recordingPassIndex, heard }) => {
            mocks.takeLaneValue.value = {
                lanes: [
                    {
                        id: 'lane-midi',
                        trackId: 'track-inst',
                        takes: [
                            {
                                id: 'selected',
                                clipId: 'clip-1',
                                name: 'Selected',
                                startBeat: 0,
                                endBeat: 4,
                                selected: true,
                                sourceOffsetBeats: 3.5,
                                recordingPassIndex,
                            },
                        ],
                        activeCompRegions: [{ startBeat: 0, endBeat: 4, takeId: 'selected' }],
                    },
                ],
            };

            const events = await runSchedule({
                notes: [
                    // The earlier pass's last row, inside the window the selected pass reads.
                    {
                        id: 'previous-pass',
                        pitch: 72,
                        startBeat: 3.75,
                        duration: 1,
                        velocity: 100,
                        recordingPassIndex: 0,
                    },
                    {
                        id: 'selected-row',
                        pitch: 67,
                        startBeat: 4.5,
                        duration: 1,
                        velocity: 100,
                        recordingPassIndex: 1,
                    },
                ],
            });

            expect(
                voiceEvents(events)
                    .filter((event) => event.type === 'on')
                    .map((event) => [event.pitch, event.time])
            ).toEqual(heard);
        }
    );

    it('renders selected frozen source instead of ordinary rows through direct and Yeast routes', async () => {
        mocks.takeLaneValue.value = {
            lanes: [
                {
                    id: 'lane-midi',
                    trackId: 'track-inst',
                    takes: [
                        {
                            id: 'selected',
                            clipId: 'clip-1',
                            name: 'Selected',
                            startBeat: 0,
                            endBeat: 4,
                            selected: true,
                            sourceOffsetBeats: 5,
                            recordingPassIndex: 1,
                            midiSource: {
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
                                                id: 'held-previous',
                                                pitch: 72,
                                                startBeat: 4.75,
                                                duration: 1,
                                                velocity: 100,
                                                recordingPassIndex: 0,
                                            },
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
                        },
                    ],
                    activeCompRegions: [{ startBeat: 0, endBeat: 4, takeId: 'selected' }],
                },
            ],
        };

        const direct = await runSchedule();
        const yeast = await runSchedule({ withYeast: true });

        expect(
            voiceEvents(direct)
                .filter((event) => event.type === 'on')
                .map((event) => [event.pitch, event.time])
        ).toEqual([[67, 0.25]]);
        expect(
            voiceEvents(yeast)
                .filter((event) => event.type === 'on')
                .map((event) => [event.pitch, event.time])
        ).toEqual([[67, 0.25]]);
        expect(mocks.shouldPlayMidiEvent).toHaveBeenCalledWith(
            expect.objectContaining({
                clipId: 'clip-1',
                eventId: 'selected-row',
                absoluteOccurrenceIndex: 0,
            })
        );
    });

    it('renders selected frozen pedal moves from their original source coordinates on two passes', async () => {
        mocks.takeLaneValue.value = {
            lanes: [
                {
                    id: 'lane-midi',
                    trackId: 'track-inst',
                    takes: [
                        {
                            id: 'selected',
                            clipId: 'clip-1',
                            name: 'Selected',
                            startBeat: 0,
                            endBeat: 8,
                            selected: true,
                            sourceOffsetBeats: 5,
                            midiSource: {
                                sourceClipId: 'clip-1',
                                sourceEntryBeat: 5,
                                sourceEndBeat: 9,
                                phaseHeadBeat: 0,
                                passLengthBeats: 4,
                                rows: {
                                    notes: { present: true, value: [] },
                                    controlChanges: {
                                        present: true,
                                        value: [
                                            { id: 'pedal', controller: 64, value: 127, beat: 5.25, channel: 0 },
                                            { id: 'pedal-lift', controller: 64, value: 0, beat: 9, channel: 0 },
                                        ],
                                    },
                                    pitchBends: { present: true, value: [] },
                                },
                            },
                        },
                    ],
                    activeCompRegions: [{ startBeat: 0, endBeat: 8, takeId: 'selected' }],
                },
            ],
        };

        // A looping comp restarts the take each loop length, as live does.
        const events = await runSchedule({ withStoredControl: true, clipEndBeat: 8, loopLengthBeats: 4 });

        expect(
            events.filter(isPendingControlWorkletEvent).map(({ time, controller, value }) => ({
                time,
                controller,
                value,
            }))
        ).toEqual([
            { time: 0.125, controller: 64, value: 127 },
            { time: 2.125, controller: 64, value: 127 },
            { time: 4, controller: 64, value: 0 },
        ]);
    });

    it('renders a frozen take in a looping comp that opens mid-pass as live comp playback does, over two repeats', async () => {
        // Pass 1 of a loop [0, 4) recording reads source 5 at its pass head 0. The comp opens a beat into
        // the pass, so live restarts every loop length from beat 1 reading source 6 there: 63, a beat past
        // the pass end, closes the first repeat and 64, before the read, folds into its tail.
        const rows = [
            { id: 'fold', pitch: 64, startBeat: 5.75, duration: 0.25, velocity: 100 },
            { id: 'early', pitch: 61, startBeat: 6.25, duration: 0.25, velocity: 100 },
            { id: 'tagged', pitch: 62, startBeat: 7.5, duration: 0.25, velocity: 100, recordingPassIndex: 1 },
            { id: 'past-pass', pitch: 63, startBeat: 9.5, duration: 0.25, velocity: 100 },
        ];
        const pass = {
            id: 'pass-1',
            clipId: 'clip-1',
            name: 'Pass 1',
            startBeat: 0,
            endBeat: 9,
            selected: true,
            sourceOffsetBeats: 5,
            recordingPassIndex: 1,
        };
        const midiSource = {
            sourceClipId: 'clip-1',
            sourceEntryBeat: 5,
            sourceEndBeat: 9,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
            rows: {
                notes: { present: true, value: rows },
                controlChanges: { present: true, value: [] },
                pitchBends: { present: true, value: [] },
            },
        };
        async function heard(frozen: boolean) {
            mocks.takeLaneValue.value = {
                lanes: [
                    {
                        id: 'lane-midi',
                        trackId: 'track-inst',
                        takes: [frozen ? { ...pass, midiSource } : pass],
                        activeCompRegions: [{ startBeat: 1, endBeat: 9, takeId: 'pass-1' }],
                    },
                ],
            };
            const events = await runSchedule({
                clipEndBeat: 9,
                loopLengthBeats: 4,
                notes: frozen ? [] : rows,
                productionProjection: true,
            });
            return voiceEvents(events)
                .filter((event) => event.type === 'on')
                .map((event) => [event.pitch, event.time])
                .sort((left, right) => Number(left[1]) - Number(right[1]));
        }

        const live = await heard(false);
        const frozen = await heard(true);

        expect(live.map(([pitch]) => pitch)).toEqual([61, 62, 63, 64, 61, 62, 63, 64]);
        expect(frozen).toEqual(live);
    });

    describe.each([
        { route: 'direct', withYeast: false },
        { route: 'Yeast', withYeast: true },
    ])('a frozen take against live comp playback, rendered through the $route route', ({ withYeast }) => {
        // Pass 1 of a loop [0, 4) recording reads source 4 at its pass head 0. The comp opens at 8, past
        // two passes of it, so the take's own grid counts its first repeat there as a later occurrence.
        // The live take renders the clip's rows through the direct route; the frozen one renders the
        // captured rows through the route under test.
        const row = (id: string, pitch: number, startBeat: number, duration = 0.25) => ({
            id,
            pitch,
            startBeat,
            duration,
            velocity: 100,
            probability: 50,
            recordingPassIndex: 1,
        });
        // `held` outlasts every loop length below, so the loop length bounds how long it sounds.
        const rows = [
            row('a', 60, 4.25),
            row('b', 61, 5.25),
            row('c', 62, 6.25),
            row('d', 63, 7.25),
            row('held', 64, 4.5, 3.25),
        ];
        const pass = {
            id: 'pass-1',
            clipId: 'clip-1',
            name: 'Pass 1',
            startBeat: 0,
            endBeat: 4,
            selected: true,
            sourceOffsetBeats: 4,
            recordingPassIndex: 1,
        };
        const midiSource = {
            sourceClipId: 'clip-1',
            sourceEntryBeat: 4,
            sourceEndBeat: 8,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
            rows: {
                notes: { present: true, value: rows },
                controlChanges: { present: true, value: [] },
                pitchBends: { present: true, value: [] },
            },
        };

        async function heard(frozen: boolean, loopLengthBeats: number) {
            mocks.takeLaneValue.value = {
                lanes: [
                    {
                        id: 'lane-midi',
                        trackId: 'track-inst',
                        takes: [frozen ? { ...pass, midiSource } : pass],
                        activeCompRegions: [{ startBeat: 8, endBeat: 20, takeId: 'pass-1' }],
                    },
                ],
            };
            mocks.shouldPlayMidiEvent.mockClear();
            const events = await runSchedule({
                clipEndBeat: 20,
                loopLengthBeats,
                notes: frozen ? [] : rows,
                productionProjection: true,
                withYeast: frozen && withYeast,
            });
            return {
                notes: voiceEvents(events)
                    .map((event) => [event.type, event.pitch, event.time])
                    .sort(
                        (left, right) =>
                            Number(left[2]) - Number(right[2]) ||
                            Number(left[1]) - Number(right[1]) ||
                            String(left[0]).localeCompare(String(right[0]))
                    ),
                rolls: mocks.shouldPlayMidiEvent.mock.calls
                    .map(([input]) => `${input.eventId}@${input.absoluteOccurrenceIndex}`)
                    .sort(),
            };
        }

        it.each([
            { loopLengthBeats: 4, firstOccurrence: 3 },
            { loopLengthBeats: 2, firstOccurrence: 6 },
            { loopLengthBeats: 3, firstOccurrence: 4 },
        ])(
            'renders a comp looping every $loopLengthBeats beats of the four-beat pass as live does',
            async ({ loopLengthBeats, firstOccurrence }) => {
                const live = await heard(false, loopLengthBeats);
                const frozen = await heard(true, loopLengthBeats);

                // The base clip under the gap before the comp rolls its own rows on its own occurrences, and
                // a held note a repeat wraps rolls once per piece; neither changes what sounds.
                const compRolls = (rolls: readonly string[]) => [
                    ...new Set(rolls.filter((roll) => Number(roll.split('@')[1]) >= firstOccurrence)),
                ];
                expect(compRolls(live.rolls)).toContain(`a@${firstOccurrence}`);
                expect(live.notes.filter(([type, pitch]) => type === 'on' && pitch === 60)).toHaveLength(
                    12 / loopLengthBeats
                );
                expect(frozen.notes).toEqual(live.notes);
                expect(compRolls(frozen.rolls)).toEqual(compRolls(live.rolls));
                expect(compRolls(frozen.rolls)).toHaveLength(new Set(frozen.rolls).size);
            }
        );
    });

    it('projects the same canonical Levain articulation into full-mix worklet events without changing note clocks', async () => {
        const offlineCtx = makeOfflineCtx();
        const track = makeMidiTrack();
        track.devices[0] = { id: 'inst-1', name: 'Levain', type: 'levain', bypassed: false, parameterValues: {} };
        const midi = makeMidi();
        midi.notesByClipId['clip-1']![0] = {
            id: 'note-1',
            pitch: 60,
            startBeat: 1,
            duration: 1,
            velocity: 100,
            articulation: 'staccato',
        };
        const entry = makeInstrumentEntry();
        entry.deviceType = 'levain';
        const pendingWorkletEvents: PendingWorkletEvent[] = [];

        await scheduleTrackClips({
            offlineCtx,
            track,
            midi,
            trackInputNode: {} as GainNode,
            trackGainNode: {} as GainNode,
            trackPanNode: {} as StereoPannerNode,
            destination: {} as AudioNode,
            durationSeconds: 60,
            defaultTempo: 120,
            changes: [],
            projections: {
                projectMidiEvents,
                projectPpqEndpoints,
                processYeastMidi,
                resolveTempoAtBeat: ({ defaultTempo: tempo }) => tempo,
                selectMidiEventProbability: mocks.shouldPlayMidiEvent,
                projectChordPitch: mocks.projectChordPitch,
                evaluateAutomationValue: mocks.evaluateAutomationValue,
                resolveArticulationId: mocks.resolveArticulationId,
            },
            pendingWorkletEvents,
            allTracks: [track],
            deviceEntriesByTrack: new Map([[track.id, [entry]]]),
        });

        expect(pendingWorkletEvents).toEqual([
            expect.objectContaining({ type: 'on', pitch: 60, velocity: 100, time: 0.5, articulationId: 8 }),
            expect.objectContaining({ type: 'off', pitch: 60, velocity: 0, time: 1 }),
        ]);
    });

    it('carries a recorded MPE member channel onto both the note-on and its release', async () => {
        // The release has to name the same member channel the attack did.
        // Without it the engine releases every voice at that pitch, so two
        // notes held at the same pitch on different channels — the thing MPE
        // exists to voice separately — collapse on the first note-off. Live
        // playback passes the channel, so only the bounce was wrong.
        const offlineCtx = makeOfflineCtx();
        const track = makeMidiTrack();
        track.devices[0] = { id: 'inst-1', name: 'Levain', type: 'levain', bypassed: false, parameterValues: {} };
        const midi = makeMidi();
        midi.notesByClipId['clip-1']![0] = {
            id: 'note-1',
            pitch: 60,
            startBeat: 1,
            duration: 1,
            velocity: 100,
            channel: 3,
        };
        const entry = makeInstrumentEntry();
        entry.deviceType = 'levain';
        const pendingWorkletEvents: PendingWorkletEvent[] = [];

        await scheduleTrackClips({
            offlineCtx,
            track,
            midi,
            trackInputNode: {} as GainNode,
            trackGainNode: {} as GainNode,
            trackPanNode: {} as StereoPannerNode,
            destination: {} as AudioNode,
            durationSeconds: 60,
            defaultTempo: 120,
            changes: [],
            projections: {
                projectMidiEvents,
                projectPpqEndpoints,
                processYeastMidi,
                resolveTempoAtBeat: ({ defaultTempo: tempo }) => tempo,
                selectMidiEventProbability: mocks.shouldPlayMidiEvent,
                projectChordPitch: mocks.projectChordPitch,
                evaluateAutomationValue: mocks.evaluateAutomationValue,
                resolveArticulationId: mocks.resolveArticulationId,
            },
            pendingWorkletEvents,
            allTracks: [track],
            deviceEntriesByTrack: new Map([[track.id, [entry]]]),
        });

        expect(voiceEvents(pendingWorkletEvents).map((event) => [event.type, event.channel])).toEqual([
            ['on', 3],
            ['off', 3],
        ]);
    });

    it('addresses a note that carries no channel to the base channel, as playback does', async () => {
        // `scheduleMidiNotes` resolves an absent channel to 0 on both halves.
        // Leaving it unset offline would release every voice at that pitch and
        // so disagree with the session on an overlapping unison.
        const offlineCtx = makeOfflineCtx();
        const track = makeMidiTrack();
        track.devices[0] = { id: 'inst-1', name: 'Levain', type: 'levain', bypassed: false, parameterValues: {} };
        const midi = makeMidi();
        const entry = makeInstrumentEntry();
        entry.deviceType = 'levain';
        const pendingWorkletEvents: PendingWorkletEvent[] = [];

        await scheduleTrackClips({
            offlineCtx,
            track,
            midi,
            trackInputNode: {} as GainNode,
            trackGainNode: {} as GainNode,
            trackPanNode: {} as StereoPannerNode,
            destination: {} as AudioNode,
            durationSeconds: 60,
            defaultTempo: 120,
            changes: [],
            projections: {
                projectMidiEvents,
                projectPpqEndpoints,
                processYeastMidi,
                resolveTempoAtBeat: ({ defaultTempo: tempo }) => tempo,
                selectMidiEventProbability: mocks.shouldPlayMidiEvent,
                projectChordPitch: mocks.projectChordPitch,
                evaluateAutomationValue: mocks.evaluateAutomationValue,
                resolveArticulationId: mocks.resolveArticulationId,
            },
            pendingWorkletEvents,
            allTracks: [track],
            deviceEntriesByTrack: new Map([[track.id, [entry]]]),
        });

        expect(voiceEvents(pendingWorkletEvents).map((event) => event.channel)).toEqual([0, 0]);
    });

    it('threads a nonzero render-region offset into automation scheduling', async () => {
        mocks.getCompensationDelay.mockReturnValue(0.05);

        await runSchedule({ regionStartBeat: 128 });

        const input = mocks.scheduleTrackAutomation.mock.calls.at(-1)?.[0] as
            | {
                  regionStartSeconds: number;
                  projectBeatToSeconds: (beat: number) => number;
                  sampleRate: number;
                  compensationDelaySec: number;
                  clipBoundsById: unknown;
              }
            | undefined;
        expect(input?.regionStartSeconds).toBe(64);
        expect(input?.projectBeatToSeconds(130)).toBe(65);
        expect(input?.sampleRate).toBe(48_000);
        // Automation gets the same latency compensation clip scheduling applies (M-038).
        expect(input?.compensationDelaySec).toBe(0.05);
        // AU-12: clip-scoped automation lanes are gated by clip bounds offline.
        expect(input?.clipBoundsById).toBeInstanceOf(Map);
    });

    it('drops a MIDI note that ends before the render-region start', async () => {
        // regionStartBeat 8 = 4s at 120bpm. The default note (startBeat 1,
        // duration 1) ends at beat 2 = 1s → endSamples (48000) is well below
        // regionStartSec*sampleRate (4*48000) → the note is clipped out and no
        // worklet note-on is scheduled.
        const events = await runSchedule({ regionStartBeat: 8 });
        expect(events.filter((e) => e.type === 'on')).toHaveLength(0);
    });

    it('drops a MIDI note whose start lands at or beyond the render duration', async () => {
        // Default clip 0..4. With a region start of 0 and the note at beat 1
        // (0.5s), it lands inside a normal 60s render. To exercise the
        // `startTime >= durationSeconds` clip, shrink the fixture note's clip
        // window so the note's projected start is huge is not possible here;
        // instead, the second-clip path: place a note that projects past the
        // end. Simpler: rely on a very large regionStartBeat so the projected
        // startTime exceeds durationSeconds (60s). regionStartBeat 256 = 128s.
        const events = await runSchedule({ regionStartBeat: 256 });
        expect(events.filter((e) => e.type === 'on')).toHaveLength(0);
    });

    it('maps direct Toaster-track GM notes to pads with neutral one-shot tuning', async () => {
        const track = makeMidiTrack();
        const midi = makeMidi();
        midi.notesByClipId['clip-1'] = [
            { id: 'low-kick', pitch: 36, startBeat: 1, duration: 0.25, velocity: 100 },
            { id: 'high-kick', pitch: 60, startBeat: 2, duration: 0.25, velocity: 90 },
        ];
        const entry = makeInstrumentEntry();
        entry.deviceType = 'toaster';
        const pendingWorkletEvents: PendingWorkletEvent[] = [];

        await scheduleTrackClips({
            offlineCtx: makeOfflineCtx(),
            track,
            midi,
            trackInputNode: {} as GainNode,
            trackGainNode: {} as GainNode,
            trackPanNode: {} as StereoPannerNode,
            destination: {} as AudioNode,
            durationSeconds: 60,
            defaultTempo: 120,
            changes: [],
            projections: {
                projectMidiEvents,
                projectPpqEndpoints,
                processYeastMidi,
                resolveTempoAtBeat: ({ defaultTempo: tempo }) => tempo,
                selectMidiEventProbability: mocks.shouldPlayMidiEvent,
                projectChordPitch: mocks.projectChordPitch,
                evaluateAutomationValue: mocks.evaluateAutomationValue,
            },
            pendingWorkletEvents,
            deviceEntriesByTrack: new Map([[track.id, [entry]]]),
        });

        expect(pendingWorkletEvents.filter(isPendingNoteWorkletEvent).map((event) => event.toasterPadIndex)).toEqual([
            0, 0,
        ]);
        expect(voiceEvents(pendingWorkletEvents).map((event) => event.pitch)).toEqual([60, 60]);
        expect(pendingWorkletEvents.map((event) => event.type)).toEqual(['on', 'on']);
    });

    it('keeps canonical Toaster pad indexes and neutral tuning while honoring the caller mute policy', async () => {
        const parent = TrackDummy.create({
            id: 'toaster-parent',
            kind: 'midi',
            devices: [{ id: 'toaster-1', name: 'Toaster', type: 'toaster', bypassed: false, parameterValues: {} }],
        });
        const children = ['muted-pad', 'disabled-pad', 'active-pad'].map((id, index) => {
            const child = makeMidiTrack();
            child.id = id;
            child.parentId = parent.id;
            child.muted = index === 0;
            child.disabled = index === 1;
            child.clips[0] = { ...child.clips[0]!, id: `${id}-clip`, trackId: id };
            return child;
        });
        const midi = makeMidi();
        midi.notesByClipId = Object.fromEntries(
            children.map((child, index) => [
                child.clips[0]!.id,
                [{ id: `${child.id}-note`, pitch: 36 + index, startBeat: 1, duration: 1, velocity: 100 }],
            ])
        );
        const entry = makeInstrumentEntry();
        entry.deviceId = 'toaster-1';
        entry.deviceType = 'toaster';
        const pendingWorkletEvents: PendingWorkletEvent[] = [];

        await scheduleTrackClips({
            offlineCtx: makeOfflineCtx(),
            track: parent,
            midi,
            trackInputNode: {} as GainNode,
            trackGainNode: {} as GainNode,
            trackPanNode: {} as StereoPannerNode,
            destination: {} as AudioNode,
            durationSeconds: 60,
            defaultTempo: 120,
            changes: [],
            projections: {
                projectMidiEvents,
                projectPpqEndpoints,
                processYeastMidi,
                resolveTempoAtBeat: ({ defaultTempo: tempo }) => tempo,
                selectMidiEventProbability: mocks.shouldPlayMidiEvent,
                projectChordPitch: mocks.projectChordPitch,
                evaluateAutomationValue: mocks.evaluateAutomationValue,
            },
            pendingWorkletEvents,
            allTracks: [parent, ...children],
            deviceEntriesByTrack: new Map([[parent.id, [entry]]]),
            honorMuted: false,
        });

        const noteOns = pendingWorkletEvents.filter(isPendingNoteWorkletEvent).filter((event) => event.type === 'on');
        expect(noteOns.map((event) => event.toasterPadIndex)).toEqual([0, 2]);
        expect(noteOns.map((event) => event.pitch)).toEqual([60, 60]);
        expect(pendingWorkletEvents.filter((event) => event.type === 'off')).toHaveLength(0);

        const mixdownEvents: PendingWorkletEvent[] = [];
        await scheduleTrackClips({
            offlineCtx: makeOfflineCtx(),
            track: parent,
            midi,
            trackInputNode: {} as GainNode,
            trackGainNode: {} as GainNode,
            trackPanNode: {} as StereoPannerNode,
            destination: {} as AudioNode,
            durationSeconds: 60,
            defaultTempo: 120,
            changes: [],
            projections: {
                projectMidiEvents,
                projectPpqEndpoints,
                processYeastMidi,
                resolveTempoAtBeat: ({ defaultTempo: tempo }) => tempo,
                selectMidiEventProbability: mocks.shouldPlayMidiEvent,
                projectChordPitch: mocks.projectChordPitch,
                evaluateAutomationValue: mocks.evaluateAutomationValue,
            },
            pendingWorkletEvents: mixdownEvents,
            allTracks: [parent, ...children],
            deviceEntriesByTrack: new Map([[parent.id, [entry]]]),
        });

        expect(
            mixdownEvents
                .filter(isPendingNoteWorkletEvent)
                .filter((event) => event.type === 'on')
                .map((event) => event.toasterPadIndex)
        ).toEqual([2]);
    });

    it('applies the parent Toaster swing lane to the offline one-shot onset without adding a gate release', async () => {
        const parent = TrackDummy.create({
            id: 'toaster-parent',
            kind: 'midi',
            devices: [
                {
                    id: 'toaster-1',
                    name: 'Toaster',
                    type: 'toaster',
                    bypassed: false,
                    parameterValues: {},
                },
                {
                    id: 'toaster-2',
                    name: 'Other Toaster',
                    type: 'toaster',
                    bypassed: false,
                    parameterValues: {},
                },
            ],
        });
        const child = makeMidiTrack();
        child.id = 'active-pad';
        child.parentId = parent.id;
        child.devices.push({ id: 'yeast', name: 'Yeast', type: 'yeast', bypassed: false, parameterValues: {} });
        child.clips[0] = { ...child.clips[0]!, id: 'pad-clip', trackId: child.id };
        const midi = makeMidi();
        midi.notesByClipId = {
            'pad-clip': [{ id: 'pad-note', pitch: 36, startBeat: 1.25, duration: 0.25, velocity: 100 }],
        };
        mocks.automationValue.value = {
            lanes: [
                {
                    id: 'other-swing-lane',
                    trackId: parent.id,
                    parameterId: 'toaster-2:swing',
                    enabled: true,
                },
                {
                    id: 'swing-lane',
                    trackId: parent.id,
                    parameterId: 'toaster-1:swing',
                    enabled: true,
                },
            ],
        };
        mocks.evaluateAutomationValue.mockImplementation((laneId) => (laneId === 'swing-lane' ? 0.4 : 1));
        const entry = makeInstrumentEntry();
        entry.deviceId = 'toaster-1';
        entry.deviceType = 'toaster';
        const pendingWorkletEvents: PendingWorkletEvent[] = [];

        await scheduleTrackClips({
            offlineCtx: makeOfflineCtx(),
            track: parent,
            midi,
            trackInputNode: {} as GainNode,
            trackGainNode: {} as GainNode,
            trackPanNode: {} as StereoPannerNode,
            destination: {} as AudioNode,
            durationSeconds: 60,
            defaultTempo: 120,
            changes: [],
            projections: {
                projectMidiEvents,
                projectPpqEndpoints,
                processYeastMidi,
                resolveTempoAtBeat: ({ defaultTempo: tempo }) => tempo,
                selectMidiEventProbability: mocks.shouldPlayMidiEvent,
                projectChordPitch: mocks.projectChordPitch,
                evaluateAutomationValue: mocks.evaluateAutomationValue,
            },
            pendingWorkletEvents,
            allTracks: [parent, child],
            deviceEntriesByTrack: new Map([[parent.id, [entry]]]),
        });

        expect(mocks.processYeastMidi).toHaveBeenCalled();
        expect(pendingWorkletEvents.find((event) => event.type === 'on')?.time).toBeCloseTo(0.65, 6);
        expect(pendingWorkletEvents.filter((event) => event.type === 'off')).toHaveLength(0);
    });

    it('shifts instrument note on/off times by the track compensation delay', async () => {
        // Track latency requires +0.05s of compensation delay (e.g. a downstream
        // device adds latency; this track is earlier in the graph).
        mocks.getCompensationDelay.mockReturnValue(0.05);

        const events = await runSchedule();

        // note startBeat 1 at 120bpm = 0.5s; duration 1 beat = 0.5s → end at 1.0s.
        // With +0.05s compensation the on/off must land at 0.55s / 1.05s.
        const onEvt = events.find((evt) => evt.type === 'on');
        const offEvt = events.find((evt) => evt.type === 'off');

        expect(onEvt).toBeDefined();
        expect(offEvt).toBeDefined();
        expect(onEvt!.time).toBeCloseTo(0.55, 6);
        expect(offEvt!.time).toBeCloseTo(1.05, 6);
    });

    it('leaves instrument note times unshifted when there is no compensation delay', async () => {
        mocks.getCompensationDelay.mockReturnValue(0);

        const events = await runSchedule();

        const onEvt = events.find((evt) => evt.type === 'on');
        const offEvt = events.find((evt) => evt.type === 'off');

        expect(onEvt!.time).toBeCloseTo(0.5, 6);
        expect(offEvt!.time).toBeCloseTo(1.0, 6);
    });

    it('omits a zero-probability MIDI event from offline scheduling', async () => {
        const events = await runSchedule({ probability: 0 });

        expect(events).toEqual([]);
    });

    it('routes the fixed probability tuple corpus through offline scheduling', async () => {
        mocks.shouldPlayMidiEvent.mockImplementation(({ eventId }) => eventId === 'event-alpha');

        const events = await runSchedule({ probabilityCorpus: true });

        expect(
            voiceEvents(events)
                .filter((event) => event.type === 'on')
                .map((event) => event.pitch)
        ).toEqual([60]);
        expect(mocks.shouldPlayMidiEvent).toHaveBeenCalledWith({
            projectProbabilitySeed: 0xdecafbad,
            clipId: 'clip-1',
            eventId: 'event-alpha',
            absoluteOccurrenceIndex: 0,
            probabilityPercent: 50,
        });
        expect(mocks.shouldPlayMidiEvent).toHaveBeenCalledWith({
            projectProbabilitySeed: 0xdecafbad,
            clipId: 'clip-1',
            eventId: 'event-beta',
            absoluteOccurrenceIndex: 0,
            probabilityPercent: 50,
        });
    });

    it('keeps probability occurrence anchored to the source loop through comp segments', async () => {
        const track = makeMidiTrack();
        track.clips[0]!.endBeat = 8;
        track.clips[0]!.loopEnabled = true;
        track.clips[0]!.loopLength = 2;
        mocks.takeLaneValue.value = {
            lanes: [
                {
                    id: 'lane-1',
                    trackId: track.id,
                    takes: [
                        {
                            id: 'take-1',
                            clipId: 'clip-1',
                            name: 'Take 1',
                            startBeat: 0,
                            endBeat: 8,
                            selected: true,
                        },
                    ],
                    activeCompRegions: [{ startBeat: 4, endBeat: 6, takeId: 'take-1' }],
                },
            ],
        };
        const midi = makeMidi();
        const entry = makeInstrumentEntry();

        await scheduleTrackClips({
            offlineCtx: makeOfflineCtx(),
            track,
            midi,
            trackInputNode: {} as GainNode,
            trackGainNode: {} as GainNode,
            trackPanNode: {} as StereoPannerNode,
            destination: {} as AudioNode,
            durationSeconds: 60,
            defaultTempo: 120,
            changes: [],
            projections: {
                projectMidiEvents,
                projectPpqEndpoints,
                processYeastMidi,
                resolveTempoAtBeat: ({ defaultTempo: tempo }) => tempo,
                selectMidiEventProbability: mocks.shouldPlayMidiEvent,
                projectChordPitch: mocks.projectChordPitch,
                evaluateAutomationValue: mocks.evaluateAutomationValue,
            },
            pendingWorkletEvents: [],
            allTracks: [track],
            deviceEntriesByTrack: new Map([[track.id, [entry]]]),
            regionStartBeat: 0,
        });

        expect(mocks.shouldPlayMidiEvent.mock.calls.map(([input]) => input.absoluteOccurrenceIndex)).toEqual([
            0, 1, 2, 3,
        ]);
    });

    it('should project committed groove timing and dynamics before offline scheduling', async () => {
        mocks.projection.startOffset = 0.5;
        mocks.projection.velocity = 40;

        const events = await runSchedule();

        expect(mocks.projectMidiEvents).toHaveBeenCalledWith({
            events: makeMidi().notesByClipId['clip-1'],
            clipId: 'clip-1',
            clipStartBeat: 0,
            clipEndBeat: 4,
            iterationStartBeat: 0,
            loopLengthBeats: 4,
            midiOffsetBeats: 0,
            loopEnabled: false,
            phase: 'complete',
        });
        expect(events.find((event) => event.type === 'on')).toMatchObject({ time: 0.75, velocity: 40 });
        expect(events.find((event) => event.type === 'off')).toMatchObject({ time: 1.25 });
    });

    it('should run the snapshotted Yeast projection before offline instrument scheduling', async () => {
        mocks.projection.yeastTranspose = 12;

        const events = await runSchedule({ withYeast: true });

        expect(mocks.processYeastMidi).toHaveBeenCalledTimes(1);
        expect(events.find((event) => event.type === 'on')).toMatchObject({ pitch: 72 });
        expect(events.find((event) => event.type === 'off')).toMatchObject({ pitch: 72 });
        expect(mocks.projectMidiEvents).toHaveBeenNthCalledWith(1, expect.objectContaining({ phase: 'clip-groove' }));
        expect(mocks.projectMidiEvents).toHaveBeenNthCalledWith(2, expect.objectContaining({ phase: 'complete' }));
    });

    it('applies chord-follow projection to direct and Yeast offline notes', async () => {
        const direct = await runSchedule({ followChordTrack: true });
        const yeast = await runSchedule({ followChordTrack: true, withYeast: true });

        expect(voiceEvents(direct).find((event) => event.type === 'on')?.pitch).toBe(61);
        expect(voiceEvents(yeast).find((event) => event.type === 'on')?.pitch).toBe(61);
        expect(mocks.projectChordPitch).toHaveBeenCalledWith({ pitch: 60, referenceBeat: 0, targetBeat: 1 });
    });

    it('does not chord-project Toaster percussion notes', async () => {
        await runSchedule({ followChordTrack: true, withToaster: true });

        expect(mocks.projectChordPitch).not.toHaveBeenCalled();
    });

    it('processes all loop iterations and clips through Yeast in one chronological track pass', async () => {
        const events = await runSchedule({ withYeast: true, loopLengthBeats: 2, includeSecondClip: true });

        expect(mocks.processYeastMidi).toHaveBeenCalledTimes(1);
        const processInput = mocks.processYeastMidi.mock.calls[0]?.[0];
        expect(processInput).toMatchObject({
            events: [
                expect.objectContaining({ timePpq: 1 }),
                expect.objectContaining({ timePpq: 2 }),
                expect.objectContaining({ timePpq: 3 }),
                expect.objectContaining({ timePpq: 4 }),
                expect.objectContaining({ timePpq: 5 }),
                expect.objectContaining({ timePpq: 6 }),
            ],
        });
        expect(events.filter((event) => event.type === 'on')).toHaveLength(3);
    });

    it('drives source-free generators for an empty clip but not when no clip is eligible', async () => {
        await runSchedule({ withYeast: true, removeClips: true });
        expect(mocks.processYeastMidi).not.toHaveBeenCalled();

        await runSchedule({ withYeast: true, emptyNotes: true });
        expect(mocks.processYeastMidi).toHaveBeenCalledTimes(1);
    });

    it('drives source-free generators for a clip that has no note list, as for one with an empty list', async () => {
        await runSchedule({ withYeast: true, noNoteList: true });
        expect(mocks.processYeastMidi).toHaveBeenCalledTimes(1);
    });
});

describe('scheduleTrackClips — offline slew grain follows live transport state', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.takeLaneValue.value = null;
        mocks.automationValue.value = null;
        mocks.transportValue.value = null;
        mocks.getCompensationDelay.mockReturnValue(0);
    });

    async function slewTickSecondsFor(scheduleGrainMs: number | null): Promise<number> {
        mocks.transportValue.value = scheduleGrainMs === null ? null : { scheduleGrainMs };
        await runSchedule();
        const input = mocks.scheduleTrackAutomation.mock.calls.at(-1)?.[0] as { slewTickSeconds: number } | undefined;
        expect(input, 'scheduleTrackAutomation was never called').toBeDefined();
        return input!.slewTickSeconds;
    }

    // The live slew runs one step per scheduler tick and the scheduler ticks
    // every `scheduleGrainMs`, so the bounce has to read that state — not the
    // shipping default, which is the single grain where a constant agrees.
    it.each([
        [2.5, 0.0025],
        [10, 0.01],
        [25, 0.025],
        [50, 0.05],
    ])('passes the %sms scheduler grain through as %ss of slew tick', async (scheduleGrainMs, expected) => {
        expect(await slewTickSecondsFor(scheduleGrainMs)).toBeCloseTo(expected, 12);
    });

    it('falls back to the default transport grain when no transport state exists yet', async () => {
        expect(await slewTickSecondsFor(null)).toBeCloseTo(0.01, 12);
    });
});

describe('scheduleTrackClips — offline automation reads the same laws live does', () => {
    /** Stands in for the composition root's wiring of Arrangement's real law. */
    const injectedLaw = {
        isAutomatable: ({ paramId }: { deviceType: string; paramId: string }) => paramId === 'filterCutoff',
        clampValue: ({ value }: { deviceType: string; paramId: string; value: number }) =>
            Math.min(20_000, Math.max(20, value)),
        quantiseValue: ({ value }: { deviceType: string; paramId: string; value: number }) => Math.round(value),
        // The hosted-plugin half of the same seam (#3568). No device in these
        // cases is a plugin instance, so the render never asks it anything.
        acceptsExternalPluginParameter: () => false,
        clampExternalPluginValue: ({ value }: { externalInstanceId: string; parameterId: string; value: number }) =>
            value,
    };

    beforeEach(() => {
        vi.clearAllMocks();
        mocks.takeLaneValue.value = null;
        mocks.automationValue.value = null;
        mocks.transportValue.value = null;
        mocks.getCompensationDelay.mockReturnValue(0);
        offlineDeviceParameterLawState.isAutomatable = null;
        offlineDeviceParameterLawState.clampValue = null;
        offlineDeviceParameterLawState.quantiseValue = null;
        offlineDeviceParameterLawState.acceptsExternalPluginParameter = null;
        offlineDeviceParameterLawState.clampExternalPluginValue = null;
    });

    it('binds the Transport inverse to the nonzero region and emits the ramp-aligned modulated value', async () => {
        const tickSeconds = 4.8 * Math.log(175 / 150);
        const changes = [
            { id: 'ramp', beat: 0, tempo: 100, curve: 'linear' as const },
            { id: 'end', beat: 8, tempo: 200, curve: 'instant' as const },
        ];
        const track = makeMidiTrack();
        track.clips = [];
        track.devices[0]!.parameterValues = { filterCutoff: 0 };
        const param = { setValueAtTime: vi.fn() } as unknown as AudioParam;
        const entry = makeInstrumentEntry();
        entry.strategy = {
            ...entry.strategy,
            resolveOfflineAutomation: () => ({
                kind: 'audioParam',
                targets: [{ audioParam: param, scale: 1, offset: 0 }],
            }),
        };
        configureOfflineDeviceParameterLaw({ ...injectedLaw, clampValue: ({ value }) => value });
        modulatedParamRange = { min: 0, max: 100, defaultValue: 0, automatable: true };
        setModulationDependencies({
            updateDeviceParam: modulationWriter,
            quantiseValue: quantiseIdentity,
            getPluginParamRange: getModulatedParamRange,
        });
        modulationStore.set({
            modulators: [
                {
                    id: 'lfo',
                    name: 'Saw',
                    trackId: track.id,
                    kind: 'lfo',
                    enabled: true,
                    config: { kind: 'lfo', waveform: 'saw', rate: 8, sync: true, phase: 0, depth: 1 },
                    mappings: [
                        { targetTrackId: track.id, targetDeviceId: 'inst-1', targetParamId: 'filterCutoff', amount: 1 },
                    ],
                },
            ],
        });
        mocks.transportValue.value = { scheduleGrainMs: tickSeconds * 1000 };
        mocks.getCompensationDelay.mockReturnValue(0.125);
        mocks.runProductionScheduler = true;
        try {
            await scheduleTrackClips({
                offlineCtx: makeOfflineCtx(),
                track,
                midi: makeMidi(),
                trackInputNode: {} as GainNode,
                trackGainNode: { gain: param } as GainNode,
                trackPanNode: { pan: param } as StereoPannerNode,
                destination: {} as AudioNode,
                durationSeconds: tickSeconds * 1.5,
                defaultTempo: 120,
                changes,
                regionStartBeat: 4,
                projections: {
                    projectMidiEvents,
                    projectPpqEndpoints: projectTransportEndpoints,
                    beatAtSecondsFromAnchor,
                    resolveTempoAtBeat,
                    processYeastMidi,
                    selectMidiEventProbability: mocks.shouldPlayMidiEvent,
                    projectChordPitch: mocks.projectChordPitch,
                    evaluateAutomationValue: mocks.evaluateAutomationValue,
                },
                allTracks: [track],
                deviceEntriesByTrack: new Map([[track.id, [entry]]]),
                pendingWorkletEvents: [],
            });
            const writes = vi.mocked(param.setValueAtTime).mock.calls;
            expect(writes[0]).toEqual([50, 0]);
            expect(writes[1]).toEqual([50, 0.125]);
            // Saw phase 4/8 -> 6/8; one alpha0.4 step delivers 50 + 0.4*(75-50).
            expect(writes.at(-1)?.[0]).toBeCloseTo(60, 10);
            expect(writes.at(-1)?.[1]).toBeCloseTo(tickSeconds + 0.125, 10);
        } finally {
            mocks.runProductionScheduler = false;
            modulationStore.set({ modulators: [] });
        }
    });

    /**
     * The instrument carries both parameters in `parameterValues`, so the
     * presence half of the live gate passes for each and whatever the law
     * refuses is refused by the predicate alone.
     */
    async function lastAutomationLaw() {
        await runSchedule({ instrumentParameterValues: { filterCutoff: 0.5, oscShape: 0.2 } });
        const input = mocks.scheduleTrackAutomation.mock.calls.at(-1)?.[0] as
            | {
                  deviceParameterLaw: {
                      acceptsAutomation: (input: {
                          deviceId: string;
                          deviceType: string;
                          parameterId: string;
                      }) => boolean;
                      clampValue: (input: { deviceType: string; paramId: string; value: number }) => number;
                      quantiseValue: (input: { deviceType: string; paramId: string; value: number }) => number;
                  };
              }
            | undefined;
        expect(input, 'scheduleTrackAutomation was never called').toBeDefined();
        return input!.deviceParameterLaw;
    }

    it("schedules no lane automation for a track whose automationMode is 'off', but the pass still runs", async () => {
        // Live `applyAutomation` drops every lane on the track before gain, pan
        // or device params when the mode is 'off'. Offline read no mode at all,
        // so a track the monitor plays flat bounced fully automated. The mode
        // stops the track's lanes — not the pass itself, which must still
        // carry the modulator rack (the case below).
        await runSchedule({ automationMode: 'off' });
        expect(mocks.scheduleTrackAutomation).toHaveBeenCalledTimes(1);
        const offInput = mocks.scheduleTrackAutomation.mock.calls[0]?.[0] as { lanes: unknown[] } | undefined;
        expect(offInput?.lanes).toEqual([]);

        await runSchedule({ automationMode: 'read' });
        expect(mocks.scheduleTrackAutomation).toHaveBeenCalledTimes(2);
    });

    it('builds modulator plans for a track automated off, so the export evaluates them', async () => {
        // Live's `applyModulationToEngine` has no automationMode gate: `off`
        // stops the track's lanes, never the mappings aimed at it. The plans
        // used to be built only when the track read automation, so an
        // automated-out track's enabled LFO mapping went silent in the export
        // while the monitor modulated.
        modulatedParamRange = { min: 20, max: 20_000, defaultValue: 1000, automatable: true };
        setModulationDependencies({
            updateDeviceParam: modulationWriter,
            getPluginParamRange: getModulatedParamRange,
            quantiseValue: quantiseIdentity,
        });
        modulationStore.set({
            modulators: [
                {
                    id: 'lfo-1',
                    name: 'LFO 1',
                    trackId: 'track-inst',
                    kind: 'lfo',
                    config: { kind: 'lfo', waveform: 'sine', rate: 4, sync: true, phase: 0, depth: 1 },
                    enabled: true,
                    mappings: [
                        {
                            targetTrackId: 'track-inst',
                            targetDeviceId: 'inst-1',
                            targetParamId: 'filterCutoff',
                            amount: 0.5,
                        },
                    ],
                },
            ],
        });
        try {
            await runSchedule({ automationMode: 'off' });

            const input = mocks.scheduleTrackAutomation.mock.calls[0]?.[0] as
                { lanes: unknown[]; modulatorPlans: Array<Record<string, unknown>> } | undefined;
            expect(input, 'scheduleTrackAutomation was never called').toBeDefined();
            expect(input!.lanes).toEqual([]);
            expect(input!.modulatorPlans).toHaveLength(1);
            expect(input!.modulatorPlans[0]).toMatchObject({
                targetTrackId: 'track-inst',
                deviceId: 'inst-1',
                parameterId: 'filterCutoff',
                paramMin: 20,
                paramMax: 20_000,
            });
        } finally {
            modulationStore.set({ modulators: [] });
        }
    });

    it('applies the injected automatable predicate on top of the live parameterValues gate', async () => {
        configureOfflineDeviceParameterLaw(injectedLaw);
        const law = await lastAutomationLaw();

        // Both halves of the live gate have to hold: the device carries the key
        // AND the law declares it automatable. `oscShape` is present but not
        // declared automatable, so only the predicate can refuse it — offline
        // used to accept anything present, which is how a lane the monitor
        // refuses to run still drove the bounce.
        expect(
            law.acceptsAutomation({ deviceId: 'inst-1', deviceType: 'fermenter', parameterId: 'filterCutoff' })
        ).toBe(true);
        expect(law.acceptsAutomation({ deviceId: 'inst-1', deviceType: 'fermenter', parameterId: 'oscShape' })).toBe(
            false
        );
        // Present in the law but absent from the device: the presence half fails.
        expect(
            law.acceptsAutomation({
                deviceId: 'not-on-this-track',
                deviceType: 'fermenter',
                parameterId: 'filterCutoff',
            })
        ).toBe(false);
        expect(law.acceptsAutomation({ deviceId: 'inst-1', deviceType: 'fermenter', parameterId: 'unwritten' })).toBe(
            false
        );
    });

    it('routes device writes through the injected declared-range clamp', async () => {
        configureOfflineDeviceParameterLaw(injectedLaw);
        const law = await lastAutomationLaw();

        expect(law.clampValue({ deviceType: 'fermenter', paramId: 'filterCutoff', value: 1e9 })).toBe(20_000);
        expect(law.clampValue({ deviceType: 'fermenter', paramId: 'filterCutoff', value: -1e9 })).toBe(20);
    });

    it('routes device writes through the injected declared-type quantiser', async () => {
        // The clamp alone let the bounce render the slew's continuous filter
        // state for a parameter the monitor delivers as an integer. The composition
        // root has to hand the render both halves of the law, not one — and the
        // quantiser has to arrive as its own member, because it is applied at a
        // different point in the recurrence than the clamp (emitted value only,
        // never fed back), which a single composed function could not express.
        configureOfflineDeviceParameterLaw(injectedLaw);
        const law = await lastAutomationLaw();

        expect(law.quantiseValue({ deviceType: 'fermenter', paramId: 'filterCutoff', value: 12.59 })).toBe(13);
        expect(law.quantiseValue({ deviceType: 'fermenter', paramId: 'filterCutoff', value: 14.4 })).toBe(14);
    });

    it('refuses device automation outright when no law has been injected', async () => {
        // Unset is not "anything goes": with no law the render cannot tell an
        // automatable parameter from one live would refuse, and substituting a
        // looser rule is how the bounce diverged from the monitor in the first
        // place. With nothing resolving, the clamp has nothing to narrow.
        const law = await lastAutomationLaw();

        // Same parameter the injected law accepts above — with nothing injected
        // it is refused rather than waved through.
        expect(
            law.acceptsAutomation({ deviceId: 'inst-1', deviceType: 'fermenter', parameterId: 'filterCutoff' })
        ).toBe(false);
        expect(law.clampValue({ deviceType: 'fermenter', paramId: 'filterCutoff', value: 1e9 })).toBe(1e9);
        // And nothing is rounded either: with no law the render has no basis to
        // call a parameter stepped, and inventing one is the same substitution
        // the clamp fallback refuses.
        expect(law.quantiseValue({ deviceType: 'fermenter', paramId: 'filterCutoff', value: 12.59 })).toBe(12.59);
    });
});

describe('scheduleTrackClips — a frame-addressed ceiling lane (#4437)', () => {
    /** The descriptor facts live admits the limiter ceiling on, restated locally. */
    const limiterCeilingLaw = {
        isAutomatable: ({ paramId }: { deviceType: string; paramId: string }) => paramId === 'lim-ceiling',
        clampValue: ({ value }: { deviceType: string; paramId: string; value: number }) => value,
        quantiseValue: ({ value }: { deviceType: string; paramId: string; value: number }) => value,
        acceptsExternalPluginParameter: () => false,
        clampExternalPluginValue: ({ value }: { externalInstanceId: string; parameterId: string; value: number }) =>
            value,
    };

    beforeEach(() => {
        vi.clearAllMocks();
        mocks.takeLaneValue.value = null;
        mocks.automationValue.value = null;
        mocks.transportValue.value = null;
        mocks.getCompensationDelay.mockReturnValue(0);
        mocks.getSynthParamsFromDevices.mockReturnValue(null);
        mocks.resolveDrumKit.mockReturnValue(null);
        mocks.getDrumKitDefByIndex.mockReturnValue(null);
        offlineDeviceParameterLawState.isAutomatable = null;
        offlineDeviceParameterLawState.clampValue = null;
        offlineDeviceParameterLawState.quantiseValue = null;
        offlineDeviceParameterLawState.acceptsExternalPluginParameter = null;
        offlineDeviceParameterLawState.clampExternalPluginValue = null;
    });

    afterEach(() => {
        mocks.runProductionScheduler = false;
    });

    /**
     * The limiter ceiling as the strategy answers it: the ceiling gain and the
     * clipper whose rebuilt curve is the cap, with no AudioParam between them.
     */
    function makeLimiterEntry() {
        const ceiling = { gain: { value: 1 } } as unknown as GainNode;
        const clipper = { curve: null } as unknown as { curve: Float32Array | null };
        const entry: DeviceNodeEntry = {
            deviceId: 'limiter-1',
            deviceType: 'builtin-limiter',
            contributesAudio: true,
            node: {} as DeviceNodeEntry['node'],
            strategy: {
                resolveOfflineAutomation: (parameterId: string) => {
                    if (parameterId !== 'lim-ceiling') {
                        return null;
                    }
                    return { kind: 'curveWrite' as const, targets: { ceiling, clipper } };
                },
            } as unknown as DeviceNodeEntry['strategy'],
        };
        return { entry, ceiling, clipper };
    }

    function makeCeilingLane() {
        return {
            id: 'lane-ceiling',
            trackId: 'track-inst',
            parameterId: 'limiter-1:lim-ceiling',
            parameterName: 'Ceiling',
            enabled: true,
            minValue: -3,
            maxValue: 0,
            points: [{ beat: 0, value: -1, curve: 'linear' as const, tension: 0 }],
        };
    }

    async function scheduleCeilingLane(
        pendingWorkletEvents: PendingWorkletEvent[],
        entry: DeviceNodeEntry,
        scheduleFrame?: (time: number | undefined, call: () => void) => void
    ): Promise<void> {
        const track = makeMidiTrack();
        track.devices = [
            {
                id: 'limiter-1',
                name: 'Limiter',
                type: 'builtin-limiter',
                bypassed: false,
                parameterValues: { 'lim-ceiling': -1 },
            },
        ];

        await scheduleTrackClips({
            offlineCtx: makeOfflineCtx(),
            track,
            midi: makeMidi(),
            trackInputNode: {} as GainNode,
            trackGainNode: {} as GainNode,
            trackPanNode: {} as StereoPannerNode,
            destination: {} as AudioNode,
            durationSeconds: 60,
            defaultTempo: 120,
            changes: [],
            projections: {
                projectMidiEvents,
                projectPpqEndpoints,
                processYeastMidi,
                resolveTempoAtBeat: ({ defaultTempo: tempo }) => tempo,
                selectMidiEventProbability: mocks.shouldPlayMidiEvent,
                projectChordPitch: mocks.projectChordPitch,
                evaluateAutomationValue: mocks.evaluateAutomationValue,
                resolveArticulationId: mocks.resolveArticulationId,
            },
            pendingWorkletEvents,
            allTracks: [track],
            deviceEntriesByTrack: new Map([[track.id, [entry]]]),
            scheduleFrame,
        });
    }

    it('runs the production scheduler through the frame scheduler it was handed', async () => {
        // The strip is admitted on the descriptor law — the device carries
        // `lim-ceiling` and the law declares it automatable — and the strategy
        // answers the frame-addressed binding. Running the real
        // `scheduleTrackAutomation` here is the point: this observes the whole
        // `scheduleTrackClips` → `scheduleTrackAutomation` → frame-scheduler
        // chain, not a double of it.
        const { entry, ceiling, clipper } = makeLimiterEntry();
        mocks.automationValue.value = { lanes: [makeCeilingLane()] };
        configureOfflineDeviceParameterLaw(limiterCeilingLaw);
        mocks.runProductionScheduler = true;
        const pendingWorkletEvents: PendingWorkletEvent[] = [];
        const scheduled: (number | undefined)[] = [];

        await scheduleCeilingLane(pendingWorkletEvents, entry, (time, call) => {
            scheduled.push(time);
            call();
        });

        expect(mocks.scheduleTrackAutomation).toHaveBeenCalledTimes(1);
        // The lane's single point sits at the region start, so one write.
        expect(scheduled).toEqual([0]);
        expect(ceiling.gain.value).toBeCloseTo(dbToGain(-1), 12);
        expect(clipper.curve).toEqual(makeCeilingClipCurve(dbToGain(-1)));
    });

    it('fails closed when the caller threaded no frame scheduler instead of dropping the lane', async () => {
        const { entry, ceiling, clipper } = makeLimiterEntry();
        mocks.automationValue.value = { lanes: [makeCeilingLane()] };
        configureOfflineDeviceParameterLaw(limiterCeilingLaw);
        mocks.runProductionScheduler = true;
        const pendingWorkletEvents: PendingWorkletEvent[] = [];

        await expect(scheduleCeilingLane(pendingWorkletEvents, entry)).rejects.toThrow(/lim-ceiling/);
        // Nothing half-applied, and the lane was not silently skipped.
        expect(ceiling.gain.value).toBe(1);
        expect(clipper.curve).toBeNull();
    });
});

describe('scheduleTrackClips — per-note MPE for offline worklet instruments', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.takeLaneValue.value = null;
        mocks.getCompensationDelay.mockReturnValue(0);
        mocks.getDrumKitDefByIndex.mockReturnValue(null);
        mocks.getSynthParamsFromDevices.mockReturnValue(null);
        mocks.resolveDrumKit.mockReturnValue(null);
    });

    type Arrivals = {
        /** Every call the instrument received, in arrival order. */
        order: string[];
        noteOn: DeviceNoteOnRequest[];
        expression: DeviceNoteExpressionRequest[];
    };

    /**
     * Schedules one Levain note and then runs the real dispatcher over the
     * scheduler's output, so what is asserted is the request the instrument's
     * own surfaces received and the order they arrived in — not that a
     * collaborator of the scheduler was called.
     */
    async function dispatchOneNote(
        note: Partial<{
            pressure: number;
            slide: number;
            pitchBend: number;
            pitchBendRangeSemitones: number;
            startBeat: number;
            duration: number;
            /** The channel the note sounds on (3 unless given; `undefined` stores none). */
            channel: number | undefined;
            expression: NonNullable<MidiStoreState>['notesByClipId'][string][number]['expression'];
        }>,
        options: {
            deviceType?: string;
            withExpressionSurface?: boolean;
            /** A tempo map; the render then places beats through the production projection. */
            changes?: Parameters<typeof scheduleTrackClips>[0]['changes'];
            /** Overrides of the clip the note sits in. */
            clip?: Partial<Track['clips'][number]> & {
                midiTakeSource?: import('#/modules/MIDI/events').MidiTakeSourceSnapshot;
                midiTakeRecordingPassIndex?: number;
            };
            /** Cuts the clip's passes with the production groove projection, as the composition root injects it. */
            productionProjection?: boolean;
            /** Puts a Yeast device (which processes the notes unchanged here) on the track. */
            withYeast?: boolean;
            regionStartBeat?: number;
            /** The stored channel pitch bend and controllers of the note's clip. */
            lanes?: { bends?: MidiPitchBendRow[]; controllers?: MidiControllerRow[] };
            /** Other clips of the track, with the lanes they store and, when they have one, a note list. */
            otherClips?: {
                clip: Partial<Track['clips'][number]> & { id: string };
                bends?: MidiPitchBendRow[];
                notes?: NonNullable<MidiStoreState>['notesByClipId'][string];
            }[];
        } = {}
    ): Promise<Arrivals> {
        const {
            deviceType = 'levain',
            withExpressionSurface = true,
            changes,
            clip,
            productionProjection = false,
            withYeast = false,
            regionStartBeat = 0,
            lanes,
            otherClips = [],
        } = options;
        const arrivals: Arrivals = { order: [], noteOn: [], expression: [] };

        const strategy: DeviceNodeEntry['strategy'] = {
            node: { inputNode: {} as AudioNode, outputNode: {} as AudioNode, nodes: [] },
            acceptsNotes: true,
            setParam: () => {},
            resolveOfflineAutomation: () => null,
        };
        if (withExpressionSurface) {
            strategy.noteExpression = (request) => {
                arrivals.order.push('expression');
                arrivals.expression.push(request);
            };
        }

        const entry: DeviceNodeEntry = {
            deviceId: 'inst-1',
            deviceType,
            contributesAudio: true,
            node: strategy.node,
            strategy,
            instrumentControls: {
                noteOn: (request) => {
                    arrivals.order.push('noteOn');
                    arrivals.noteOn.push(request);
                },
                noteOff: () => arrivals.order.push('noteOff'),
            },
        };

        const track = makeMidiTrack();
        track.devices[0] = { id: 'inst-1', name: 'Instrument', type: deviceType, bypassed: false, parameterValues: {} };
        if (withYeast) {
            track.devices.push({ id: 'yeast-1', name: 'Yeast', type: 'yeast', bypassed: false, parameterValues: {} });
        }
        Object.assign(track.clips[0]!, clip);
        const midi = makeMidi();
        Object.assign(midi.notesByClipId['clip-1']![0]!, { channel: 3 }, note);
        if (lanes?.bends) {
            midi.pitchBendByClipId['clip-1'] = lanes.bends;
        }
        if (lanes?.controllers) {
            midi.ccByClipId['clip-1'] = lanes.controllers;
        }
        for (const other of otherClips) {
            track.clips.push({ ...structuredClone(track.clips[0]!), ...other.clip });
            if (other.bends) {
                midi.pitchBendByClipId[other.clip.id] = other.bends;
            }
            if (other.notes) {
                midi.notesByClipId[other.clip.id] = other.notes;
            }
        }
        const pendingWorkletEvents: PendingWorkletEvent[] = [];
        const offlineCtx = makeOfflineCtx();

        await scheduleTrackClips({
            offlineCtx,
            track,
            midi,
            trackInputNode: {} as GainNode,
            trackGainNode: {} as GainNode,
            trackPanNode: {} as StereoPannerNode,
            destination: {} as AudioNode,
            durationSeconds: 60,
            defaultTempo: 120,
            changes: changes ?? [],
            projections: {
                projectMidiEvents: productionProjection ? createGrooveMidiEventProjector() : projectMidiEvents,
                projectPpqEndpoints: changes ? projectTransportEndpoints : projectPpqEndpoints,
                processYeastMidi,
                resolveTempoAtBeat: ({ defaultTempo: tempo }) => tempo,
                selectMidiEventProbability: mocks.shouldPlayMidiEvent,
                projectChordPitch: mocks.projectChordPitch,
                evaluateAutomationValue: mocks.evaluateAutomationValue,
                resolveArticulationId: mocks.resolveArticulationId,
                projectChannelBend,
            },
            pendingWorkletEvents,
            allTracks: [track],
            deviceEntriesByTrack: new Map([[track.id, [entry]]]),
            regionStartBeat,
        });

        schedulePendingSuspends(offlineCtx, pendingWorkletEvents, 60);
        return arrivals;
    }

    /** The updates the instrument received, as the frame they applied at and the wire values they carry. */
    function appliedExpression(arrivals: Arrivals) {
        return arrivals.expression.map((request) => ({
            sampleFrame: request.sampleFrame,
            pressure: Math.round(request.pressure * 127),
            slide: Math.round(request.slide * 63 + 64),
            bendSemitones: request.bendSemitones,
        }));
    }

    it('hands the instrument the note expression at the note-on frame, after the note-on', async () => {
        // Live playback posts `noteOn` and then `applyNoteExpression` at one
        // sample frame. The offline path used to build the same MPE values and
        // then hand them only to the built-in synth, so a bounce of Levain,
        // Fermenter or Grand Boule played every note flat.
        //
        // The wire values are chosen so the engine units are exact: bend
        // 4096 of 8192 over a 12-semitone range is 6 semitones, pressure 127
        // is full, and CC74 at 1 is the bottom of the timbre axis.
        const arrivals = await dispatchOneNote({
            pressure: 127,
            slide: 1,
            pitchBend: 4_096,
            pitchBendRangeSemitones: 12,
        });

        // Beat 1 at 120bpm is 0.5s, which is frame 24000 at this context's rate.
        expect(arrivals.expression).toEqual([
            {
                noteOrPad: 60,
                channel: 3,
                bendSemitones: 6,
                pressure: 1,
                slide: -1,
                sampleFrame: 24_000,
            },
        ]);
        expect(arrivals.noteOn[0]?.sampleFrame).toBe(24_000);
        expect(arrivals.order).toEqual(['noteOn', 'expression', 'noteOff']);
    });

    it('renders a frozen first pass’s run-up under a comp that ends at the take start', async () => {
        // Recorded from 6 in loop [8, 12): the first pass's take opens on the loop, its run-up before it.
        const arrivals = await dispatchOneNote(
            {},
            {
                clip: {
                    startBeat: 6,
                    endBeat: 8,
                    midiTakeRecordingPassIndex: 0,
                    midiTakeSource: {
                        sourceClipId: 'clip-1',
                        sourceEntryBeat: 2,
                        sourceEndBeat: 6,
                        phaseHeadBeat: 8,
                        passLengthBeats: 4,
                        rows: {
                            notes: {
                                present: true,
                                value: [
                                    {
                                        id: 'run-up',
                                        pitch: 61,
                                        startBeat: 0.5,
                                        duration: 0.25,
                                        velocity: 100,
                                        recordingPassIndex: 0,
                                    },
                                ],
                            },
                            controlChanges: { present: true, value: [] },
                            pitchBends: { present: true, value: [] },
                        },
                    },
                },
                regionStartBeat: 6,
                productionProjection: true,
            }
        );

        // Beat 6.5 is half a beat past the region start: 0.25s, frame 12000 at this context's rate.
        expect(arrivals.noteOn.map((request) => [request.noteOrPad, request.sampleFrame])).toEqual([[61, 12_000]]);
    });

    it('falls back to the MPE member bend range when the note never recorded one', async () => {
        // Notes captured before RPN 0 was decoded carry no range. Live resolves
        // them to the MPE member default, which is the range they were actually
        // performed under; a bounce that assumed a narrower one bends less than
        // the monitor. 4096 of 8192 over 48 semitones is 24.
        const arrivals = await dispatchOneNote({ pitchBend: 4_096 });

        expect(arrivals.expression.map(({ bendSemitones }) => bendSemitones)).toEqual([24]);
    });

    it('sends nothing to the expression surface for a note that carries no expression', async () => {
        const arrivals = await dispatchOneNote({});

        expect({ order: arrivals.order, expression: arrivals.expression }).toEqual({
            order: ['noteOn', 'noteOff'],
            expression: [],
        });
    });

    it('leaves an instrument with no expression surface receiving only notes', async () => {
        // Crumbs voices notes and has no `noteExpression` at all. The scheduler
        // must not manufacture one for it.
        const arrivals = await dispatchOneNote(
            { pressure: 127, slide: 1, pitchBend: 4_096 },
            { deviceType: 'builtin-crumbs', withExpressionSurface: false }
        );

        expect({ order: arrivals.order, expression: arrivals.expression }).toEqual({
            order: ['noteOn', 'noteOff'],
            expression: [],
        });
    });

    it('sends no expression to Toaster, which addresses pads rather than note instances', async () => {
        const arrivals = await dispatchOneNote(
            { pressure: 127, slide: 1, pitchBend: 4_096 },
            { deviceType: 'toaster' }
        );

        expect(arrivals.expression).toEqual([]);
    });

    describe('stored channel pitch bend', () => {
        const bendRow = (id: string, beat: number, value: number, channel = 0): MidiPitchBendRow => ({
            id,
            beat,
            value,
            channel,
        });
        const controllerRow = (id: string, beat: number, controller: number, value: number): MidiControllerRow => ({
            id,
            beat,
            controller,
            value,
            channel: 0,
        });
        const fullBend = (8_191 / 8_192) * 2;

        /** The updates the instrument received, as the frame they applied at and the bend they carry. */
        const bends = (arrivals: Arrivals) =>
            arrivals.expression.map(({ sampleFrame, bendSemitones }) => ({ sampleFrame, bendSemitones }));

        // The live scheduler's case: scheduleMidiNotesChannelBend.spec.ts, "per MIDI channel, as the live input plays
        // it". The note sounds on channel 3.
        describe('per MIDI channel', () => {
            /** A bend the recorder captured from a channel's wheel with MPE off. */
            const recordedRow = (id: string, beat: number, value: number, channel: number): MidiPitchBendRow => ({
                ...bendRow(id, beat, value, channel),
                channelScoped: true,
            });

            it('starts and moves a note only by the recorded bends of its own channel', async () => {
                const arrivals = await dispatchOneNote(
                    { startBeat: 2, duration: 3 },
                    {
                        productionProjection: true,
                        clip: { startBeat: 0, endBeat: 8 },
                        lanes: {
                            bends: [
                                recordedRow('before-start-other', 1, -8_192, 1),
                                recordedRow('before-start-own', 1.5, 4_096, 3),
                                recordedRow('while-sounding-other', 3, 8_191, 1),
                                recordedRow('while-sounding-own', 4, 0, 3),
                            ],
                        },
                    }
                );

                expect(arrivals.noteOn[0]?.sampleFrame).toBe(48_000);
                expect(bends(arrivals)).toEqual([
                    { sampleFrame: 48_000, bendSemitones: 1 },
                    { sampleFrame: 96_000, bendSemitones: 0 },
                ]);
            });

            it('keeps a recorded channel-2 wheel off a channel-3 note', async () => {
                const arrivals = await dispatchOneNote(
                    { startBeat: 1, duration: 2 },
                    { productionProjection: true, lanes: { bends: [recordedRow('wheel', 2, 8_191, 2)] } }
                );

                expect(arrivals.expression).toEqual([]);
            });

            it('bends a channel-3 note by a drawn channel-0 row, as a project saved before rows were scoped plays it', async () => {
                const arrivals = await dispatchOneNote(
                    { startBeat: 1, duration: 2 },
                    { productionProjection: true, lanes: { bends: [bendRow('drawn', 2, 8_191, 0)] } }
                );

                expect(bends(arrivals)).toEqual([{ sampleFrame: 48_000, bendSemitones: fullBend }]);
            });

            it('lets a note with no stored channel hear a recorded move on any channel', async () => {
                const arrivals = await dispatchOneNote(
                    { startBeat: 1, duration: 2, channel: undefined },
                    { productionProjection: true, lanes: { bends: [recordedRow('wheel', 2, 8_191, 5)] } }
                );

                expect(bends(arrivals)).toEqual([{ sampleFrame: 48_000, bendSemitones: fullBend }]);
            });
        });

        it('renders a selected take bend at the RPN depth declared before its window instead of the ordinary bend lane', async () => {
            mocks.takeLaneValue.value = {
                lanes: [
                    {
                        id: 'lane-midi',
                        trackId: 'track-inst',
                        takes: [
                            {
                                id: 'selected',
                                clipId: 'clip-1',
                                name: 'Selected',
                                startBeat: 0,
                                endBeat: 4,
                                selected: true,
                                sourceOffsetBeats: 5,
                                midiSource: {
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
                                                    id: 'selected-note',
                                                    pitch: 60,
                                                    startBeat: 5.5,
                                                    duration: 1,
                                                    velocity: 100,
                                                    channel: 3,
                                                },
                                            ],
                                        },
                                        controlChanges: {
                                            present: true,
                                            value: [
                                                { id: 'rpn-msb', controller: 101, value: 0, beat: 4, channel: 3 },
                                                { id: 'rpn-lsb', controller: 100, value: 0, beat: 4, channel: 3 },
                                                { id: 'range', controller: 6, value: 12, beat: 4, channel: 3 },
                                                { id: 'cents', controller: 38, value: 0, beat: 4, channel: 3 },
                                                { id: 'null-msb', controller: 101, value: 127, beat: 4, channel: 3 },
                                                { id: 'null-lsb', controller: 100, value: 127, beat: 4, channel: 3 },
                                            ],
                                        },
                                        pitchBends: {
                                            present: true,
                                            value: [{ id: 'selected-bend', value: 4096, beat: 5.75, channel: 3 }],
                                        },
                                    },
                                },
                            },
                        ],
                        activeCompRegions: [{ startBeat: 0, endBeat: 4, takeId: 'selected' }],
                    },
                ],
            };

            const arrivals = await dispatchOneNote(
                {},
                {
                    lanes: { bends: [bendRow('ordinary', 0.75, -8192, 3)] },
                }
            );

            expect(arrivals.noteOn[0]?.sampleFrame).toBe(12_000);
            expect(bends(arrivals)).toEqual([{ sampleFrame: 18_000, bendSemitones: 6 }]);
        });

        it('keeps the original range of a carried bend in ordinary and frozen selected windows', async () => {
            const controls = [
                { ...controllerRow('rpn-msb', 0, 101, 0), channel: 3 },
                { ...controllerRow('rpn-lsb', 0, 100, 0), channel: 3 },
                { ...controllerRow('range-12', 0, 6, 12), channel: 3 },
                { ...controllerRow('range-24', 3, 6, 24), channel: 3 },
            ];
            const bendRows = [bendRow('carried', 2, 8191, 3), bendRow('later', 5, 4096, 3)];
            const ordinary = await dispatchOneNote(
                { startBeat: 4, duration: 3 },
                { clip: { midiOffsetBeats: 4 }, lanes: { controllers: controls, bends: bendRows } }
            );
            const expected = [
                { sampleFrame: 0, bendSemitones: (8191 / 8192) * 12 },
                { sampleFrame: 24_000, bendSemitones: 12 },
            ];
            expect(ordinary.noteOn[0]?.sampleFrame).toBe(0);
            expect(bends(ordinary)).toEqual(expected);

            mocks.takeLaneValue.value = {
                lanes: [
                    {
                        id: 'lane-midi',
                        trackId: 'track-inst',
                        takes: [
                            {
                                id: 'selected',
                                clipId: 'clip-1',
                                name: 'Selected',
                                startBeat: 0,
                                endBeat: 4,
                                selected: true,
                                sourceOffsetBeats: 4,
                                recordingPassIndex: 1,
                                midiSource: {
                                    sourceClipId: 'clip-1',
                                    sourceEntryBeat: 4,
                                    sourceEndBeat: 8,
                                    phaseHeadBeat: 0,
                                    passLengthBeats: 4,
                                    rows: {
                                        notes: {
                                            present: true,
                                            value: [
                                                {
                                                    id: 'selected-note',
                                                    pitch: 60,
                                                    startBeat: 4,
                                                    duration: 3,
                                                    velocity: 100,
                                                    channel: 3,
                                                    recordingPassIndex: 1,
                                                },
                                            ],
                                        },
                                        controlChanges: { present: true, value: controls },
                                        pitchBends: { present: true, value: bendRows },
                                    },
                                },
                            },
                        ],
                        activeCompRegions: [{ startBeat: 0, endBeat: 4, takeId: 'selected' }],
                    },
                ],
            };
            const frozen = await dispatchOneNote({}, { lanes: { bends: [bendRow('ordinary', 0.75, -8192, 3)] } });

            expect(frozen.noteOn[0]?.sampleFrame).toBe(0);
            expect(bends(frozen)).toEqual(expected);
        });

        it('renders a later channel bend over a cropped frozen note’s scalar', async () => {
            const source = {
                sourceClipId: 'clip-1',
                sourceEntryBeat: 4,
                sourceEndBeat: 8,
                phaseHeadBeat: 0,
                passLengthBeats: 4,
                rows: {
                    notes: {
                        present: true as const,
                        value: [
                            {
                                id: 'selected-note',
                                pitch: 60,
                                startBeat: 5,
                                duration: 3,
                                velocity: 100,
                                channel: 3,
                                pitchBend: 1000,
                                pitchBendRangeSemitones: 48,
                                recordingPassIndex: 1,
                            },
                        ],
                    },
                    controlChanges: { present: true as const, value: [] },
                    pitchBends: { present: true as const, value: [bendRow('later', 5.5, 8191, 3)] },
                },
            };
            const arrivals = await dispatchOneNote(
                {},
                {
                    clip: { startBeat: 2, endBeat: 4, midiTakeSource: source, midiTakeRecordingPassIndex: 1 },
                    regionStartBeat: 2,
                    productionProjection: true,
                }
            );

            expect(arrivals.noteOn[0]?.sampleFrame).toBe(0);
            expect(bends(arrivals)).toEqual([{ sampleFrame: 0, bendSemitones: (8191 / 8192) * 2 }]);
        });

        // The live scheduler's case: scheduleMidiNotesChannelBend.spec.ts, "bends a sounding fermenter note at the
        // frames a note at the bend beats gets": the same clip offset, the same tempo change, the same frames.
        it('hands a sounding note each move at the frame a note at that beat gets, across a clip offset and a tempo change', async () => {
            const arrivals = await dispatchOneNote(
                { startBeat: 1, duration: 4 },
                {
                    productionProjection: true,
                    clip: { startBeat: 2, endBeat: 10, midiOffsetBeats: 1 },
                    changes: [
                        { id: 'tempo-0', beat: 0, tempo: 120, curve: 'instant' },
                        { id: 'tempo-1', beat: 3.5, tempo: 60, curve: 'instant' },
                    ],
                    lanes: { bends: [bendRow('out', 2, 8_191), bendRow('return', 3, 0)] },
                }
            );

            const { bendSemitones: out } = arrivals.expression[0]!;
            expect(bends(arrivals)).toEqual([
                { sampleFrame: 72_000, bendSemitones: out },
                { sampleFrame: 108_000, bendSemitones: 0 },
            ]);
            expect(out).toBeCloseTo(fullBend, 6);
            expect(arrivals.expression.map(({ noteOrPad, channel }) => [noteOrPad, channel])).toEqual([
                [60, 3],
                [60, 3],
            ]);
            expect(arrivals.order).toEqual(['noteOn', 'expression', 'expression', 'noteOff']);
        });

        it('reads the depth from the RPN 0 the clip stored, as the live scheduler does', async () => {
            const arrivals = await dispatchOneNote(
                { startBeat: 1, duration: 3 },
                {
                    lanes: {
                        bends: [bendRow('out', 2, 4_096)],
                        controllers: [
                            controllerRow('rpn-msb', 0, 101, 0),
                            controllerRow('rpn-lsb', 0, 100, 0),
                            controllerRow('data', 0, 6, 12),
                            controllerRow('null-msb', 0, 101, 127),
                            controllerRow('null-lsb', 0, 100, 127),
                        ],
                    },
                }
            );

            expect(bends(arrivals)).toEqual([{ sampleFrame: 48_000, bendSemitones: 6 }]);
        });

        it('applies a bend on the note-on frame after the note-on, so the note sounds bent from its first sample', async () => {
            const arrivals = await dispatchOneNote(
                { startBeat: 1, duration: 2 },
                { lanes: { bends: [bendRow('out', 1, -8_192)] } }
            );

            expect(bends(arrivals)).toEqual([{ sampleFrame: 24_000, bendSemitones: -2 }]);
            expect(arrivals.noteOn[0]?.sampleFrame).toBe(24_000);
            expect(arrivals.order).toEqual(['noteOn', 'expression', 'noteOff']);
        });

        it('starts a note after a bend that began before the region bent, and one the clip with no note list left out', async () => {
            const arrivals = await dispatchOneNote(
                { startBeat: 1, duration: 1 },
                {
                    productionProjection: true,
                    regionStartBeat: 2.5,
                    clip: { startBeat: 2, endBeat: 6 },
                    // The first clip stores a bend and no note list; it ends before the region.
                    otherClips: [
                        { clip: { id: 'clip-2', startBeat: 0, endBeat: 2 }, bends: [bendRow('out', 1, 8_191)] },
                    ],
                }
            );

            // The note sits half a beat (a quarter second) into the region.
            expect(arrivals.noteOn[0]?.sampleFrame).toBe(12_000);
            expect(arrivals.expression).toHaveLength(1);
            expect(arrivals.expression[0]!.sampleFrame).toBe(12_000);
            expect(arrivals.expression[0]!.bendSemitones).toBeCloseTo(fullBend, 6);
        });

        it('starts a note on the last bend of the timeline before the region, whatever order the track lists its clips in', async () => {
            const arrivals = await dispatchOneNote(
                { startBeat: 1, duration: 1 },
                {
                    productionProjection: true,
                    regionStartBeat: 5,
                    clip: { startBeat: 6, endBeat: 10 },
                    // Both bend-only clips end before the region, so the region start clamps both moves to its
                    // first frame. The clip list puts the later clip (bend out) ahead of the earlier one
                    // (bend down): the bend in force is the later clip's, though it comes first in the list.
                    otherClips: [
                        { clip: { id: 'clip-later', startBeat: 2, endBeat: 4 }, bends: [bendRow('out', 1, 8_191)] },
                        { clip: { id: 'clip-earlier', startBeat: 0, endBeat: 2 }, bends: [bendRow('down', 1, -8_192)] },
                    ],
                }
            );

            // The note sits two beats (one second) into the region.
            expect(arrivals.noteOn[0]?.sampleFrame).toBe(48_000);
            expect(arrivals.expression).toHaveLength(1);
            expect(arrivals.expression[0]!.bendSemitones).toBeCloseTo(fullBend, 6);
        });

        // The live scheduler's case: projectNoteExpressionCurves.spec.ts, "starts a cut note on a channel move recorded
        // after its scalar bend, before the cut": both routes share startNoteExpression.
        it('starts a note a trimmed clip head cut on a move recorded after its own bend and before the cut', async () => {
            // The note began two beats before the clip's head with a centred bend of its own; the move at content
            // beat 1 came after it and is in force at the head.
            const arrivals = await dispatchOneNote(
                { startBeat: 0, duration: 4, pitchBend: 0, pitchBendRangeSemitones: 48 },
                {
                    productionProjection: true,
                    clip: { startBeat: 0, endBeat: 8, midiOffsetBeats: 2 },
                    lanes: { bends: [bendRow('out', 1, 4_096)] },
                }
            );

            expect(arrivals.noteOn[0]?.sampleFrame).toBe(0);
            expect(bends(arrivals)).toEqual([{ sampleFrame: 0, bendSemitones: 1 }]);
        });

        it('keeps a note a trimmed clip head cut on its own bend when the move carried onto the head was recorded before it', async () => {
            // The note began one beat before the clip's head with a centred bend of its own; the move at content
            // beat 0.5 came before it, though the trim carries it onto the head the cut note starts on.
            const arrivals = await dispatchOneNote(
                { startBeat: 1, duration: 4, pitchBend: 0, pitchBendRangeSemitones: 48 },
                {
                    productionProjection: true,
                    clip: { startBeat: 0, endBeat: 8, midiOffsetBeats: 2 },
                    lanes: { bends: [bendRow('stale', 0.5, 4_096)] },
                }
            );

            expect(arrivals.noteOn[0]?.sampleFrame).toBe(0);
            expect(bends(arrivals)).toEqual([{ sampleFrame: 0, bendSemitones: 0 }]);
        });

        it('lets a clip that is not a MIDI clip bend nothing', async () => {
            const arrivals = await dispatchOneNote(
                { startBeat: 1, duration: 1 },
                {
                    productionProjection: true,
                    clip: { startBeat: 2, endBeat: 6 },
                    otherClips: [
                        {
                            clip: { id: 'clip-2', type: 'audio', startBeat: 0, endBeat: 2 },
                            bends: [bendRow('out', 1, 8_191)],
                        },
                    ],
                }
            );

            expect(arrivals.order).toEqual(['noteOn', 'noteOff']);
        });

        it('lets a muted clip bend nothing', async () => {
            const arrivals = await dispatchOneNote(
                { startBeat: 1, duration: 1 },
                {
                    productionProjection: true,
                    clip: { startBeat: 2, endBeat: 6 },
                    otherClips: [
                        {
                            clip: { id: 'clip-2', startBeat: 0, endBeat: 2, muted: true },
                            bends: [bendRow('out', 1, 8_191)],
                        },
                    ],
                }
            );

            expect(arrivals.order).toEqual(['noteOn', 'noteOff']);
        });

        it('lets the part of a clip a comp region replaces bend nothing', async () => {
            // The comp region takes beats 4 to 8 from the take clip, which holds the note struck at 5.5. The bend
            // lane belongs to clip-1, whose move at 5 lies in the part the region replaces: the note starts on
            // the move at 2 that clip-1 still plays, never on the replaced one.
            mocks.takeLaneValue.value = {
                lanes: [
                    {
                        id: 'lane-1',
                        trackId: 'track-inst',
                        takes: [
                            {
                                id: 'take-1',
                                clipId: 'take-clip',
                                name: 'Take 1',
                                startBeat: 4,
                                endBeat: 8,
                                selected: true,
                            },
                        ],
                        activeCompRegions: [{ startBeat: 4, endBeat: 8, takeId: 'take-1' }],
                    },
                ],
            };

            const arrivals = await dispatchOneNote(
                { startBeat: 0.5, duration: 0.25 },
                {
                    productionProjection: true,
                    clip: { startBeat: 0, endBeat: 8 },
                    lanes: { bends: [bendRow('kept', 2, 4_096), bendRow('replaced', 5, 8_191)] },
                    otherClips: [
                        {
                            clip: { id: 'take-clip', startBeat: 4, endBeat: 8 },
                            notes: [{ id: 'note-2', pitch: 62, startBeat: 1.5, duration: 1, velocity: 100 }],
                        },
                    ],
                }
            );

            expect(bends(arrivals)).toEqual([{ sampleFrame: 132_000, bendSemitones: 1 }]);
        });

        it('sends no bend for a Yeast track, whose notes are the rack', async () => {
            const arrivals = await dispatchOneNote(
                { startBeat: 1, duration: 3 },
                { withYeast: true, lanes: { bends: [bendRow('out', 2, 8_191)] } }
            );

            expect(arrivals.expression).toEqual([]);
        });

        it('sends no bend to an instrument with no expression surface, or to Toaster', async () => {
            const lanes = { bends: [bendRow('out', 2, 8_191)] };

            const noSurface = await dispatchOneNote(
                { startBeat: 1, duration: 3 },
                { deviceType: 'builtin-crumbs', withExpressionSurface: false, lanes }
            );
            const toaster = await dispatchOneNote({ startBeat: 1, duration: 3 }, { deviceType: 'toaster', lanes });

            expect(noSurface.order).toEqual(['noteOn', 'noteOff']);
            expect(toaster.expression).toEqual([]);
        });
    });

    describe('recorded expression curves', () => {
        const curvedNote = {
            startBeat: 1,
            duration: 3,
            pressure: 10,
            slide: 64,
            pitchBend: 1_000,
            pitchBendRangeSemitones: 12,
            expression: {
                pressure: [
                    { offsetBeats: 0.5, value: 40 },
                    { offsetBeats: 1.5, value: 90 },
                    { offsetBeats: 2.5, value: 20 },
                ],
            },
        };
        const bend = (1_000 / 8_192) * 12;

        // The live scheduler's case: scheduleMidiNotes.spec.ts, "addresses every in-window update to the note pitch
        // and channel".
        it('addresses every curve update to the note pitch and channel, not only the note-on’s', async () => {
            const arrivals = await dispatchOneNote(curvedNote);

            // The note-on's own update and the three curve changes, all for pitch 60 on channel 3.
            expect(arrivals.expression.map(({ noteOrPad, channel }) => [noteOrPad, channel])).toEqual([
                [60, 3],
                [60, 3],
                [60, 3],
                [60, 3],
            ]);
        });

        it('hands the instrument each curve point at its own frame, across a tempo change inside the note', async () => {
            // The live scheduler's case for the same note: 120 BPM to beat 2, 60
            // BPM after it, so the points at beats 1.5, 2.5 and 3.5 sit at 0.75 s,
            // 1.5 s and 2.5 s, and each carries the dimensions that did not move.
            const arrivals = await dispatchOneNote(curvedNote, {
                changes: [
                    { id: 'tempo-0', beat: 0, tempo: 120, curve: 'instant' },
                    { id: 'tempo-1', beat: 2, tempo: 60, curve: 'instant' },
                ],
            });

            expect(appliedExpression(arrivals)).toEqual([
                { sampleFrame: 24_000, pressure: 10, slide: 64, bendSemitones: bend },
                { sampleFrame: 36_000, pressure: 40, slide: 64, bendSemitones: bend },
                { sampleFrame: 72_000, pressure: 90, slide: 64, bendSemitones: bend },
                { sampleFrame: 120_000, pressure: 20, slide: 64, bendSemitones: bend },
            ]);
            expect(arrivals.order).toEqual([
                'noteOn',
                'expression',
                'expression',
                'expression',
                'expression',
                'noteOff',
            ]);
        });

        // The live scheduler's case: scheduleMidiNotes.spec.ts, "places each point at the compensated note-on
        // frame plus its own offset".
        it('places each point at the compensated note-on frame plus its own offset', async () => {
            // The track's plugin delay moves the whole note, so a point keeps its offset from the note-on.
            mocks.getCompensationDelay.mockReturnValue(0.05);

            const arrivals = await dispatchOneNote({
                startBeat: 1,
                duration: 2,
                pressure: 10,
                expression: {
                    // Closer to the note-on than the compensation is, so a point that missed the delay would
                    // land before the note it belongs to.
                    pressure: [
                        { offsetBeats: 0.05, value: 40 },
                        { offsetBeats: 0.5, value: 90 },
                    ],
                },
            });

            // Beat 1 is 0.5 s, and the delay adds 0.05 s: frame 26 400. A beat is 24 000 frames at 120 BPM, so the
            // offsets are 1 200 and 12 000 frames.
            const noteOnFrame = 26_400;
            expect(arrivals.noteOn[0]?.sampleFrame).toBe(noteOnFrame);
            expect(appliedExpression(arrivals).map(({ sampleFrame, pressure }) => [sampleFrame, pressure])).toEqual([
                [noteOnFrame, 10],
                [noteOnFrame + 1_200, 40],
                [noteOnFrame + 12_000, 90],
            ]);
            expect(arrivals.order).toEqual(['noteOn', 'expression', 'expression', 'expression', 'noteOff']);
        });

        it('moves the points with the note when the projection moves its start', async () => {
            mocks.projection.startOffset = 0.25;
            try {
                const arrivals = await dispatchOneNote(curvedNote);

                // The note sounds at beat 1.25, so its points sit half a beat,
                // one and a half and two and a half beats after that.
                expect(appliedExpression(arrivals).map(({ sampleFrame }) => sampleFrame)).toEqual([
                    30_000, 42_000, 66_000, 90_000,
                ]);
            } finally {
                mocks.projection.startOffset = 0;
            }
        });

        it('posts no point at or after the frame the release is posted on', async () => {
            // The release of this one-beat note is at frame 48000, the second point's.
            const arrivals = await dispatchOneNote({
                startBeat: 1,
                duration: 1,
                pressure: 10,
                expression: {
                    pressure: [
                        { offsetBeats: 0.5, value: 40 },
                        { offsetBeats: 1, value: 90 },
                        { offsetBeats: 1.5, value: 20 },
                    ],
                },
            });

            expect(appliedExpression(arrivals).map(({ sampleFrame, pressure }) => [sampleFrame, pressure])).toEqual([
                [24_000, 10],
                [36_000, 40],
            ]);
            expect(arrivals.order).toEqual(['noteOn', 'expression', 'expression', 'noteOff']);
        });

        it('collapses points the dispatch lands on one frame, which truncates samples 26 and 27 to the same one', async () => {
            // Sample 27 over 48 kHz and back is 26.999..., and the dispatch (`schedulePendingSuspends`) floors it, so
            // two points a sample apart arrive on one frame and the later has the last word. Rounding would keep both.
            const arrivals = await dispatchOneNote({
                startBeat: 0,
                duration: 1,
                pressure: 10,
                expression: {
                    pressure: [
                        { offsetBeats: 26 / 24_000, value: 40 },
                        { offsetBeats: 27 / 24_000, value: 60 },
                    ],
                },
            });

            expect(pressures(arrivals)).toEqual([
                [0, 10],
                [26, 60],
            ]);
        });

        it('plays the curve of a note recorded without any note-on expression', async () => {
            // Aftertouch that arrives after key-down records a curve on a note whose key-down carried no pressure,
            // slide or bend, so the note has no MPE scalars to gate the curve on.
            const arrivals = await dispatchOneNote({
                startBeat: 1,
                duration: 3,
                expression: {
                    pressure: [
                        { offsetBeats: 0.5, value: 40 },
                        { offsetBeats: 1.5, value: 90 },
                    ],
                },
            });

            expect(
                arrivals.expression.map(({ sampleFrame, pressure }) => [sampleFrame, Math.round(pressure * 127)])
            ).toEqual([
                [36_000, 40],
                [60_000, 90],
            ]);
        });

        it('sends no curve to Toaster, which has no voice to bend', async () => {
            const arrivals = await dispatchOneNote(curvedNote, { deviceType: 'toaster' });

            expect(arrivals.expression).toEqual([]);
        });

        /** The updates as [frame, pressure]. */
        function pressures(arrivals: Awaited<ReturnType<typeof dispatchOneNote>>) {
            return appliedExpression(arrivals).map(({ sampleFrame, pressure }) => [sampleFrame, pressure]);
        }

        it('folds the points a region start passed into the start, and places the rest from the region', async () => {
            // The region opens at beat 2, inside the note (beats 1 to 4): the curve value in force there is the
            // point at offset 0.5 (40), and the points at beats 2.5 and 3.5 sit 0.25 s and 0.75 s into the region.
            const arrivals = await dispatchOneNote(curvedNote, { regionStartBeat: 2 });

            expect(pressures(arrivals)).toEqual([
                [0, 40],
                [12_000, 90],
                [36_000, 20],
            ]);
        });

        it('measures offsets from the uncut start of a note held past a trimmed clip head', async () => {
            // The clip's head is one beat into a note held for four, with pressure points at offsets 0.5 and 2.
            const arrivals = await dispatchOneNote(
                {
                    startBeat: 1,
                    duration: 4,
                    pressure: 10,
                    expression: {
                        pressure: [
                            { offsetBeats: 0.5, value: 40 },
                            { offsetBeats: 2, value: 90 },
                        ],
                    },
                },
                { clip: { startBeat: 0, endBeat: 8, midiOffsetBeats: 2 }, productionProjection: true }
            );

            // The note began at beat -1 of the clip: the point at 0.5 passed before the head and is the note-on's
            // own value, and the point at 2 sounds one beat in.
            expect(pressures(arrivals)).toEqual([
                [0, 40],
                [24_000, 90],
            ]);
        });

        it('measures the tail of a note that wraps a clip loop from the note’s own start', async () => {
            // A loop of 4 beats: the note starts at beat 3 and lasts 3, so it wraps one beat in.
            const arrivals = await dispatchOneNote(
                {
                    startBeat: 3,
                    duration: 3,
                    pressure: 10,
                    expression: {
                        pressure: [
                            { offsetBeats: 0.5, value: 40 },
                            { offsetBeats: 1.5, value: 90 },
                        ],
                    },
                },
                { clip: { startBeat: 0, endBeat: 4, loopEnabled: true, loopLength: 4 }, productionProjection: true }
            );

            // The tail opens the pass for two beats: the point at 0.5 passed, the one at 1.5 sounds half a beat
            // in. The head at beat 3 sounds its own point at 3.5.
            expect(pressures(arrivals)).toEqual([
                [0, 40],
                [12_000, 90],
                [72_000, 10],
                [84_000, 40],
            ]);
        });

        // The live scheduler's case for the same track (scheduleMidiNotes.spec.ts, "measures the tail of a Yeast note
        // that wraps a clip loop from the note's own start").
        it('measures the tail of a note a Yeast track plays across a clip loop from the note’s own start', async () => {
            const arrivals = await dispatchOneNote(
                {
                    startBeat: 3,
                    duration: 3,
                    pressure: 10,
                    expression: {
                        pressure: [
                            { offsetBeats: 0.5, value: 40 },
                            { offsetBeats: 1.5, value: 90 },
                        ],
                    },
                },
                {
                    clip: { startBeat: 0, endBeat: 4, loopEnabled: true, loopLength: 4 },
                    productionProjection: true,
                    withYeast: true,
                }
            );

            expect(pressures(arrivals)).toEqual([
                [0, 40],
                [12_000, 90],
                [72_000, 10],
                [84_000, 40],
            ]);
        });

        // The live scheduler's case for the same track (scheduleMidiNotes.spec.ts, "measures the curve of a Yeast note
        // held past a trimmed clip head from the uncut start"): both routes place the same updates.
        it('measures offsets from the uncut start of a note a Yeast track plays past a trimmed clip head', async () => {
            const arrivals = await dispatchOneNote(
                {
                    startBeat: 1,
                    duration: 4,
                    pressure: 10,
                    expression: {
                        pressure: [
                            { offsetBeats: 0.5, value: 40 },
                            { offsetBeats: 2, value: 90 },
                        ],
                    },
                },
                { clip: { startBeat: 0, endBeat: 8, midiOffsetBeats: 2 }, productionProjection: true, withYeast: true }
            );

            expect(pressures(arrivals)).toEqual([
                [0, 40],
                [24_000, 90],
            ]);
        });

        // The live scheduler's case for the same track (scheduleMidiNotes.spec.ts, "plays a Yeast track's note curves
        // as the export does"): Yeast hands the note's template, curves included, to the notes it plays.
        it('plays the curves of a note a Yeast track plays, as live playback does', async () => {
            const arrivals = await dispatchOneNote(
                {
                    startBeat: 1,
                    duration: 2,
                    pressure: 10,
                    expression: {
                        pressure: [
                            { offsetBeats: 0.5, value: 40 },
                            { offsetBeats: 1, value: 90 },
                        ],
                    },
                },
                { withYeast: true }
            );

            expect(pressures(arrivals)).toEqual([
                [24_000, 10],
                [36_000, 40],
                [48_000, 90],
            ]);
            expect(arrivals.order).toEqual(['noteOn', 'expression', 'expression', 'expression', 'noteOff']);
        });

        // The live scheduler's case: scheduleMidiNotes.spec.ts, "posts no curve for a note a Yeast track generates".
        it('posts no curve for a note a Yeast track generates, which no curve was recorded on', async () => {
            // An arpeggiator step: a fresh instance and another pitch, struck while the source note is held.
            mocks.projection.yeastGenerated = [
                {
                    timeSamples: 60_000,
                    timePpq: 2.5,
                    trackId: 'offline-yeast:track-inst:0',
                    noteInstanceId: 'arp-step-1',
                    kind: { type: 'noteOn', channel: 0, note: 71, velocity: 100 },
                },
                {
                    timeSamples: 96_000,
                    timePpq: 4,
                    trackId: 'offline-yeast:track-inst:0',
                    noteInstanceId: 'arp-step-1',
                    kind: { type: 'noteOff', channel: 0, note: 71 },
                },
            ];
            try {
                const arrivals = await dispatchOneNote(
                    {
                        startBeat: 1,
                        duration: 2,
                        pressure: 10,
                        expression: {
                            pressure: [
                                { offsetBeats: 0.5, value: 40 },
                                { offsetBeats: 1, value: 90 },
                            ],
                        },
                    },
                    { withYeast: true }
                );

                expect(arrivals.noteOn.map(({ noteOrPad, sampleFrame }) => [noteOrPad, sampleFrame])).toEqual([
                    [60, 24_000],
                    [71, 60_000],
                ]);
                expect(
                    arrivals.expression.map(({ noteOrPad, sampleFrame, pressure }) => [
                        noteOrPad,
                        sampleFrame,
                        Math.round(pressure * 127),
                    ])
                ).toEqual([
                    [60, 24_000, 10],
                    [60, 36_000, 40],
                    [60, 48_000, 90],
                    [71, 60_000, 10],
                ]);
            } finally {
                mocks.projection.yeastGenerated = [];
            }
        });
    });
});

describe('scheduleTrackClips — stored controllers for offline worklet instruments', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.getDrumKitDefByIndex.mockReturnValue(null);
        mocks.getSynthParamsFromDevices.mockReturnValue(null);
        mocks.resolveDrumKit.mockReturnValue(null);
    });

    // At 120 BPM and 48 kHz a beat is 24 000 frames.
    const BEAT_FRAMES = 24_000;

    type Schedule = { arrivals: string[]; events: PendingWorkletEvent[] };

    function storedController(id: string, controller: number, value: number, beat: number) {
        return { id, controller, value, beat, channel: 0 };
    }

    /**
     * Schedules the default one-note clip (note on beat 1) with a Grand Boule
     * pedal lane, then runs the real dispatcher over the scheduler's output, so
     * what is asserted is what the instrument's own surfaces received and in
     * which order.
     */
    async function scheduleWithPedalLane(
        options: {
            controlChanges?: ReturnType<typeof storedController>[];
            regionStartBeat?: number;
            /** Reshapes the fixture (clips, notes, lanes) before it is scheduled. */
            shape?: (fixtures: { track: Track; midi: NonNullable<MidiStoreState> }) => void;
        } = {}
    ): Promise<Schedule> {
        const {
            controlChanges = [storedController('down', 64, 127, 1), storedController('up', 64, 0, 2)],
            regionStartBeat = 0,
            shape,
        } = options;
        const arrivals: string[] = [];
        const strategy: DeviceNodeEntry['strategy'] = {
            node: { inputNode: {} as AudioNode, outputNode: {} as AudioNode, nodes: [] },
            acceptsNotes: true,
            setParam: () => {},
            resolveOfflineAutomation: () => null,
            controlChange: ({ controller, value, sampleFrame }) =>
                arrivals.push(`control ${controller}=${value} @${sampleFrame}`),
        };
        const entry: DeviceNodeEntry = {
            deviceId: 'inst-1',
            deviceType: 'grand-boule',
            contributesAudio: true,
            node: strategy.node,
            strategy,
            instrumentControls: {
                noteOn: ({ sampleFrame }) => arrivals.push(`noteOn @${sampleFrame}`),
                noteOff: ({ sampleFrame }) => arrivals.push(`noteOff @${sampleFrame}`),
            },
        };
        const track = makeMidiTrack();
        track.devices[0] = {
            id: 'inst-1',
            name: 'Grand Boule',
            type: 'grand-boule',
            bypassed: false,
            parameterValues: {},
        };
        const midi = makeMidi();
        midi.ccByClipId['clip-1'] = controlChanges;
        shape?.({ track, midi });
        const events: PendingWorkletEvent[] = [];
        const offlineCtx = makeOfflineCtx();

        await scheduleTrackClips({
            offlineCtx,
            track,
            midi,
            trackInputNode: {} as GainNode,
            trackGainNode: {} as GainNode,
            trackPanNode: {} as StereoPannerNode,
            destination: {} as AudioNode,
            durationSeconds: 60,
            defaultTempo: 120,
            changes: [],
            projections: {
                projectMidiEvents,
                projectPpqEndpoints,
                processYeastMidi,
                resolveTempoAtBeat: ({ defaultTempo: tempo }) => tempo,
                selectMidiEventProbability: mocks.shouldPlayMidiEvent,
                projectChordPitch: mocks.projectChordPitch,
                evaluateAutomationValue: mocks.evaluateAutomationValue,
                projectClipControllers: projectClipControllerEvents,
            },
            pendingWorkletEvents: events,
            allTracks: [track],
            deviceEntriesByTrack: new Map([[track.id, [entry]]]),
            regionStartBeat,
        });

        schedulePendingSuspends(offlineCtx, events, 60);
        return { arrivals, events };
    }

    it('queues each pedal move as a control event at the frame a note on that beat gets', async () => {
        const { events } = await scheduleWithPedalLane();

        expect(
            events
                .filter(isPendingControlWorkletEvent)
                .map(({ time, controller, value }) => ({ time, controller, value }))
        ).toEqual([
            { time: 0.5, controller: 64, value: 127 },
            { time: 1, controller: 64, value: 0 },
        ]);
    });

    it('dispatches the pedal ahead of the note struck on its frame and behind the note released there', async () => {
        const { arrivals } = await scheduleWithPedalLane();

        expect(arrivals).toEqual([
            `control 64=127 @${BEAT_FRAMES}`,
            `noteOn @${BEAT_FRAMES}`,
            // The lift and the note's release share beat 2: the release leads, as
            // it does in live playback, so the pedal never catches that note.
            `noteOff @${2 * BEAT_FRAMES}`,
            `control 64=0 @${2 * BEAT_FRAMES}`,
        ]);
    });

    it('sorts the release of a note before the pedal pressed on the frame it ends', async () => {
        const { events } = await scheduleWithPedalLane({ controlChanges: [storedController('down', 64, 127, 2)] });

        const atBeatTwo = events.filter((event) => event.time === 1).map((event) => event.type);

        expect(atBeatTwo).toEqual(['off', 'control']);
    });

    it('drops a move that falls before the region start, as it drops a note that ends before it', async () => {
        const { arrivals } = await scheduleWithPedalLane({ regionStartBeat: 1.5 });

        // Region starts at 0.75 s. The press at beat 1 is before it and is dropped; the
        // note it sounded under is still held at the start, so it enters at frame 0;
        // the note's release at beat 2 lands 0.25 s in, ahead of the lift on that frame.
        expect(arrivals).toEqual(['noteOn @0', `noteOff @${BEAT_FRAMES / 2}`, `control 64=0 @${BEAT_FRAMES / 2}`]);
    });

    it('releases the last note of a looped pass before the pedal its next pass opens with', async () => {
        const { arrivals } = await scheduleWithPedalLane({
            controlChanges: [storedController('down', 64, 127, 0)],
            shape: ({ track }) => {
                track.clips[0] = { ...track.clips[0]!, loopEnabled: true, loopLength: 2 };
            },
        });

        // The note runs beat 1 to 2 in each pass; the second pass opens at beat 2
        // with the lane's press.
        expect(arrivals).toEqual([
            `control 64=127 @0`,
            `noteOn @${BEAT_FRAMES}`,
            `noteOff @${2 * BEAT_FRAMES}`,
            `control 64=127 @${2 * BEAT_FRAMES}`,
            `noteOn @${3 * BEAT_FRAMES}`,
            `noteOff @${4 * BEAT_FRAMES}`,
        ]);
    });

    // A controller-only recorded take, and a clip split, copied, duplicated or
    // pasted from one, stores controller rows and no note list.
    it('queues the stored pedal of a clip that has no note list and sounds no note for it', async () => {
        const { arrivals, events } = await scheduleWithPedalLane({
            shape: ({ midi }) => {
                delete midi.notesByClipId['clip-1'];
            },
        });

        expect(
            events
                .filter(isPendingControlWorkletEvent)
                .map(({ time, controller, value }) => ({ time, controller, value }))
        ).toEqual([
            { time: 0.5, controller: 64, value: 127 },
            { time: 1, controller: 64, value: 0 },
        ]);
        expect(arrivals).toEqual([`control 64=127 @${BEAT_FRAMES}`, `control 64=0 @${2 * BEAT_FRAMES}`]);
    });

    it('releases the last note of one clip before the carry its successor on the track opens with', async () => {
        const { arrivals } = await scheduleWithPedalLane({
            controlChanges: [],
            shape: ({ track, midi }) => {
                const first = { ...track.clips[0]!, id: 'clip-a', endBeat: 2 };
                const second = { ...track.clips[0]!, id: 'clip-b', startBeat: 2, endBeat: 4 };
                track.clips = [second, first];
                midi.notesByClipId = {
                    'clip-a': [{ id: 'note-a', pitch: 60, startBeat: 1, duration: 1, velocity: 100 }],
                    'clip-b': [],
                };
                midi.ccByClipId = { 'clip-b': [storedController('down', 64, 127, 0)] };
            },
        });

        expect(arrivals).toEqual([
            `noteOn @${BEAT_FRAMES}`,
            `noteOff @${2 * BEAT_FRAMES}`,
            `control 64=127 @${2 * BEAT_FRAMES}`,
        ]);
    });

    describe('with a sustain lift stored on the closing line of a clip', () => {
        // Clip A sounds a note under the pedal and lifts it on its own end; clip B follows it.
        function abuttingClips(
            aFirst: boolean,
            clipBRows: ReturnType<typeof storedController>[],
            clipARows = [storedController('down', 64, 127, 0), storedController('lift', 64, 0, 2)]
        ) {
            return ({ track, midi }: { track: Track; midi: NonNullable<MidiStoreState> }) => {
                const first = { ...track.clips[0]!, id: 'clip-a', endBeat: 2 };
                const second = { ...track.clips[0]!, id: 'clip-b', startBeat: 2, endBeat: 4 };
                track.clips = aFirst ? [first, second] : [second, first];
                midi.notesByClipId = {
                    'clip-a': [{ id: 'note-a', pitch: 60, startBeat: 1, duration: 1, velocity: 100 }],
                    'clip-b': [{ id: 'note-b', pitch: 62, startBeat: 0, duration: 1, velocity: 100 }],
                };
                midi.ccByClipId = { 'clip-a': clipARows, 'clip-b': clipBRows };
            };
        }

        it('lifts the pedal on the clip end, after the release there and before the next clip strikes', async () => {
            const { arrivals } = await scheduleWithPedalLane({ shape: abuttingClips(true, []) });

            expect(arrivals).toEqual([
                `control 64=127 @0`,
                `noteOn @${BEAT_FRAMES}`,
                `noteOff @${2 * BEAT_FRAMES}`,
                `control 64=0 @${2 * BEAT_FRAMES}`,
                `noteOn @${2 * BEAT_FRAMES}`,
                `noteOff @${3 * BEAT_FRAMES}`,
            ]);
        });

        it.each([
            ['the ending clip listed first', true],
            ['the starting clip listed first', false],
        ])('lets the next clip pedal press on that frame have the last word (%s)', async (_order, aFirst) => {
            const { arrivals } = await scheduleWithPedalLane({
                shape: abuttingClips(aFirst, [storedController('press', 64, 127, 0)]),
            });

            expect(arrivals.filter((arrival) => arrival.endsWith(`@${2 * BEAT_FRAMES}`))).toEqual([
                `noteOff @${2 * BEAT_FRAMES}`,
                `control 64=0 @${2 * BEAT_FRAMES}`,
                `control 64=127 @${2 * BEAT_FRAMES}`,
                `noteOn @${2 * BEAT_FRAMES}`,
            ]);
        });

        // Clip A presses a rounding step before its end and lifts on its closing line: both land
        // on one frame, and the export writes them in beat order, so the pedal ends up.
        const pressThenClosingLift = [storedController('press', 64, 127, 2 - 1e-6), storedController('lift', 64, 0, 2)];

        it('keeps the clip own press a step before its closing-line lift ahead of it, so the pedal ends up', async () => {
            const { arrivals } = await scheduleWithPedalLane({
                shape: abuttingClips(true, [], pressThenClosingLift),
            });

            expect(
                arrivals.filter((arrival) => arrival.startsWith('control') && arrival.endsWith(`@${2 * BEAT_FRAMES}`))
            ).toEqual([`control 64=127 @${2 * BEAT_FRAMES}`, `control 64=0 @${2 * BEAT_FRAMES}`]);
        });

        it.each([
            ['the ending clip listed first', true],
            ['the starting clip listed first', false],
        ])('still lets the next clip press on that frame have the last word over both (%s)', async (_order, aFirst) => {
            const { arrivals } = await scheduleWithPedalLane({
                shape: abuttingClips(aFirst, [storedController('head-press', 64, 127, 0)], pressThenClosingLift),
            });

            expect(
                arrivals.filter((arrival) => arrival.startsWith('control') && arrival.endsWith(`@${2 * BEAT_FRAMES}`))
            ).toEqual([
                `control 64=127 @${2 * BEAT_FRAMES}`,
                `control 64=0 @${2 * BEAT_FRAMES}`,
                `control 64=127 @${2 * BEAT_FRAMES}`,
            ]);
        });

        it('plays no mod-wheel row or pedal press stored on the closing line', async () => {
            const { arrivals } = await scheduleWithPedalLane({
                shape: abuttingClips(
                    true,
                    [],
                    [
                        storedController('down', 64, 127, 0),
                        storedController('lift', 64, 0, 1.5),
                        storedController('mod', 1, 90, 2),
                        storedController('re-press', 64, 127, 2),
                    ]
                ),
            });

            expect(arrivals.filter((arrival) => arrival.startsWith('control'))).toEqual([
                'control 64=127 @0',
                `control 64=0 @${1.5 * BEAT_FRAMES}`,
            ]);
        });
    });

    it('opens each loop pass with the value carried into it, through the real projection', async () => {
        const { arrivals } = await scheduleWithPedalLane({
            controlChanges: [storedController('held', 64, 127, 0.5)],
            shape: ({ track, midi }) => {
                track.clips[0] = { ...track.clips[0]!, loopEnabled: true, loopLength: 2, midiOffsetBeats: 1 };
                midi.notesByClipId = { 'clip-1': [] };
            },
        });

        expect(arrivals).toEqual([`control 64=127 @0`, `control 64=127 @${2 * BEAT_FRAMES}`]);
    });

    it('moves a grooved note but keeps its controller at the ungrooved frame', async () => {
        mocks.projection.startOffset = 0.25;
        try {
            const { arrivals } = await scheduleWithPedalLane({
                controlChanges: [storedController('down', 64, 127, 1)],
            });

            expect(arrivals).toEqual([
                `control 64=127 @${BEAT_FRAMES}`,
                `noteOn @${BEAT_FRAMES + BEAT_FRAMES / 4}`,
                `noteOff @${2 * BEAT_FRAMES + BEAT_FRAMES / 4}`,
            ]);
        } finally {
            mocks.projection.startOffset = 0;
        }
    });

    it('queues nothing for an instrument whose strategy has no controller surface', async () => {
        const strategy: DeviceNodeEntry['strategy'] = {
            node: { inputNode: {} as AudioNode, outputNode: {} as AudioNode, nodes: [] },
            acceptsNotes: true,
            setParam: () => {},
            resolveOfflineAutomation: () => null,
        };
        const entry: DeviceNodeEntry = {
            deviceId: 'inst-1',
            deviceType: 'fermenter',
            contributesAudio: true,
            node: strategy.node,
            strategy,
            instrumentControls: { noteOn: vi.fn(), noteOff: vi.fn() },
        };
        const track = makeMidiTrack();
        const midi = makeMidi();
        midi.ccByClipId['clip-1'] = [storedController('down', 64, 127, 1)];
        const events: PendingWorkletEvent[] = [];

        await scheduleTrackClips({
            offlineCtx: makeOfflineCtx(),
            track,
            midi,
            trackInputNode: {} as GainNode,
            trackGainNode: {} as GainNode,
            trackPanNode: {} as StereoPannerNode,
            destination: {} as AudioNode,
            durationSeconds: 60,
            defaultTempo: 120,
            changes: [],
            projections: {
                projectMidiEvents,
                projectPpqEndpoints,
                processYeastMidi,
                resolveTempoAtBeat: ({ defaultTempo: tempo }) => tempo,
                selectMidiEventProbability: mocks.shouldPlayMidiEvent,
                projectChordPitch: mocks.projectChordPitch,
                evaluateAutomationValue: mocks.evaluateAutomationValue,
                projectClipControllers: projectClipControllerEvents,
            },
            pendingWorkletEvents: events,
            allTracks: [track],
            deviceEntriesByTrack: new Map([[track.id, [entry]]]),
        });

        expect(events.filter(isPendingControlWorkletEvent)).toEqual([]);
    });
});

describe('scheduleTrackClips — the anchored loop window through the real projection (#5198)', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.getDrumKitDefByIndex.mockReturnValue(null);
        mocks.getSynthParamsFromDevices.mockReturnValue(null);
        mocks.resolveDrumKit.mockReturnValue(null);
    });

    // At 120 BPM and 48 kHz a beat is 24 000 frames.
    const BEAT_FRAMES = 24_000;

    /**
     * Schedules an anchored, trimmed clip through the projection the
     * composition root injects (`createGrooveMidiEventProjector`), and reports
     * the frames the instrument's own surfaces received.
     *
     * The clip is the state a born-looped clip (start 0, anchor 0, loop 4)
     * carries after a start trim to 4: head 4, anchor kept at 0 (advance 4),
     * offset wrapped to its phase 0, and the stored rows ridden by the wrap's
     * −4 so every relative keeps the raw advance's figure — the loop head at
     * −4 and one row of source material a beat past the region end at 0.5.
     */
    async function scheduleAnchoredClip(options: { yeastRouted?: boolean } = {}): Promise<string[]> {
        const arrivals: string[] = [];
        const strategy: DeviceNodeEntry['strategy'] = {
            node: { inputNode: {} as AudioNode, outputNode: {} as AudioNode, nodes: [] },
            acceptsNotes: true,
            setParam: () => {},
            resolveOfflineAutomation: () => null,
        };
        const entry: DeviceNodeEntry = {
            deviceId: 'inst-1',
            deviceType: 'grand-boule',
            contributesAudio: true,
            node: strategy.node,
            strategy,
            instrumentControls: {
                noteOn: ({ sampleFrame }) => arrivals.push(`noteOn @${sampleFrame}`),
                noteOff: ({ sampleFrame }) => arrivals.push(`noteOff @${sampleFrame}`),
            },
        };
        const track = makeMidiTrack();
        if (options.yeastRouted) {
            track.devices.push({ id: 'yeast-1', name: 'Yeast', type: 'yeast', bypassed: false, parameterValues: {} });
        }
        track.clips = [
            {
                ...track.clips[0]!,
                startBeat: 4,
                endBeat: 12,
                loopEnabled: true,
                loopLength: 4,
                loopOriginBeat: 0,
                midiOffsetBeats: 0,
            },
        ];
        const midi = makeMidi();
        midi.notesByClipId['clip-1'] = [
            { id: 'n-loop-head', pitch: 60, startBeat: -4, duration: 1, velocity: 100 },
            { id: 'n-past-region', pitch: 72, startBeat: 0.5, duration: 0.25, velocity: 100 },
        ];
        const events: PendingWorkletEvent[] = [];
        const offlineCtx = makeOfflineCtx();

        await scheduleTrackClips({
            offlineCtx,
            track,
            midi,
            trackInputNode: {} as GainNode,
            trackGainNode: {} as GainNode,
            trackPanNode: {} as StereoPannerNode,
            destination: {} as AudioNode,
            durationSeconds: 60,
            defaultTempo: 120,
            changes: [],
            projections: {
                projectMidiEvents: createGrooveMidiEventProjector(),
                projectPpqEndpoints,
                processYeastMidi,
                resolveTempoAtBeat: ({ defaultTempo: tempo }) => tempo,
                selectMidiEventProbability: mocks.shouldPlayMidiEvent,
                projectChordPitch: mocks.projectChordPitch,
                evaluateAutomationValue: mocks.evaluateAutomationValue,
                projectClipControllers: projectClipControllerEvents,
            },
            pendingWorkletEvents: events,
            allTracks: [track],
            deviceEntriesByTrack: new Map([[track.id, [entry]]]),
        });

        schedulePendingSuspends(offlineCtx, events, 60);
        return arrivals;
    }

    it('sounds the trimmed-in loop head at every pass placement and stays silent past the region', async () => {
        // The anchored window [−4, 0) admits the head and the projection wraps
        // it onto the opening of every pass — beats 4 and 8 here; the row at
        // 0.5 reads outside that window and never renders. The unanchored
        // [0, 4) reading admits the past-region row and drops the head, so
        // losing the pass-through at the scheduler swaps the audible material.
        const arrivals = await scheduleAnchoredClip();

        expect(arrivals).toEqual([
            `noteOn @${4 * BEAT_FRAMES}`,
            `noteOff @${5 * BEAT_FRAMES}`,
            `noteOn @${8 * BEAT_FRAMES}`,
            `noteOff @${9 * BEAT_FRAMES}`,
        ]);
    });

    it('sounds the trimmed-in loop head on the Yeast rack path and stays silent past the region', async () => {
        // The same anchored clip routed to a Yeast rack: the offline
        // construction, the routed-row projection, and the post-rack clip
        // projection each apply the anchored window, so the past-region row
        // never reaches the rack and both passes render exactly the head —
        // the same material the synth twin above renders.
        const arrivals = await scheduleAnchoredClip({ yeastRouted: true });

        expect(arrivals).toEqual([
            `noteOn @${4 * BEAT_FRAMES}`,
            `noteOff @${5 * BEAT_FRAMES}`,
            `noteOn @${8 * BEAT_FRAMES}`,
            `noteOff @${9 * BEAT_FRAMES}`,
        ]);
    });
});

describe.each([
    { route: 'direct', yeastRouted: false },
    { route: 'Yeast', yeastRouted: true },
])(
    'scheduleTrackClips renders a looping clip cut off its loop grid on the source passes, $route route',
    ({ yeastRouted }) => {
        beforeEach(() => {
            vi.clearAllMocks();
            mocks.getDrumKitDefByIndex.mockReturnValue(null);
            mocks.getSynthParamsFromDevices.mockReturnValue(null);
            mocks.resolveDrumKit.mockReturnValue(null);
        });

        // At 120 BPM and 48 kHz a beat is 24 000 frames.
        const BEAT_FRAMES = 24_000;

        type LoopClipState = {
            startBeat: number;
            midiOffsetBeats: number;
            rowShiftBeats: number;
            endBeat?: number;
            loopOriginBeat?: number;
        };

        /**
         * Renders a loop [0, 4) anchored at 0, played to 16, in one of three states:
         * uncut; the right fragment of a split at 6 (the source trimmed to 6, rows
         * untouched); or start-trimmed to 6 (offset wrapped to 2, rows ridden by
         * −4). Its rows: one held inside the loop (1.5–2.5), one crossing the seam
         * (3.5–4.5), and a 50% chance note at 1 whose real rolls under seed 6
         * sound occurrences 1 and 2 and drop occurrence 3. Reports every note-on
         * and note-off at or after beat 8, in beats. A state may also move the
         * clip's end and its loop anchor.
         */
        async function renderFromBeatEight({
            startBeat,
            midiOffsetBeats,
            rowShiftBeats,
            endBeat = 16,
            loopOriginBeat = 0,
        }: LoopClipState) {
            const arrivals: string[] = [];
            const strategy: DeviceNodeEntry['strategy'] = {
                node: { inputNode: {} as AudioNode, outputNode: {} as AudioNode, nodes: [] },
                acceptsNotes: true,
                setParam: () => {},
                resolveOfflineAutomation: () => null,
            };
            const noteAt = (kind: string, noteOrPad: number, sampleFrame: number | undefined) => {
                const beat = (sampleFrame ?? 0) / BEAT_FRAMES;
                if (beat >= 8) {
                    arrivals.push(`${kind} ${noteOrPad} @${beat}`);
                }
            };
            const entry: DeviceNodeEntry = {
                deviceId: 'inst-1',
                deviceType: 'grand-boule',
                contributesAudio: true,
                node: strategy.node,
                strategy,
                instrumentControls: {
                    noteOn: ({ noteOrPad, sampleFrame }) => noteAt('on', noteOrPad, sampleFrame),
                    noteOff: ({ noteOrPad, sampleFrame }) => noteAt('off', noteOrPad, sampleFrame),
                },
            };
            const track = makeMidiTrack();
            if (yeastRouted) {
                track.devices.push({
                    id: 'yeast-1',
                    name: 'Yeast',
                    type: 'yeast',
                    bypassed: false,
                    parameterValues: {},
                });
            }
            track.clips = [
                {
                    ...track.clips[0]!,
                    startBeat,
                    endBeat,
                    loopEnabled: true,
                    loopLength: 4,
                    loopOriginBeat,
                    midiOffsetBeats,
                },
            ];
            const midi = makeMidi();
            midi.probabilitySeed = 6;
            midi.notesByClipId['clip-1'] = [
                { id: 'n-held', pitch: 60, startBeat: 1.5 + rowShiftBeats, duration: 1, velocity: 100 },
                { id: 'n-seam', pitch: 64, startBeat: 3.5 + rowShiftBeats, duration: 1, velocity: 100 },
                {
                    id: 'n-chance',
                    pitch: 67,
                    startBeat: 1 + rowShiftBeats,
                    duration: 0.25,
                    velocity: 100,
                    probability: 50,
                },
            ];
            const events: PendingWorkletEvent[] = [];
            const offlineCtx = makeOfflineCtx();

            await scheduleTrackClips({
                offlineCtx,
                track,
                midi,
                trackInputNode: {} as GainNode,
                trackGainNode: {} as GainNode,
                trackPanNode: {} as StereoPannerNode,
                destination: {} as AudioNode,
                durationSeconds: 60,
                defaultTempo: 120,
                changes: [],
                projections: {
                    projectMidiEvents: createGrooveMidiEventProjector(),
                    projectPpqEndpoints,
                    processYeastMidi,
                    resolveTempoAtBeat: ({ defaultTempo: tempo }) => tempo,
                    selectMidiEventProbability: shouldPlayMidiEvent,
                    projectChordPitch: mocks.projectChordPitch,
                    evaluateAutomationValue: mocks.evaluateAutomationValue,
                },
                pendingWorkletEvents: events,
                allTracks: [track],
                deviceEntriesByTrack: new Map([[track.id, [entry]]]),
            });

            schedulePendingSuspends(offlineCtx, events, 60);
            return arrivals.toSorted();
        }

        const UNCUT: LoopClipState = { startBeat: 0, midiOffsetBeats: 0, rowShiftBeats: 0 };

        it('pins the uncut source: the seam note re-strikes on each pass head and the chance note sounds at 9 only', async () => {
            expect(await renderFromBeatEight(UNCUT)).toEqual(
                [
                    'off 64 @8',
                    'on 64 @8',
                    'off 64 @8.5',
                    'on 67 @9',
                    'off 67 @9.25',
                    'on 60 @9.5',
                    'off 60 @10.5',
                    'on 64 @11.5',
                    'off 64 @12',
                    'on 64 @12',
                    'off 64 @12.5',
                    'on 60 @13.5',
                    'off 60 @14.5',
                    'on 64 @15.5',
                    'off 64 @16',
                ].toSorted()
            );
        });

        it('renders the split right fragment exactly as the uncut source', async () => {
            expect(await renderFromBeatEight({ startBeat: 6, midiOffsetBeats: 6, rowShiftBeats: 0 })).toEqual(
                await renderFromBeatEight(UNCUT)
            );
        });

        it('renders the start-trimmed clip exactly as the untrimmed source', async () => {
            expect(await renderFromBeatEight({ startBeat: 6, midiOffsetBeats: 2, rowShiftBeats: -4 })).toEqual(
                await renderFromBeatEight(UNCUT)
            );
        });

        // The source with head and anchor a loop later, at 4: its passes at 8
        // and 12 roll occurrences 1 and 2, so the chance note sounds at both.
        const ANCHORED_AT_FOUR: LoopClipState = {
            startBeat: 4,
            endBeat: 20,
            loopOriginBeat: 4,
            midiOffsetBeats: 0,
            rowShiftBeats: 0,
        };

        it('renders a clip whose head lies a pass ahead of its anchor on the anchored source occurrences', async () => {
            const anchored = await renderFromBeatEight(ANCHORED_AT_FOUR);
            expect(anchored).toEqual(expect.arrayContaining(['on 67 @9', 'on 67 @13']));
            // Its head drawn back a loop to 0, rows a loop later: the head's
            // pass counts one ahead of the anchor's occurrence 0.
            expect(await renderFromBeatEight({ ...ANCHORED_AT_FOUR, startBeat: 0, rowShiftBeats: 4 })).toEqual(
                anchored
            );
        });
    }
);

describe('scheduleTrackClips — export cancellation is caller-owned', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.takeLaneValue.value = null;
        mocks.automationValue.value = null;
        mocks.getCompensationDelay.mockReturnValue(0);
        mocks.getDrumKitDefByIndex.mockReturnValue(null);
        mocks.getSynthParamsFromDevices.mockReturnValue(null);
        mocks.resolveDrumKit.mockReturnValue(null);
        exportCancellationState.cancelFlag = false;
        exportCancellationState.renderLock = null;
    });

    afterEach(() => {
        exportCancellationState.cancelFlag = false;
    });

    // The freeze path's per-note checkpoint used to read the process-wide flag
    // here (#4782): a cancelled mixdown left it raised, and every later freeze
    // failed with "Export cancelled" although the musician cancelled nothing.
    it('schedules a freeze whose caller signal is live while a cancelled export left the flag raised', async () => {
        const releaseExportLock = acquireRenderLock('musician-export');
        cancelExport();
        expect(isCancelRequested()).toBe(true);

        const events = await runSchedule({ abortSignal: new AbortController().signal });

        expect(events.filter((event) => event.type === 'on')).toHaveLength(1);
        // Neither consulted nor cleared by a render that does not own the flag.
        expect(isCancelRequested()).toBe(true);
        releaseExportLock();
    });

    it('completes a running schedule when an export cancel fires mid-batch', async () => {
        mocks.getSynthParamsFromDevices.mockReturnValue({ waveform: 'sawtooth' });
        const releaseExportLock = acquireRenderLock('musician-export');
        // The musician cancels an export while a freeze is already scheduling.
        mocks.scheduleNoteOffline.mockImplementationOnce(() => cancelExport());

        await runSchedule({ useLegacyScheduler: true, includeSecondNote: true });

        expect(isCancelRequested()).toBe(true);
        expect(mocks.scheduleNoteOffline).toHaveBeenCalledTimes(2);
        releaseExportLock();
    });

    // The stop this scheduler keeps: the same mid-batch granularity the export
    // flag used to provide, carried by the caller's own signal instead.
    it('stops a dense note batch as soon as its own caller aborts', async () => {
        mocks.getSynthParamsFromDevices.mockReturnValue({ waveform: 'sawtooth' });
        const controller = new AbortController();
        mocks.scheduleNoteOffline.mockImplementationOnce(() => controller.abort());

        await expect(
            runSchedule({ useLegacyScheduler: true, includeSecondNote: true, abortSignal: controller.signal })
        ).rejects.toThrow('Render aborted');
        expect(mocks.scheduleNoteOffline).toHaveBeenCalledTimes(1);
    });
});

describe('scheduleTrackClips — the receiving instrument', () => {
    type ChainDevice = { id: string; type: string; bypassed?: boolean };

    function chainEntry(device: ChainDevice): DeviceNodeEntry {
        const entry = makeInstrumentEntry();
        entry.deviceId = device.id;
        entry.deviceType = device.type;
        return entry;
    }

    /**
     * Render one note on a track holding `devices`, with a chain entry for each of
     * `builtDevices` — the node-backed devices `buildDeviceChain` built, in chain
     * order. A drum kit, a bypassed device or one that failed to load has none.
     */
    async function renderNote(
        devices: readonly ChainDevice[],
        builtDevices: readonly ChainDevice[]
    ): Promise<PendingWorkletEvent[]> {
        const track = makeMidiTrack();
        track.devices = devices.map((device): Track['devices'][number] => ({
            id: device.id,
            name: device.type,
            type: device.type,
            bypassed: device.bypassed ?? false,
            parameterValues: { kit: 0 },
        }));
        const entries = builtDevices.map(chainEntry);
        const events: PendingWorkletEvent[] = [];
        await scheduleTrackClips({
            offlineCtx: makeOfflineCtx(),
            track,
            midi: makeMidi(),
            trackInputNode: {} as GainNode,
            trackGainNode: {} as GainNode,
            trackPanNode: {} as StereoPannerNode,
            destination: {} as AudioNode,
            durationSeconds: 60,
            defaultTempo: 120,
            changes: [],
            projections: {
                projectMidiEvents,
                projectPpqEndpoints,
                processYeastMidi,
                resolveTempoAtBeat: ({ defaultTempo: tempo }) => tempo,
                selectMidiEventProbability: mocks.shouldPlayMidiEvent,
                projectChordPitch: mocks.projectChordPitch,
                evaluateAutomationValue: mocks.evaluateAutomationValue,
            },
            pendingWorkletEvents: events,
            allTracks: [track],
            deviceEntriesByTrack: new Map([[track.id, entries]]),
        });
        return events;
    }

    const levain = { id: 'levain-1', type: 'levain' };
    const fermenter = { id: 'fermenter-1', type: 'fermenter' };
    const drum808 = { id: 'drum-1', type: 'builtin-drum-machine-808' };

    beforeEach(() => {
        vi.clearAllMocks();
        mocks.getDrumKitDefByIndex.mockReturnValue({ name: '808' });
        mocks.getSynthParamsFromDevices.mockReturnValue({ waveform: 'sawtooth' });
        mocks.resolveDrumKit.mockReturnValue(null);
    });

    afterEach(() => {
        mocks.getDrumKitDefByIndex.mockReturnValue(null);
        mocks.getSynthParamsFromDevices.mockReturnValue(null);
    });

    // The kit is the first instrument, so it takes the notes even though the
    // chain built a note surface for the Levain behind it.
    it('renders an 808 ahead of a levain on the kit, never on the levain', async () => {
        const events = await renderNote([drum808, levain], [levain]);

        expect(mocks.scheduleDrumKitNote).toHaveBeenCalledTimes(1);
        expect(events).toEqual([]);
        expect(mocks.scheduleNoteOffline).not.toHaveBeenCalled();
    });

    // Live playback, live input and audition send nothing to a bypassed
    // instrument's node and nothing past it; the render must not hand the part
    // to the default synth because the chain built no node for it.
    it('renders nothing for a bypassed first instrument', async () => {
        const events = await renderNote([{ ...levain, bypassed: true }, fermenter], [fermenter]);

        expect(events).toEqual([]);
        expect(mocks.scheduleNoteOffline).not.toHaveBeenCalled();
        expect(mocks.scheduleDrumKitNote).not.toHaveBeenCalled();
    });

    // The receiver is matched to its chain entry by id. A receiver that failed
    // to load has no entry, and the track then plays the fallback synth, as a
    // chain with no instrument does and as live playback does for a missing
    // node; the instrument behind the receiver never takes its notes.
    it('renders a receiver that failed to load on the fallback synth, never on the instrument behind it', async () => {
        const events = await renderNote([levain, fermenter], [fermenter]);

        expect(events).toEqual([]);
        expect(mocks.scheduleNoteOffline).toHaveBeenCalledTimes(1);
        expect(mocks.scheduleNoteOffline.mock.calls[0]?.[2]).toBe(60);
    });

    // A second instrument of the receiver's own kind is still not the
    // receiver: its entry must not stand in for the one that failed to load.
    it('renders a receiver that failed to load on the fallback synth, never on a same-kind instrument behind it', async () => {
        const levainB = { id: 'levain-2', type: 'levain' };

        const events = await renderNote([levain, levainB], [levainB]);

        expect(events).toEqual([]);
        expect(mocks.scheduleNoteOffline).toHaveBeenCalledTimes(1);
        expect(mocks.scheduleNoteOffline.mock.calls[0]?.[2]).toBe(60);
    });
});

describe('scheduleTrackClips — track MIDI FX', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.takeLaneValue.value = null;
        mocks.automationValue.value = null;
        mocks.getCompensationDelay.mockReturnValue(0);
        mocks.projection.startOffset = 0;
        mocks.projection.velocity = null;
        mocks.projection.yeastTranspose = 0;
        mocks.evaluateAutomationValue.mockReturnValue(null);
        mocks.shouldPlayMidiEvent.mockImplementation(({ probabilityPercent }) => probabilityPercent > 0);
    });

    const chord = [
        { id: 'c4', pitch: 60, startBeat: 1, duration: 1, velocity: 100 },
        { id: 'e4', pitch: 64, startBeat: 1, duration: 1, velocity: 100 },
    ];

    function device(
        type: 'arp' | 'velocity' | 'probability',
        parameterValues: Record<string, number>,
        bypassed = false
    ) {
        return { id: `fx-${type}`, name: type, type, bypassed, parameterValues };
    }

    /** [pitch, startBeat, durationBeats, velocity] per note, at 120 bpm where one beat is half a second. */
    function playedNotes(events: PendingWorkletEvent[]): number[][] {
        const voices = events.filter(isPendingNoteWorkletEvent);
        const ons = voices.filter((event) => event.type === 'on');
        const notes = ons.map((on) => {
            const off = voices.find(
                (event) => event.type === 'off' && event.pitch === on.pitch && event.time > on.time
            );
            return [on.pitch, on.time * 2, ((off?.time ?? on.time) - on.time) * 2, on.velocity];
        });
        return notes.sort((left, right) => (left[1] ?? 0) - (right[1] ?? 0) || (left[0] ?? 0) - (right[0] ?? 0));
    }

    // The live route spec (`scheduleMidiNotesTrackMidiFx.spec.ts`) pins the same table, so the two are the parity.
    it.each([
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
            midiFx: [device('arp', { rate: 0.5, mode: 0 })],
            expected: [
                [60, 1, 0.5, 100],
                [64, 1.5, 0.5, 100],
            ],
        },
        {
            name: 'a velocity device',
            midiFx: [device('velocity', { scale: 0.5, offset: 10 })],
            expected: [
                [60, 1, 1, 60],
                [64, 1, 1, 60],
            ],
        },
        { name: 'a probability device at 0 percent', midiFx: [device('probability', { chance: 0 })], expected: [] },
        {
            name: 'a bypassed arpeggiator',
            midiFx: [device('arp', { rate: 0.5, mode: 0 }, true)],
            expected: [
                [60, 1, 1, 100],
                [64, 1, 1, 100],
            ],
        },
    ])('renders $name as the law says', async ({ midiFx, expected }) => {
        const events = await runSchedule({ notes: chord, midiFx });

        expect(playedNotes(events)).toEqual(expected);
    });

    it('renders the raw loop using the same seeded notes as the live Yeast route', async () => {
        mocks.shouldPlayMidiEvent.mockImplementation(shouldPlayMidiEvent);
        const loop = {
            notes: chord,
            midiFx: [device('probability', { chance: 50, seed: 8 })],
            loopLengthBeats: 2,
        };

        const direct = await runSchedule(loop);
        const throughYeast = await runSchedule({ ...loop, withYeast: true });

        const picked = [
            [64, 1, 1, 100],
            [60, 3, 1, 100],
        ];
        expect(playedNotes(direct)).toEqual(picked);
        expect(playedNotes(throughYeast)).toEqual(picked);
        const handed = mocks.processYeastMidi.mock.calls[0]?.[0] as
            Parameters<OfflineYeastMidiProcessor>[0] | undefined;
        expect(
            handed?.events.flatMap((event) => (event.kind.type === 'noteOn' ? [[event.kind.note, event.timePpq]] : []))
        ).toEqual([
            [64, 1],
            [60, 3],
        ]);
    });

    it('applies the chain to the notes a Yeast rack is handed', async () => {
        await runSchedule({ notes: chord, withYeast: true, midiFx: [device('arp', { rate: 0.5, mode: 0 })] });

        const handed = mocks.processYeastMidi.mock.calls[0]![0] as Parameters<OfflineYeastMidiProcessor>[0];
        const noteOns = handed.events.filter((event) => event.kind.type === 'noteOn');
        expect(noteOns.map((event) => [event.kind.type === 'noteOn' ? event.kind.note : -1, event.timePpq])).toEqual([
            [60, 1],
            [64, 1.5],
        ]);
    });
});

describe('scheduleTrackClips — track MIDI FX on a frozen take', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.automationValue.value = null;
        mocks.getCompensationDelay.mockReturnValue(0);
        mocks.projection.startOffset = 0;
        mocks.projection.velocity = null;
        mocks.projection.yeastTranspose = 0;
        mocks.evaluateAutomationValue.mockReturnValue(null);
        mocks.shouldPlayMidiEvent.mockReturnValue(true);
        mocks.takeLaneValue.value = {
            lanes: [
                {
                    id: 'lane-midi',
                    trackId: 'track-inst',
                    takes: [
                        {
                            id: 'selected',
                            clipId: 'clip-1',
                            name: 'Selected',
                            startBeat: 0,
                            endBeat: 8,
                            selected: true,
                            sourceOffsetBeats: 5,
                            recordingPassIndex: 1,
                            midiSource: {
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
                        },
                    ],
                    activeCompRegions: [{ startBeat: 0, endBeat: 8, takeId: 'selected' }],
                },
            ],
        };
    });

    it('applies the chain to the notes of the selected frozen source', async () => {
        const midiFx: Track['midiFx'] = [
            { id: 'fx-velocity', name: 'velocity', type: 'velocity', bypassed: false, parameterValues: { scale: 0.5 } },
        ];

        const events = await runSchedule({ midiFx });

        const velocities = events.filter(isPendingNoteWorkletEvent).filter((event) => event.type === 'on');
        expect(velocities.map((event) => [event.pitch, event.velocity])).toEqual([[67, 50]]);
    });

    it('renders only the later repeat admitted by the frozen source clip key', async () => {
        mocks.shouldPlayMidiEvent.mockImplementation(shouldPlayMidiEvent);
        const midiFx: Track['midiFx'] = [
            {
                id: 'fx-probability',
                name: 'probability',
                type: 'probability',
                bypassed: false,
                parameterValues: { chance: 50, seed: 8 },
            },
        ];

        const events = await runSchedule({ midiFx, clipEndBeat: 8, loopLengthBeats: 4 });

        expect(
            events.filter(isPendingNoteWorkletEvent).map((event) => [event.type, event.pitch, event.time * 2])
        ).toEqual([
            ['on', 67, 4.5],
            ['off', 67, 5.5],
        ]);
        const firstPass = {
            projectProbabilitySeed: 0xdecafba5,
            clipId: 'source-clip:midi-fx:fx-probability',
            eventId: 'selected-row',
            probabilityPercent: 50,
            absoluteOccurrenceIndex: 0,
        };
        const fxRolls = mocks.shouldPlayMidiEvent.mock.calls
            .map(([input]) => input)
            .filter(({ probabilityPercent }) => probabilityPercent === 50);
        expect(fxRolls).toEqual([firstPass, { ...firstPass, absoluteOccurrenceIndex: 1 }]);
    });
});

describe('scheduleTrackClips — MIDI output routing', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.takeLaneValue.value = null;
        mocks.automationValue.value = null;
        mocks.getCompensationDelay.mockReturnValue(0);
        mocks.projection.startOffset = 0;
        mocks.projection.velocity = null;
        mocks.projection.yeastTranspose = 0;
        mocks.evaluateAutomationValue.mockReturnValue(null);
        mocks.shouldPlayMidiEvent.mockImplementation(({ probabilityPercent }) => probabilityPercent > 0);
        mocks.projectChordPitch.mockImplementation(({ pitch }: { pitch: number }) => pitch);
        mocks.getDrumKitDefByIndex.mockReturnValue(null);
        mocks.getSynthParamsFromDevices.mockReturnValue({ waveform: 'sawtooth' });
        mocks.resolveDrumKit.mockReturnValue(null);
    });

    it('skips source track own MIDI clips when midiOutputTrackId is set and renders them on the destination track (including chained A -> B -> C and source followChordTrack)', async () => {
        const srcClip = {
            id: 'clip-src',
            trackId: 'src',
            name: 'src',
            startBeat: 0,
            endBeat: 4,
            type: 'midi' as const,
            fadeInBeats: 0,
            fadeOutBeats: 0,
            gain: 1,
            color: '#00ff00',
            locked: false,
            muted: false,
        };
        const hopClip = { ...srcClip, id: 'clip-hop', trackId: 'hop' };
        const sourceTrack = TrackDummy.create({
            id: 'src',
            kind: 'midi',
            midiOutputTrackId: 'hop',
            followChordTrack: true,
            clips: [srcClip],
        });
        const hopTrack = TrackDummy.create({
            id: 'hop',
            kind: 'midi',
            midiOutputTrackId: 'dest',
            followChordTrack: false,
            clips: [hopClip],
        });
        const destTrack = TrackDummy.create({
            id: 'dest',
            kind: 'midi',
            midiOutputTrackId: null,
            followChordTrack: false,
            devices: [{ id: 'lev-1', name: 'Levain', type: 'levain', bypassed: false, parameterValues: {} }],
            clips: [],
        });
        const allTracks = [sourceTrack, hopTrack, destTrack];
        const midi: MidiStoreState = {
            probabilitySeed: 1,
            notesByClipId: {
                'clip-src': [{ id: 'n1', pitch: 60, startBeat: 1, duration: 1, velocity: 100 }],
                'clip-hop': [{ id: 'n2', pitch: 64, startBeat: 2, duration: 1, velocity: 90 }],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        };
        mocks.projectChordPitch.mockImplementation(({ pitch }: { pitch: number }) => pitch + 5);
        const destInputNode = {} as GainNode;
        const offlineCtx = {
            sampleRate: 48_000,
            createGain: vi.fn(() => ({ gain: { value: 1 }, connect: vi.fn() })),
        } as unknown as OfflineAudioContext;
        const destEvents: PendingWorkletEvent[] = [];
        const srcEvents: PendingWorkletEvent[] = [];
        const destEntry: DeviceNodeEntry = {
            deviceId: 'lev-1',
            deviceType: 'levain',
            contributesAudio: true,
            node: {} as DeviceNodeEntry['node'],
            instrumentControls: { noteOn: vi.fn(), noteOff: vi.fn() },
            strategy: {
                kind: 'levain',
                build: vi.fn(),
                noteExpression: vi.fn(),
            } as unknown as DeviceNodeEntry['strategy'],
        };

        await scheduleTrackClips({
            offlineCtx,
            track: sourceTrack,
            midi,
            trackInputNode: {} as GainNode,
            trackGainNode: {} as GainNode,
            trackPanNode: {} as StereoPannerNode,
            destination: {} as AudioNode,
            durationSeconds: 4,
            defaultTempo: 120,
            changes: [],
            projections: {
                projectMidiEvents,
                projectPpqEndpoints,
                processYeastMidi,
                resolveTempoAtBeat: ({ defaultTempo: tempo }) => tempo,
                selectMidiEventProbability: mocks.shouldPlayMidiEvent,
                projectChordPitch: mocks.projectChordPitch,
                evaluateAutomationValue: mocks.evaluateAutomationValue,
            },
            pendingWorkletEvents: srcEvents,
            allTracks,
            deviceEntriesByTrack: new Map([
                ['src', []],
                ['dest', [destEntry]],
            ]),
        });
        expect(srcEvents).toEqual([]);
        expect(mocks.scheduleNoteOffline).not.toHaveBeenCalled();

        await scheduleTrackClips({
            offlineCtx,
            track: destTrack,
            midi,
            trackInputNode: destInputNode,
            trackGainNode: {} as GainNode,
            trackPanNode: {} as StereoPannerNode,
            destination: {} as AudioNode,
            durationSeconds: 4,
            defaultTempo: 120,
            changes: [],
            projections: {
                projectMidiEvents,
                projectPpqEndpoints,
                processYeastMidi,
                resolveTempoAtBeat: ({ defaultTempo: tempo }) => tempo,
                selectMidiEventProbability: mocks.shouldPlayMidiEvent,
                projectChordPitch: mocks.projectChordPitch,
                evaluateAutomationValue: mocks.evaluateAutomationValue,
            },
            pendingWorkletEvents: destEvents,
            allTracks,
            deviceEntriesByTrack: new Map([
                ['src', []],
                ['dest', [destEntry]],
            ]),
        });

        const ons = destEvents.filter(isPendingNoteWorkletEvent).filter((event) => event.type === 'on');
        expect(ons.map((event) => [event.pitch, event.time * 2])).toEqual([
            [65, 1],
            [64, 2],
        ]);
    });

    it('keeps channel bend from non-yeast routed source when another routed source carries yeast', async () => {
        const clipA = {
            id: 'clip-a',
            trackId: 'src-a',
            name: 'a',
            startBeat: 0,
            endBeat: 4,
            type: 'midi' as const,
            fadeInBeats: 0,
            fadeOutBeats: 0,
            gain: 1,
            color: '#00ff00',
            locked: false,
            muted: false,
        };
        const clipB = { ...clipA, id: 'clip-b', trackId: 'src-b' };
        const srcYeast = TrackDummy.create({
            id: 'src-a',
            kind: 'midi',
            midiOutputTrackId: 'dest',
            devices: [{ id: 'y-1', name: 'Yeast', type: 'yeast', bypassed: false, parameterValues: {} }],
            clips: [clipA],
        });
        const srcPlain = TrackDummy.create({
            id: 'src-b',
            kind: 'midi',
            midiOutputTrackId: 'dest',
            devices: [],
            clips: [clipB],
        });
        const dest = TrackDummy.create({
            id: 'dest',
            kind: 'midi',
            devices: [{ id: 'lev-1', name: 'Levain', type: 'levain', bypassed: false, parameterValues: {} }],
            clips: [],
        });
        const midi: MidiStoreState = {
            probabilitySeed: 1,
            notesByClipId: {
                'clip-a': [{ id: 'na', pitch: 60, startBeat: 1, duration: 1, velocity: 100 }],
                'clip-b': [{ id: 'nb', pitch: 64, startBeat: 1, duration: 1, velocity: 100 }],
            },
            ccByClipId: {},
            pitchBendByClipId: {
                'clip-a': [{ id: 'ba', value: 4096, beat: 0, channel: 0 }],
                'clip-b': [{ id: 'bb', value: 2048, beat: 0, channel: 0 }],
            },
        };
        const projectChannelBendSpy = vi.fn((_input: unknown) => []);
        const destEntry: DeviceNodeEntry = {
            deviceId: 'lev-1',
            deviceType: 'levain',
            contributesAudio: true,
            node: {} as DeviceNodeEntry['node'],
            instrumentControls: { noteOn: vi.fn(), noteOff: vi.fn() },
            strategy: {
                kind: 'levain',
                build: vi.fn(),
                noteExpression: vi.fn(),
            } as unknown as DeviceNodeEntry['strategy'],
        };
        const offlineCtx = {
            sampleRate: 48_000,
            createGain: vi.fn(() => ({ gain: { value: 1 }, connect: vi.fn() })),
        } as unknown as OfflineAudioContext;

        await scheduleTrackClips({
            offlineCtx,
            track: dest,
            midi,
            trackInputNode: {} as GainNode,
            trackGainNode: {} as GainNode,
            trackPanNode: {} as StereoPannerNode,
            destination: {} as AudioNode,
            durationSeconds: 4,
            defaultTempo: 120,
            changes: [],
            projections: {
                projectMidiEvents,
                projectPpqEndpoints,
                processYeastMidi,
                resolveTempoAtBeat: ({ defaultTempo: tempo }) => tempo,
                selectMidiEventProbability: mocks.shouldPlayMidiEvent,
                projectChordPitch: mocks.projectChordPitch,
                evaluateAutomationValue: mocks.evaluateAutomationValue,
                projectChannelBend: projectChannelBendSpy,
            },
            pendingWorkletEvents: [],
            allTracks: [srcYeast, srcPlain, dest],
            deviceEntriesByTrack: new Map([['dest', [destEntry]]]),
        });

        expect(projectChannelBendSpy).toHaveBeenCalledTimes(1);
        const passedClipIds = (
            projectChannelBendSpy.mock.calls[0]?.[0] as { clips: { clip: { id: string } }[] } | undefined
        )?.clips.map((entry) => entry.clip.id);
        expect(passedClipIds).toEqual(['clip-b']);
    });

    it('skips frozen routed source tracks and routed MIDI into disabled, muted, or frozen Toaster children', async () => {
        const makeClip = (id: string, trackId: string) => ({
            id,
            trackId,
            name: id,
            startBeat: 0,
            endBeat: 4,
            type: 'midi' as const,
            fadeInBeats: 0,
            fadeOutBeats: 0,
            gain: 1,
            color: '#00ff00',
            locked: false,
            muted: false,
        });
        const parent = TrackDummy.create({
            id: 'toaster-parent',
            kind: 'midi',
            devices: [{ id: 'toaster-1', name: 'Toaster', type: 'toaster', bypassed: false, parameterValues: {} }],
            clips: [],
        });
        const mutedChild = TrackDummy.create({
            id: 'child-muted',
            kind: 'midi',
            parentId: 'toaster-parent',
            muted: true,
            clips: [],
        });
        const disabledChild = TrackDummy.create({
            id: 'child-disabled',
            kind: 'midi',
            parentId: 'toaster-parent',
            disabled: true,
            clips: [],
        });
        const frozenChild = TrackDummy.create({
            id: 'child-frozen',
            kind: 'midi',
            parentId: 'toaster-parent',
            freezeState: { status: 'frozen', frozenBufferId: 'buf-child' },
            clips: [],
        });
        const activeChild = TrackDummy.create({
            id: 'child-active',
            kind: 'midi',
            parentId: 'toaster-parent',
            clips: [],
        });
        const frozenRoutedSource = TrackDummy.create({
            id: 'src-frozen',
            kind: 'midi',
            midiOutputTrackId: 'child-active',
            freezeState: { status: 'frozen', frozenBufferId: 'buf-src' },
            clips: [makeClip('clip-frozen-src', 'src-frozen')],
        });
        const srcToMutedChild = TrackDummy.create({
            id: 'src-to-muted',
            kind: 'midi',
            midiOutputTrackId: 'child-muted',
            clips: [makeClip('clip-to-muted', 'src-to-muted')],
        });
        const srcToDisabledChild = TrackDummy.create({
            id: 'src-to-disabled',
            kind: 'midi',
            midiOutputTrackId: 'child-disabled',
            clips: [makeClip('clip-to-disabled', 'src-to-disabled')],
        });
        const srcToFrozenChild = TrackDummy.create({
            id: 'src-to-frozen',
            kind: 'midi',
            midiOutputTrackId: 'child-frozen',
            clips: [makeClip('clip-to-frozen', 'src-to-frozen')],
        });
        const srcToActiveChild = TrackDummy.create({
            id: 'src-to-active',
            kind: 'midi',
            midiOutputTrackId: 'child-active',
            clips: [makeClip('clip-to-active', 'src-to-active')],
        });

        const midi: MidiStoreState = {
            probabilitySeed: 1,
            notesByClipId: {
                'clip-frozen-src': [{ id: 'n1', pitch: 60, startBeat: 0, duration: 1, velocity: 100 }],
                'clip-to-muted': [{ id: 'n2', pitch: 61, startBeat: 0, duration: 1, velocity: 100 }],
                'clip-to-disabled': [{ id: 'n3', pitch: 62, startBeat: 0, duration: 1, velocity: 100 }],
                'clip-to-frozen': [{ id: 'n4', pitch: 63, startBeat: 0, duration: 1, velocity: 100 }],
                'clip-to-active': [{ id: 'n5', pitch: 64, startBeat: 0, duration: 1, velocity: 100 }],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        };
        const entry = makeInstrumentEntry();
        entry.deviceId = 'toaster-1';
        entry.deviceType = 'toaster';
        const pendingWorkletEvents: PendingWorkletEvent[] = [];

        await scheduleTrackClips({
            offlineCtx: makeOfflineCtx(),
            track: parent,
            midi,
            trackInputNode: {} as GainNode,
            trackGainNode: {} as GainNode,
            trackPanNode: {} as StereoPannerNode,
            destination: {} as AudioNode,
            durationSeconds: 4,
            defaultTempo: 120,
            changes: [],
            projections: {
                projectMidiEvents,
                projectPpqEndpoints,
                processYeastMidi,
                resolveTempoAtBeat: ({ defaultTempo: tempo }) => tempo,
                selectMidiEventProbability: mocks.shouldPlayMidiEvent,
                projectChordPitch: mocks.projectChordPitch,
                evaluateAutomationValue: mocks.evaluateAutomationValue,
                projectChannelBend: vi.fn(() => []),
            },
            pendingWorkletEvents,
            allTracks: [
                parent,
                mutedChild,
                disabledChild,
                frozenChild,
                activeChild,
                frozenRoutedSource,
                srcToMutedChild,
                srcToDisabledChild,
                srcToFrozenChild,
                srcToActiveChild,
            ],
            deviceEntriesByTrack: new Map([['toaster-parent', [entry]]]),
            honorMuted: true,
        });

        const noteOns = pendingWorkletEvents.filter(isPendingNoteWorkletEvent).filter((event) => event.type === 'on');
        expect(noteOns.map((event) => event.toasterPadIndex)).toEqual([3]);
    });

    it('routes a Toaster child MIDI clip targeting its own parent to the parent Toaster once', async () => {
        const parent = TrackDummy.create({
            id: 'toaster-parent',
            kind: 'midi',
            devices: [{ id: 'toaster-1', name: 'Toaster', type: 'toaster', bypassed: false, parameterValues: {} }],
            clips: [],
        });
        const firstChild = TrackDummy.create({ id: 'toaster-first', kind: 'midi', parentId: parent.id, clips: [] });
        const routedChild = TrackDummy.create({
            id: 'toaster-routed-child',
            kind: 'midi',
            parentId: parent.id,
            midiOutputTrackId: parent.id,
            clips: [
                {
                    id: 'child-routed-clip',
                    trackId: 'toaster-routed-child',
                    name: 'routed child',
                    startBeat: 0,
                    endBeat: 4,
                    type: 'midi',
                    fadeInBeats: 0,
                    fadeOutBeats: 0,
                    gain: 1,
                    color: '#00ff00',
                    locked: false,
                    muted: false,
                },
            ],
        });
        const midi: MidiStoreState = {
            probabilitySeed: 1,
            notesByClipId: {
                'child-routed-clip': [{ id: 'n1', pitch: 36, startBeat: 1, duration: 1, velocity: 100 }],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        };
        const entry = makeInstrumentEntry();
        entry.deviceId = 'toaster-1';
        entry.deviceType = 'toaster';
        const pendingWorkletEvents: PendingWorkletEvent[] = [];

        await scheduleTrackClips({
            offlineCtx: makeOfflineCtx(),
            track: parent,
            midi,
            trackInputNode: {} as GainNode,
            trackGainNode: {} as GainNode,
            trackPanNode: {} as StereoPannerNode,
            destination: {} as AudioNode,
            durationSeconds: 4,
            defaultTempo: 120,
            changes: [],
            projections: {
                projectMidiEvents,
                projectPpqEndpoints,
                processYeastMidi,
                resolveTempoAtBeat: ({ defaultTempo: tempo }) => tempo,
                selectMidiEventProbability: mocks.shouldPlayMidiEvent,
                projectChordPitch: mocks.projectChordPitch,
                evaluateAutomationValue: mocks.evaluateAutomationValue,
            },
            pendingWorkletEvents,
            allTracks: [parent, firstChild, routedChild],
            deviceEntriesByTrack: new Map([['toaster-parent', [entry]]]),
        });

        const noteOns = pendingWorkletEvents.filter(isPendingNoteWorkletEvent).filter((event) => event.type === 'on');
        // The routed child resolves to the parent track, so the parent's own
        // Toaster dispatch resolves this pitch, not the child's sibling pad.
        expect(noteOns.map((event) => [event.toasterPadIndex, event.pitch])).toEqual([[0, 60]]);
    });

    it('processes a routed source without Yeast through destination Yeast and suppresses stored CCs', async () => {
        const routedClip = {
            id: 'clip-routed',
            trackId: 'src-plain',
            name: 'routed',
            startBeat: 0,
            endBeat: 4,
            type: 'midi' as const,
            fadeInBeats: 0,
            fadeOutBeats: 0,
            gain: 1,
            color: '#00ff00',
            locked: false,
            muted: false,
        };
        const sourceTrack = TrackDummy.create({
            id: 'src-plain',
            kind: 'midi',
            midiOutputTrackId: 'dest-yeast',
            devices: [],
            clips: [routedClip],
        });
        const destTrack = TrackDummy.create({
            id: 'dest-yeast',
            kind: 'midi',
            devices: [
                { id: 'yeast-dest', name: 'Yeast', type: 'yeast', bypassed: false, parameterValues: {} },
                { id: 'lev-1', name: 'Levain', type: 'levain', bypassed: false, parameterValues: {} },
            ],
            clips: [],
        });
        const midi: MidiStoreState = {
            probabilitySeed: 1,
            notesByClipId: {
                'clip-routed': [{ id: 'n1', pitch: 60, startBeat: 1, duration: 1, velocity: 100 }],
            },
            ccByClipId: {
                'clip-routed': [{ id: 'cc1', controller: 1, value: 90, beat: 1, channel: 0 }],
            },
            pitchBendByClipId: {},
        };
        const destEntry = makeInstrumentEntry();
        destEntry.deviceId = 'lev-1';
        destEntry.deviceType = 'levain';
        const pendingWorkletEvents: PendingWorkletEvent[] = [];
        mocks.projection.yeastTranspose = 7;

        try {
            await scheduleTrackClips({
                offlineCtx: makeOfflineCtx(),
                track: destTrack,
                midi,
                trackInputNode: {} as GainNode,
                trackGainNode: {} as GainNode,
                trackPanNode: {} as StereoPannerNode,
                destination: {} as AudioNode,
                durationSeconds: 4,
                defaultTempo: 120,
                changes: [],
                projections: {
                    projectMidiEvents,
                    projectPpqEndpoints,
                    processYeastMidi,
                    resolveTempoAtBeat: ({ defaultTempo: tempo }) => tempo,
                    selectMidiEventProbability: mocks.shouldPlayMidiEvent,
                    projectChordPitch: mocks.projectChordPitch,
                    evaluateAutomationValue: mocks.evaluateAutomationValue,
                    projectClipControllers: projectClipControllerEvents,
                    projectChannelBend: vi.fn(() => []),
                },
                pendingWorkletEvents,
                allTracks: [sourceTrack, destTrack],
                deviceEntriesByTrack: new Map([['dest-yeast', [destEntry]]]),
            });
        } finally {
            mocks.projection.yeastTranspose = 0;
        }

        expect(mocks.processYeastMidi).toHaveBeenCalledWith(expect.objectContaining({ trackId: 'dest-yeast' }));
        const noteOns = pendingWorkletEvents.filter(isPendingNoteWorkletEvent).filter((event) => event.type === 'on');
        expect(noteOns.map((event) => event.pitch)).toEqual([67]);
        expect(pendingWorkletEvents.filter(isPendingControlWorkletEvent)).toEqual([]);
    });
});
describe('scheduleTrackClips — built-in voice creation is deferred to just ahead of the start', () => {
    // At 120 bpm one beat is 0.5 s: these notes start at 0.2 s, 5 s and 30 s.
    const notes = [
        { id: 'early', pitch: 60, startBeat: 0.4, duration: 1, velocity: 100 },
        { id: 'middle', pitch: 62, startBeat: 10, duration: 1, velocity: 90 },
        { id: 'late', pitch: 64, startBeat: 60, duration: 1, velocity: 80 },
    ];

    type VoiceCase = {
        name: string;
        input: Pick<RunScheduleInput, 'trackDeviceType' | 'instrumentParameterValues'>;
        arrange: () => void;
        voice: () => ReturnType<typeof vi.fn>;
        /** Argument positions of the pitch, start time, velocity and (when the voice takes one) the duration. */
        at: { pitch: number; start: number; velocity: number; duration?: number };
    };

    const voiceCases: VoiceCase[] = [
        {
            name: 'built-in synth',
            input: {},
            arrange: () => mocks.getSynthParamsFromDevices.mockReturnValue({ waveform: 'sawtooth' }),
            voice: () => mocks.scheduleNoteOffline,
            at: { pitch: 2, start: 3, velocity: 5, duration: 4 },
        },
        {
            name: 'synthesized drum kit',
            input: { trackDeviceType: 'builtin-drum-kit', instrumentParameterValues: { kit: 0, level: 0 } },
            arrange: () => mocks.getDrumKitDefByIndex.mockReturnValue({ name: '808' }),
            voice: () => mocks.scheduleDrumKitNote,
            at: { pitch: 3, start: 4, velocity: 5 },
        },
        {
            name: 'factory drum kit',
            input: { trackDeviceType: 'builtin-drum-machine-analog', instrumentParameterValues: { kit: 1, level: 0 } },
            arrange: () => mocks.resolveDrumKit.mockReturnValue({ name: 'Acoustic' }),
            voice: () => mocks.scheduleKitNote,
            at: { pitch: 3, start: 4, velocity: 6, duration: 5 },
        },
    ];

    beforeEach(() => {
        vi.clearAllMocks();
        mocks.takeLaneValue.value = null;
        mocks.automationValue.value = null;
        mocks.getCompensationDelay.mockReturnValue(0);
        mocks.projection.startOffset = 0;
        mocks.projection.velocity = null;
        mocks.projection.yeastTranspose = 0;
        mocks.projection.yeastGenerated = [];
        mocks.getDrumKitDefByIndex.mockReturnValue(null);
        mocks.getSynthParamsFromDevices.mockReturnValue(null);
        mocks.resolveDrumKit.mockReturnValue(null);
    });

    afterEach(() => {
        mocks.getDrumKitDefByIndex.mockReturnValue(null);
        mocks.getSynthParamsFromDevices.mockReturnValue(null);
        mocks.resolveDrumKit.mockReturnValue(null);
    });

    function recordFrameCalls(): { queued: { time: number | undefined; call: () => void }[]; schedule: ScheduleCall } {
        const queued: { time: number | undefined; call: () => void }[] = [];
        return {
            queued,
            schedule: (time, call) => {
                queued.push({ time, call });
            },
        };
    }

    function startsOf(voice: ReturnType<typeof vi.fn>, position: number): number[] {
        return voice.mock.calls.map((args) => args[position] as number);
    }

    describe.each(voiceCases)('$name', ({ input, arrange, voice, at }) => {
        it('creates only the voice that starts within the first second before the render runs', async () => {
            arrange();
            const { schedule } = recordFrameCalls();

            await runSchedule({ useLegacyScheduler: true, ...input, clipEndBeat: 80, notes, scheduleFrame: schedule });

            expect(startsOf(voice(), at.start)).toEqual([0.2]);
        });

        it('queues every later voice on the half-second grid, between 1.5 s and 0.5 s ahead of its start', async () => {
            arrange();
            const { queued, schedule } = recordFrameCalls();

            await runSchedule({ useLegacyScheduler: true, ...input, clipEndBeat: 80, notes, scheduleFrame: schedule });

            const times = queued.map(({ time }) => time);
            expect(times).toEqual([3.5, 28.5]);
            for (const [index, start] of [5, 30].entries()) {
                const time = times[index]!;
                expect(time).toBeGreaterThanOrEqual(start - 1.5);
                expect(time).toBeLessThan(start - 0.5);
                expect((time - 0.5) % 1).toBe(0);
            }
        });

        it('creates each queued voice with its original start, duration, pitch and velocity when it runs', async () => {
            arrange();
            const { queued, schedule } = recordFrameCalls();

            await runSchedule({ useLegacyScheduler: true, ...input, clipEndBeat: 80, notes, scheduleFrame: schedule });
            for (const { call } of queued) {
                call();
            }

            expect(startsOf(voice(), at.start)).toEqual([0.2, 5, 30]);
            expect(startsOf(voice(), at.pitch)).toEqual([60, 62, 64]);
            expect(startsOf(voice(), at.velocity)).toEqual([100, 90, 80]);
            // A drum hit takes no duration; the others are given the note's half second, to rounding.
            const durations = at.duration === undefined ? [] : startsOf(voice(), at.duration);
            expect(durations.map((duration) => Math.round(duration * 1e6) / 1e6)).toEqual(
                at.duration === undefined ? [] : [0.5, 0.5, 0.5]
            );
        });

        it('creates every voice at once when the render has no frame scheduler', async () => {
            arrange();

            await runSchedule({ useLegacyScheduler: true, ...input, clipEndBeat: 80, notes });

            expect(startsOf(voice(), at.start)).toEqual([0.2, 5, 30]);
        });
    });
});
