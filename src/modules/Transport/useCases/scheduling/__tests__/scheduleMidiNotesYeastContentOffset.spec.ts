import { describe, it, expect, vi, beforeEach } from 'vitest';

import { type Clip, trackStore } from '#/modules/Arrangement/stores';
import { resolveClipsWithComping } from '#/modules/Arrangement/useCases';
import { ensureTrackStrip } from '#/modules/AudioEngine/useCases';
import { automationStore } from '#/modules/Automation/stores';
import {
    defaultGrooveTemplateState,
    grooveTemplateStore,
    midiStore,
    type GrooveTemplateState,
} from '#/modules/MIDI/stores';
import { projectClipMidiEvents, projectCommittedGroove } from '#/modules/MIDI/useCases';
import { toasterStore } from '#/modules/Toaster/stores';
import { processYeastMidi } from '#/modules/Yeast/useCases';

import { defaultTransportState } from '../../../models/TransportState';
import { tempoMapStore } from '../../../stores/tempoMapStore';
import { timeSignatureMapStore } from '../../../stores/timeSignatureMapStore';
import { kitSwing } from '../kitSwing';
import { liveMidiProcessor } from '../liveMidiProcessor';
import { scheduleMidiNotes } from '../scheduleMidiNotes';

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
    acceptPreparedOutputNotes: () => {},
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

const shouldPlayProbability = vi.hoisted(() => vi.fn((_input: { eventId: string }) => true));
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
        ensureTrackStrip: vi.fn(() => ({ gainNode: {}, preFaderTap: { connect: vi.fn() } })),
        getTrackStrip: vi.fn(),
        getCurrentTime: vi.fn(() => 0),
        getDrumKitByIndex: vi.fn(() => null),
        getAudioContext: vi.fn(() => ({
            sampleRate: 48000,
            createGain: vi.fn(() => ({ connect: vi.fn() })),
        })),
        scheduleFaustNote: vi.fn(),
        // Pulled in transitively by Levain's param bridge and the web-MIDI
        // message-handler bundle through the real MIDI use-case barrel below;
        // omitted members fail the file at import.
        AudioEngineToken: {},
        readAudioEngine: vi.fn(),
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
    getDrumKitDefByIndex: vi.fn(() => null),
    // Web-MIDI message-handler bundle, via the real MIDI use-case barrel.
    getSynthParamsFromDevices: vi.fn(() => ({})),
    scheduleDrumKitNote: vi.fn(),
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

function midiTrack(overrides: Record<string, unknown> = {}) {
    return {
        id: 'track-1',
        kind: 'midi',
        muted: false,
        parentId: null,
        followChordTrack: false,
        devices: [],
        clips: [],
        freezeState: { status: 'unfrozen' },
        ...overrides,
    } as never;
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
describe('scheduleMidiNotes — Yeast track with a clip content offset', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        injectedWithheldDeviceTypes.clear();
        (trackStore as { value: unknown }).value = { tracks: [] };
        (midiStore as { value: unknown }).value = null;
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
        vi.mocked(ensureTrackStrip).mockImplementation(
            () =>
                ({
                    gainNode: {},
                    preFaderTap: { connect: vi.fn() },
                    deviceNodes: [],
                }) as never
        );
        shouldPlayProbability.mockImplementation(() => true);
    });

    type ScheduledVoice = { beat: number; durationBeats: number; pitch: number };

    // 120 BPM at 48 kHz: one beat lasts half a second, so a scheduled time or
    // duration in seconds converts to beats by doubling it.
    const BEATS_PER_SECOND = 2;
    // Production grain: a 10 ms tick is 0.02 beats at 120 BPM.
    const WINDOW_BEATS = 0.02;

    async function sweepScheduledVoices(
        midiOffsetBeats: number,
        options: {
            clip?: Record<string, unknown>;
            note?: { startBeat: number; duration: number };
            sweepEndBeat?: number;
        } = {}
    ): Promise<ScheduledVoice[]> {
        const note = { startBeat: 2.5, duration: 0.5, ...options.note };
        const track = midiTrack({
            clips: [midiClip({ midiOffsetBeats, ...options.clip })],
            devices: [{ id: 'yeast-rack', type: 'yeast' }],
        });
        (trackStore as { value: unknown }).value = { tracks: [track] };
        // Clip-content beat `note.startBeat`; audible at clip start + start − midiOffsetBeats.
        (midiStore as { value: unknown }).value = {
            notesByClipId: {
                'clip-1': [{ id: 'n1', pitch: 60, startBeat: note.startBeat, duration: note.duration, velocity: 100 }],
            },
        };
        vi.mocked(scheduleNote).mockClear();
        const windowCount = Math.round((options.sweepEndBeat ?? 4) / WINDOW_BEATS);
        for (let step = 0; step < windowCount; step++) {
            const fromBeat = step * WINDOW_BEATS;
            // `accumulatedPosition` is anchored at 0, so every scheduled time is
            // the note's absolute position from the transport start and the
            // sweep reads positions, not per-window offsets.
            await scheduleMidiNotes(
                fromBeat,
                fromBeat + WINDOW_BEATS,
                0,
                new Set<string>(),
                [],
                defaultTransportState,
                120
            );
        }
        return vi.mocked(scheduleNote).mock.calls.map((call) => ({
            pitch: call[2],
            beat: call[3] * BEATS_PER_SECOND,
            durationBeats: call[4] * BEATS_PER_SECOND,
        }));
    }

    it('schedules the note at its content position when the clip has no content offset', async () => {
        // The twin projects content 2.5 to `iterationStart + 2.5 − 0` inside
        // the iteration with its full 0.5-beat duration.
        expect(await sweepScheduledVoices(0)).toEqual([{ pitch: 60, beat: 2.5, durationBeats: 0.5 }]);
    });

    it('schedules the note at its audible beat when the clip content is offset by half a beat', async () => {
        // The twin projects content 2.5 to `iterationStart + 2.5 − 0.5` = 2.
        expect(await sweepScheduledVoices(0.5)).toEqual([{ pitch: 60, beat: 2, durationBeats: 0.5 }]);
    });

    it('schedules the note at its audible beat when the clip content is offset negatively', async () => {
        // The twin projects content 2.5 to `iterationStart + 2.5 + 0.5` = 3.
        expect(await sweepScheduledVoices(-0.5)).toEqual([{ pitch: 60, beat: 3, durationBeats: 0.5 }]);
    });

    it('schedules each loop iteration at its audible beat when a looped clip is offset', async () => {
        // The twin projects content 2.5 to `iterationStart + 2.5 − 0.5` per
        // iteration: 2 and 6, each with its full duration.
        expect(
            await sweepScheduledVoices(0.5, {
                clip: { endBeat: 8, loopEnabled: true, loopLength: 4 },
                sweepEndBeat: 8,
            })
        ).toEqual([
            { pitch: 60, beat: 2, durationBeats: 0.5 },
            { pitch: 60, beat: 6, durationBeats: 0.5 },
        ]);
    });

    it('clamps content displaced before the clip head to the clip start', async () => {
        // Content 0.25 with offset 0.5 is audible at −0.25. The twin's
        // non-looped segment clamps the start to the clip start and truncates
        // at the original end beat: [0, 0.25].
        expect(await sweepScheduledVoices(0.5, { note: { startBeat: 0.25, duration: 0.5 } })).toEqual([
            { pitch: 60, beat: 0, durationBeats: 0.25 },
        ]);
    });

    it('re-anchors looped content displaced before an iteration head and strikes its overflow on the pass head', async () => {
        // Content 0.25 with offset 0.5 is audible at −0.25 inside each loop
        // iteration. Clamping it to the iteration heads owns the note at [0, 4]
        // and loses it at every seam; a looped pass instead re-anchors a start
        // before its head by the loop length, to `iterationStart + 3.75`, ends
        // the note at the pass end, and hands the rack the 0.25 beats past it
        // as their own note on the head of the same pass, as the synth route
        // sounds them.
        expect(
            await sweepScheduledVoices(0.5, {
                clip: { endBeat: 8, loopEnabled: true, loopLength: 4 },
                note: { startBeat: 0.25, duration: 0.5 },
                sweepEndBeat: 8,
            })
        ).toEqual([
            { pitch: 60, beat: 0, durationBeats: 0.25 },
            { pitch: 60, beat: 3.75, durationBeats: 0.25 },
            { pitch: 60, beat: 4, durationBeats: 0.25 },
            { pitch: 60, beat: 7.75, durationBeats: 0.25 },
        ]);
    });
});

// #4657 finding — the looped phase index admitted only raw starts already
// before the iteration head, so a production-legal clip groove (1/8
// subdivision, slot timingOffset −0.5, full amount ⇒ −0.25 beats) could pull a
// note whose raw relative start sits just after the head across it: the twin
// re-anchors the displaced start to a late phase, but the selector never
// handed it the note. These cases run the real committed-groove projection
// against the real `grooveTemplateStore` — an identity groove stub is what let
// the class escape.
describe('scheduleMidiNotes — Yeast track with a committed clip groove displacing across an iteration head', () => {
    const BEATS_PER_SECOND = 2;
    const WINDOW_BEATS = 0.02;

    type ScheduledVoice = { beat: number; durationBeats: number; pitch: number };

    function clipGrooveState(slot: { index: number; timingOffset: number }): GrooveTemplateState {
        return {
            templates: [
                {
                    id: 'groove-head-crossing',
                    name: 'Head crossing',
                    schemaVersion: 1,
                    subdivision: '1/8',
                    slots: [{ ...slot, dynamicsOffset: 0 }],
                    provenance: { type: 'user', sourceId: 'spec' },
                },
            ],
            assignments: [
                { consumerType: 'clip', consumerId: 'clip-1', templateId: 'groove-head-crossing', amount: 1 },
            ],
        };
    }

    async function sweepScheduledVoices(options: {
        clip: Record<string, unknown>;
        note: { startBeat: number; duration: number };
        grooveState: GrooveTemplateState;
        sweepEndBeat?: number;
    }): Promise<ScheduledVoice[]> {
        grooveTemplateStore.set(options.grooveState);
        const track = midiTrack({
            clips: [midiClip(options.clip)],
            devices: [{ id: 'yeast-rack', type: 'yeast' }],
        });
        (trackStore as { value: unknown }).value = { tracks: [track] };
        (midiStore as { value: unknown }).value = {
            notesByClipId: {
                'clip-1': [
                    {
                        id: 'n1',
                        pitch: 60,
                        startBeat: options.note.startBeat,
                        duration: options.note.duration,
                        velocity: 100,
                    },
                ],
            },
        };
        vi.mocked(scheduleNote).mockClear();
        const windowCount = Math.round((options.sweepEndBeat ?? 8) / WINDOW_BEATS);
        for (let step = 0; step < windowCount; step++) {
            const fromBeat = step * WINDOW_BEATS;
            // `accumulatedPosition` is anchored at 0, so every scheduled time is
            // the note's absolute position from the transport start.
            await scheduleMidiNotes(
                fromBeat,
                fromBeat + WINDOW_BEATS,
                0,
                new Set<string>(),
                [],
                defaultTransportState,
                120
            );
        }
        return vi.mocked(scheduleNote).mock.calls.map((call) => ({
            pitch: call[2],
            beat: call[3] * BEATS_PER_SECOND,
            durationBeats: call[4] * BEATS_PER_SECOND,
        }));
    }

    beforeEach(() => {
        vi.clearAllMocks();
        injectedWithheldDeviceTypes.clear();
        (trackStore as { value: unknown }).value = { tracks: [] };
        midiStoreView.value = null;
        (automationStore as { value: unknown }).value = null;
        (tempoMapStore as { value: unknown }).value = { changes: [] };
        (timeSignatureMapStore as { value: unknown }).value = { changes: [] };
        grooveTemplateStore.set(defaultGrooveTemplateState);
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
        vi.mocked(ensureTrackStrip).mockImplementation(
            () =>
                ({
                    gainNode: {},
                    preFaderTap: { connect: vi.fn() },
                    deviceNodes: [],
                }) as never
        );
        shouldPlayProbability.mockImplementation(() => true);
        // The barrel mock defaults to the real projection; describe above
        // replaces it with an identity stub, so each test re-points it here.
        const grooveProjection = realCommittedGrooveProjection.projectCommittedGroove;
        if (!grooveProjection) {
            throw new Error('the committed-groove projection was not captured from the MIDI use-cases barrel');
        }
        vi.mocked(projectCommittedGroove).mockImplementation((input) => grooveProjection(input));
    });

    it('schedules a groove-displaced start that crosses the iteration head at the wrapped position per pass', async () => {
        // Slot-0 timingOffset −0.5 at full amount on a 1/8 grid displaces the
        // note at 1/32 by −0.25 beats, across every iteration head (grooved
        // relative start −0.21875). Each pass re-anchors it to
        // `iterationStart + 3.78125`, ends it at the pass end, and strikes the
        // remaining 0.28125 beats on the pass head; the phase index must admit
        // the note so the windows owning both positions select it.
        expect(
            await sweepScheduledVoices({
                clip: { endBeat: 8, loopEnabled: true, loopLength: 4 },
                note: { startBeat: 1 / 32, duration: 0.5 },
                grooveState: clipGrooveState({ index: 0, timingOffset: -0.5 }),
            })
        ).toEqual([
            { pitch: 60, beat: 0, durationBeats: 0.28125 },
            { pitch: 60, beat: 3.78125, durationBeats: 0.21875 },
            { pitch: 60, beat: 4, durationBeats: 0.28125 },
            { pitch: 60, beat: 7.78125, durationBeats: 0.21875 },
        ]);
    });

    it('delivers each release of a groove-crossing note to the window that owns it', async () => {
        // Slot-0 timingOffset −0.4 at full amount on a 1/8 grid displaces the
        // note at 0.02 by −0.2 beats, across every iteration head (grooved
        // relative start −0.18); each pass re-anchors it to
        // `iterationStart + 3.82`, releases it on the pass end, and strikes
        // the beat it has left on the pass head, released one beat in. Every
        // release is owned by a window no note-on of its pass shares, so each
        // must reach the rack from the window holding it, or the note-on
        // sounds and its note-off never arrives.
        await sweepScheduledVoices({
            clip: { endBeat: 8, loopEnabled: true, loopLength: 4 },
            note: { startBeat: 0.02, duration: 1.18 },
            grooveState: clipGrooveState({ index: 0, timingOffset: -0.4 }),
        });
        const yeastEvents = vi
            .mocked(processYeastMidi)
            .mock.calls.flatMap((call) => call[0].events)
            .map((event) => ({ type: event.kind.type, beat: event.timePpq, instance: event.noteInstanceId }));
        const passNote = (pass: number) => `live-yeast:track-1:clip-1:${pass}:n1`;
        const passHeadTail = (pass: number) => `${passNote(pass)}:pass-head`;
        expect(yeastEvents).toEqual([
            { type: 'noteOn', beat: expect.closeTo(0, 6), instance: passHeadTail(0) },
            { type: 'noteOff', beat: expect.closeTo(1, 6), instance: passHeadTail(0) },
            { type: 'noteOn', beat: expect.closeTo(3.82, 6), instance: passNote(0) },
            { type: 'noteOff', beat: expect.closeTo(4, 6), instance: passNote(0) },
            { type: 'noteOn', beat: expect.closeTo(4, 6), instance: passHeadTail(1) },
            { type: 'noteOff', beat: expect.closeTo(5, 6), instance: passHeadTail(1) },
            { type: 'noteOn', beat: expect.closeTo(7.82, 6), instance: passNote(1) },
            // The second pass ends on the clip end (8), so the window closing there owns its release, as the bounce posts it.
            { type: 'noteOff', beat: expect.closeTo(8, 6), instance: passNote(1) },
        ]);
    });

    it('keeps the mirrored crossing selected: a raw-negative start the groove pushes past the head sounds inside its iteration', async () => {
        // Slot-1 timingOffset +0.5 at full amount displaces the note at 0.375 by
        // +0.25 beats. Its raw relative start is −0.125 (the phase index holds
        // it wrapped at 3.875), but the groove lands it at +0.125 inside each
        // iteration — the head is covered from both sides of the raw position.
        expect(
            await sweepScheduledVoices({
                clip: { midiOffsetBeats: 0.5, endBeat: 8, loopEnabled: true, loopLength: 4 },
                note: { startBeat: 0.375, duration: 0.5 },
                grooveState: clipGrooveState({ index: 1, timingOffset: 0.5 }),
            })
        ).toEqual([
            { pitch: 60, beat: 0.125, durationBeats: 0.5 },
            { pitch: 60, beat: 4.125, durationBeats: 0.5 },
        ]);
    });
});
