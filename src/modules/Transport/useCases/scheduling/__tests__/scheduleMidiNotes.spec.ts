import { describe, it, expect, vi, beforeEach } from 'vitest';

import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { type Clip, takeLaneStore, type TakeLaneStoreState, trackStore } from '#/modules/Arrangement/stores';
import { resolveClipsWithComping, getSynthParamsForTrack } from '#/modules/Arrangement/useCases';
import {
    applyNoteExpression,
    ensureTrackStrip,
    getCompensationDelay,
    getCurrentTime,
    getDrumKitByIndex,
    scheduleFaustNote,
} from '#/modules/AudioEngine/useCases';
import { automationStore } from '#/modules/Automation/stores';
import { getAutomationValueAtBeat } from '#/modules/Automation/useCases';
import { midiStore, type MidiStoreState } from '#/modules/MIDI/stores';
import {
    getChordAtBeat,
    projectClipControllerEvents,
    projectClipControllerRestore,
    projectClipMidiEvents,
    projectCommittedGroove,
    shouldPlayMidiEvent,
    transposeForChordTrack,
} from '#/modules/MIDI/useCases';
import { isFaustInstrumentModule, registerFaustDSP } from '#/modules/PluginHost/useCases';
import { getDrumKitDefByIndex, scheduleDrumKitNote, scheduleKitNote, scheduleNote } from '#/modules/Synth/useCases';
import { processYeastMidi } from '#/modules/Yeast/useCases';
import { dbToGain } from '#/utils/audioLevelLaw';
import { resolveLoopAnchoredStartBeat } from '#/utils/clipLoopOrigin';

import { defaultTransportState } from '../../../models/TransportState';
import {
    forgetStoredControllerEngagements,
    hasStoredControllersTrackMuteWithheld,
    noteStoredControllerPost,
    takeStoredControllerEngagements,
} from '../../../services/storedControllerEngagement';
import { tempoMapStore } from '../../../stores/tempoMapStore';
import { timeSignatureMapStore } from '../../../stores/timeSignatureMapStore';
import { disposePlayheadScheduler } from '../../playheadScheduler/disposePlayheadScheduler';
import { schedulerSession } from '../../playheadScheduler/schedulerSession';
import { forgetHeldNoteExpression } from '../forgetHeldNoteExpression';
import { liveMidiProcessor } from '../liveMidiProcessor';
import { prepareInitialMidiWindow } from '../prepareInitialMidiWindow';
import { releaseStoredControllers } from '../releaseStoredControllers';
import { scheduleFrozenTrack } from '../scheduleFrozenTrack';
import { scheduleMidiNotes } from '../scheduleMidiNotes';

import type { SchedulerCancellation } from '../schedulerCancellation';

type MidiNote = MidiStoreState['notesByClipId'][string][number];

registerDeviceEnginePorts();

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

/**
 * The engine barrel's own projection of a note's expression curves, loaded on its
 * own so the double below can keep the rest of the barrel doubled.
 */
const realNoteExpression = vi.hoisted(async () => {
    const start = await vi.importActual<Pick<typeof import('#/modules/AudioEngine/useCases'), 'startNoteExpression'>>(
        '#/modules/AudioEngine/useCases/noteExpression/startNoteExpression'
    );
    const advance = await vi.importActual<
        Pick<typeof import('#/modules/AudioEngine/useCases'), 'advanceNoteExpression'>
    >('#/modules/AudioEngine/useCases/noteExpression/advanceNoteExpression');
    const relocate = await vi.importActual<
        Pick<typeof import('#/modules/AudioEngine/useCases'), 'relocateNoteExpression'>
    >('#/modules/AudioEngine/useCases/noteExpression/relocateNoteExpression');
    return {
        startNoteExpression: start.startNoteExpression,
        advanceNoteExpression: advance.advanceNoteExpression,
        relocateNoteExpression: relocate.relocateNoteExpression,
    };
});
const shouldPlayProbability = vi.hoisted(() =>
    vi.fn((_input: Parameters<typeof import('#/modules/MIDI/useCases').shouldPlayMidiEvent>[0]) => true)
);
const registerScheduledSourceMock = vi.hoisted(() => vi.fn<(node: AudioScheduledSourceNode) => void>());
/** What the engine double answers with: the context's sample rate and each track strip's device nodes. */
const engineStub = vi.hoisted(() => ({
    sampleRate: 48_000,
    nodesFor: (_trackId: string): unknown[] => [],
}));

vi.mock('#/modules/Arrangement/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/stores')>()),
    trackStore: { value: { tracks: [] }, subscribe: () => () => undefined },
    // Read at module scope by the MIDI barrel's device-write wiring, which the
    // tests that load the real projections past the barrel double evaluate.
    persistDeviceParam: vi.fn(),
    resolveEligibleDeviceWriteTarget: vi.fn(),
}));
vi.mock('#/modules/MIDI/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/MIDI/stores')>()),
    midiStore: { value: null, subscribe: () => () => undefined },
}));
vi.mock('#/modules/Automation/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Automation/stores')>()),
    automationStore: { value: null, subscribe: () => () => undefined },
}));
vi.mock('#/modules/Automation/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Automation/useCases')>()),
    getAutomationValueAtBeat: vi.fn(() => null),
    isRecordingAutomation: vi.fn(() => false),
}));
vi.mock('#/modules/Toaster/stores', () => ({ toasterStore: { value: null } }));
vi.mock('../../../stores/tempoMapStore', () => ({
    tempoMapStore: { value: { changes: [] } },
}));
vi.mock('../../../stores/timeSignatureMapStore', () => ({
    timeSignatureMapStore: { value: { changes: [] } },
}));
vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/useCases')>()),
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
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    applyNoteExpression: vi.fn(),
    // The real projection: what a curve becomes is the contract under test here,
    // with only the engine surface around it doubled.
    startNoteExpression: (await realNoteExpression).startNoteExpression,
    advanceNoteExpression: (await realNoteExpression).advanceNoteExpression,
    relocateNoteExpression: (await realNoteExpression).relocateNoteExpression,
    registerScheduledSource: registerScheduledSourceMock,
    // The one definition of the MPE member default, as the production barrel
    // exports it (audit MD-8).
    getDefaultBendRangeSemitones: () => 48,
    getNoteExpressionDimensions: () => [],
    getCompensationDelay: vi.fn(() => 0),
    ensureTrackStrip: vi.fn(() => ({ gainNode: {}, preFaderTap: { connect: vi.fn() } })),
    getTrackStrip: vi.fn((trackId: string) => ({ deviceNodes: engineStub.nodesFor(trackId) })),
    // Read at module scope by the MIDI barrel's live-input wiring, which the tests
    // that load the real projections past the barrel double evaluate.
    startFaustNote: vi.fn(),
    takesCarriedNativeNotes: vi.fn(() => false),
    writeNativeBuiltinParameters: vi.fn(),
    isDeviceCarriedByNativeSession: vi.fn(() => false),
    sendNativeLiveMidiControl: vi.fn(() => Promise.resolve(true)),
    sendNativeLiveMidiNote: vi.fn(() => Promise.resolve(true)),
    getCurrentTime: vi.fn(() => 0),
    getDrumKitByIndex: vi.fn(() => null),
    getAudioContext: vi.fn(() => ({
        sampleRate: engineStub.sampleRate,
        createGain: vi.fn(() => ({ connect: vi.fn() })),
    })),
    scheduleFaustNote: vi.fn(),
}));
vi.mock('#/modules/Synth/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Synth/useCases')>()),
    getDrumKitDefByIndex: vi.fn(() => null),
    scheduleDrumKitNote: vi.fn(),
    scheduleKitNote: vi.fn(),
    scheduleNote: vi.fn(),
}));
vi.mock('#/modules/Yeast/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Yeast/useCases')>()),
    processYeastMidi: vi.fn(),
    getYeastSchedulingLookahead: vi.fn(() => ({ earlyBeats: 0, lateBeats: 0 })),
}));
vi.mock('#/modules/MIDI/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/MIDI/useCases')>()),
    getChordAtBeat: vi.fn(),
    projectChannelBend: () => [],
    projectClipControllerEvents: vi.fn(),
    projectClipControllerRestore: vi.fn(),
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

/**
 * The real MIDI projections, behind this file's barrel double. Loaded here, at
 * collection, so the cost of evaluating the real barrel never lands inside a case's
 * own time limit.
 */
const realMidiUseCases = await vi.importActual<typeof import('#/modules/MIDI/useCases')>('#/modules/MIDI/useCases');

function midiTrack(overrides: Record<string, unknown> = {}) {
    return {
        id: 'track-1',
        kind: 'midi',
        muted: false,
        parentId: null,
        followChordTrack: false,
        devices: [],
        clips: [],
        sends: [],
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

/**
 * Registered through the real `registerFaustDSP`, not a stubbed lookup: the
 * `isInstrument` flag these fixtures carry is the same record
 * `createFaustStrategy` reads to decide `FaustDeviceStrategy.acceptsNotes`.
 * A hand-written fake registry here would let live and offline "agree" about a
 * module state neither one could actually be in.
 */
const PASSTHROUGH_DSP = 'process = _,_;';
const FAUST_INSTRUMENT_TYPE = registerFaustDSP('Synth', PASSTHROUGH_DSP, [], true).id;
const FAUST_EFFECT_TYPE = registerFaustDSP('Parity Fixture Reverb', PASSTHROUGH_DSP, [], false).id;

/** The production 808 definition, so a drum device on a chain has a real kit to voice. */
const { getDrumKitDefByIndex: productionDrumKitDefByIndex } =
    await vi.importActual<typeof import('#/modules/Synth/useCases')>('#/modules/Synth/useCases');
const KIT_808_DEF = productionDrumKitDefByIndex(0);

describe('scheduleMidiNotes', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        forgetStoredControllerEngagements();
        forgetHeldNoteExpression();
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
            input.events.map((event) => {
                let startBeat = input.iterationStartBeat + event.startBeat - input.midiOffsetBeats;
                if (input.eventsAreAbsolute) {
                    startBeat = event.startBeat;
                }
                return { ...event, startBeat };
            })
        );
        // The projection has its own spec (loops, offsets, carry); here it only
        // places a plain clip's rows the way a note at that content beat is placed,
        // inside the window this tick owns.
        vi.mocked(projectClipControllerEvents).mockImplementation(({ controlChanges, clip, fromBeat, toBeat }) =>
            controlChanges
                .map((row) => ({
                    ...row,
                    beat: clip.startBeat + row.beat - (clip.midiOffsetBeats ?? 0),
                    closesClip: false,
                }))
                .filter((row) => row.beat >= fromBeat && row.beat < toBeat)
        );
        vi.mocked(processYeastMidi).mockImplementation((input) => Promise.resolve([...input.events]));
        vi.mocked(projectCommittedGroove).mockImplementation(({ events }) => events);
        engineStub.sampleRate = 48_000;
        engineStub.nodesFor = () => [];
        vi.mocked(ensureTrackStrip).mockImplementation(
            (trackId) =>
                ({
                    gainNode: {},
                    preFaderTap: { connect: vi.fn() },
                    deviceNodes: engineStub.nodesFor(trackId),
                }) as never
        );
        shouldPlayProbability.mockImplementation(() => true);
        vi.mocked(getCurrentTime).mockReturnValue(0);
        vi.mocked(getCompensationDelay).mockReturnValue(0);
    });

    it('schedules a frozen MIDI track once per playback session, not on every tick', async () => {
        const track = midiTrack({
            clips: [midiClip()],
            freezeState: { status: 'frozen', frozenBufferId: 'frozen-buffer-1' },
        });
        (trackStore as { value: unknown }).value = { tracks: [track] };
        (midiStore as { value: unknown }).value = { notesByClipId: {} };

        // Two consecutive scheduler ticks over the same frozen track. The whole
        // frozen buffer is scheduled in one shot, so the second tick must not
        // layer another copy (the audio path dedups via scheduledFrozenTracks).
        const scheduledFrozenTracks = new Set<string>();
        await scheduleMidiNotes(0, 4, 0, scheduledFrozenTracks, [], defaultTransportState, 120);
        await scheduleMidiNotes(0.2, 4.2, 0.2, scheduledFrozenTracks, [], defaultTransportState, 120);

        expect(vi.mocked(scheduleFrozenTrack)).toHaveBeenCalledTimes(1);
    });

    // Regression (PR #514 review): the dedup Set was keyed by track.id only, so
    // an unfreeze → refreeze within one session (new frozenBufferId, same id)
    // kept the old dedup entry and the refrozen track stayed silent until the
    // next session. The key must include the buffer id so a refreeze reschedules.
    it('reschedules a frozen MIDI track after an unfreeze → refreeze with a new buffer within the session', async () => {
        (midiStore as { value: unknown }).value = { notesByClipId: {} };
        const scheduledFrozenTracks = new Set<string>();

        const frozenV1 = midiTrack({
            clips: [midiClip()],
            freezeState: { status: 'frozen', frozenBufferId: 'frozen-buffer-1' },
        });
        (trackStore as { value: unknown }).value = { tracks: [frozenV1] };
        await scheduleMidiNotes(0, 4, 0, scheduledFrozenTracks, [], defaultTransportState, 120);
        // Next tick, same buffer: still deduped.
        await scheduleMidiNotes(0.2, 4.2, 0.2, scheduledFrozenTracks, [], defaultTransportState, 120);
        expect(vi.mocked(scheduleFrozenTrack)).toHaveBeenCalledTimes(1);

        // Refreeze mid-session: same track.id, new frozen render. The dedup
        // entry for buffer 1 must not suppress scheduling buffer 2.
        const frozenV2 = midiTrack({
            clips: [midiClip()],
            freezeState: { status: 'frozen', frozenBufferId: 'frozen-buffer-2' },
        });
        (trackStore as { value: unknown }).value = { tracks: [frozenV2] };
        await scheduleMidiNotes(0.4, 4.4, 0.4, scheduledFrozenTracks, [], defaultTransportState, 120);

        expect(vi.mocked(scheduleFrozenTrack)).toHaveBeenCalledTimes(2);
        expect(scheduledFrozenTracks.has('track-1:frozen-buffer-1')).toBe(true);
        expect(scheduledFrozenTracks.has('track-1:frozen-buffer-2')).toBe(true);
    });

    // #4784 review — nothing observed the frozen path's fifth argument, so the
    // wiring `floorsToWindowStart ? fromBeat : null` could silently collapse to
    // either side: a wrap emission must pass the window's first beat (the floor
    // holds the whole-arrangement buffer until it is due), and a steady-state
    // emission must pass null (a late join starts immediately with due
    // content).
    it('passes the window start to the frozen path on a wrap emission and null on a steady-state one', async () => {
        const track = midiTrack({
            clips: [midiClip()],
            freezeState: { status: 'frozen', frozenBufferId: 'frozen-buffer-1' },
        });
        (trackStore as { value: unknown }).value = { tracks: [track] };
        (midiStore as { value: unknown }).value = { notesByClipId: {} };

        // Wrap emission: the window opens at loopStart while the playhead
        // stands negative-phase before it — the seam handover shape.
        await scheduleMidiNotes(
            4,
            12,
            3.8,
            new Set<string>(),
            [],
            { ...defaultTransportState, isLooping: true, loopStart: 4, loopEnd: 12 },
            120
        );
        expect(vi.mocked(scheduleFrozenTrack).mock.calls[0]?.[4]).toBe(4);

        // Steady-state emission: the window opens one look-ahead ahead of the
        // playhead, so the frozen buffer must not be floored.
        await scheduleMidiNotes(7.9, 8, 6, new Set<string>(), [], defaultTransportState, 120);
        expect(vi.mocked(scheduleFrozenTrack).mock.calls[1]?.[4]).toBeNull();
    });

    // A frozen MIDI track first becoming schedulable mid-handover (a frozen
    // buffer whose cache lookup lands on a seam tick) must floor like the
    // clip twin: the playhead sits below loopStart while a seam is pending,
    // so an unfloored join would sound pre-loop content under the dying pass.
    it('passes the window start to the frozen path when the track first becomes schedulable mid-handover', async () => {
        const track = midiTrack({
            clips: [midiClip()],
            freezeState: { status: 'frozen', frozenBufferId: 'frozen-buffer-1' },
        });
        (trackStore as { value: unknown }).value = { tracks: [track] };
        (midiStore as { value: unknown }).value = { notesByClipId: {} };

        const previousPendingSeam = schedulerSession.pendingSeam;
        schedulerSession.pendingSeam = {
            seamAudioTime: 10.1,
            destinationBeat: 4,
            anchorAudioTime: 10,
            anchorPosition: 11.9,
        };
        try {
            await scheduleMidiNotes(
                4.05,
                12,
                3.8,
                new Set<string>(),
                [],
                { ...defaultTransportState, isLooping: true, loopStart: 4, loopEnd: 12 },
                120
            );
        } finally {
            schedulerSession.pendingSeam = previousPendingSeam;
        }

        expect(vi.mocked(scheduleFrozenTrack).mock.calls[0]?.[4]).toBe(4.05);
    });

    // audit MD-6 — the built-in synth voice is a bare oscillator written into
    // the strip. Its handle used to be discarded, so neither transport stop nor
    // a panic could silence it before its programmed stop time.
    it('registers a scheduled built-in synth voice so a stop or panic can silence it', async () => {
        const voice = { stop: vi.fn() } as unknown as OscillatorNode & { _env: GainNode };
        vi.mocked(scheduleNote).mockReturnValueOnce(voice);
        const track = midiTrack({ clips: [midiClip()] });
        (trackStore as { value: unknown }).value = { tracks: [track] };
        (midiStore as { value: unknown }).value = {
            notesByClipId: { 'clip-1': [{ id: 'n1', pitch: 60, startBeat: 0.25, duration: 0.25, velocity: 100 }] },
        };

        await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

        expect(scheduleNote).toHaveBeenCalledTimes(1);
        expect(registerScheduledSourceMock).toHaveBeenCalledExactlyOnceWith(voice);
    });

    // audit MD-8, review round 1 — MD-8 made the live path RPN-aware and left
    // playback pinned at the MPE default. Declare ±12, record a bend, play it
    // back: live sounded +6 semitones, playback +24. The note now carries the
    // range it was performed under and both scheduled sites read it.
    describe('recorded pitch-bend depth (live↔playback parity)', () => {
        function bentNote(overrides: Record<string, unknown>) {
            return {
                id: 'n1',
                pitch: 60,
                startBeat: 0.25,
                duration: 0.25,
                velocity: 100,
                // Half-scale bend: +4096 of 8192.
                pitchBend: 4096,
                ...overrides,
            };
        }

        function scheduleBentNote(note: Record<string, unknown>, devices?: unknown[]) {
            const track = midiTrack({ clips: [midiClip()], ...(devices ? { devices } : {}) });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = { notesByClipId: { 'clip-1': [note] } };
        }

        it('plays a built-in synth bend at the range it was recorded under', async () => {
            scheduleBentNote(bentNote({ pitchBendRangeSemitones: 12 }));

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            // scheduleNote(ctx, dest, pitch, time, duration, velocity, params, mpe, gain)
            const mpe = vi.mocked(scheduleNote).mock.calls[0]?.[7];
            expect(mpe?.pitchBend).toBe(4096);
            expect(mpe?.pitchBendRangeSemitones).toBe(12);
        });

        it('sounds that bend at the depth performed, not four times deeper', async () => {
            scheduleBentNote(bentNote({ pitchBendRangeSemitones: 12 }));

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            const mpe = vi.mocked(scheduleNote).mock.calls[0]?.[7];
            const soundedSemitones = ((mpe?.pitchBend ?? 0) / 8192) * (mpe?.pitchBendRangeSemitones ?? 0);
            // Half-scale bend at ±12 st. Re-interpreted at the MPE default it
            // would be +24 — the divergence this closes.
            expect(soundedSemitones).toBeCloseTo(6, 10);
        });

        it('omits the range entirely for a note that carries expression but never bent', async () => {
            // A range on a note with no bend describes nothing and the synth
            // never reads it. Emitting it would make every exact-shape
            // assertion downstream pin a fallback instead of a decision.
            scheduleBentNote({ id: 'n1', pitch: 60, startBeat: 0.25, duration: 0.25, velocity: 100, pressure: 64 });

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            const mpe = vi.mocked(scheduleNote).mock.calls[0]?.[7];
            expect(mpe?.pressure).toBe(64);
            expect(mpe).not.toHaveProperty('pitchBendRangeSemitones');
        });

        it('falls back to the MPE default for a note recorded before the range was captured', async () => {
            // Existing recordings carry no range and were performed at ±48.
            scheduleBentNote(bentNote({}));

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(vi.mocked(scheduleNote).mock.calls[0]?.[7]?.pitchBendRangeSemitones).toBe(48);
        });

        it('passes the recorded range to the worklet-synth expression surface', async () => {
            scheduleBentNote(bentNote({ pitchBendRangeSemitones: 12 }), [{ id: 'ferm-1', type: 'fermenter' }]);
            vi.mocked(ensureTrackStrip).mockReturnValue({
                gainNode: {},
                preFaderTap: { connect: vi.fn() },
                deviceNodes: [
                    {
                        deviceId: 'ferm-1',
                        type: 'fermenter',
                        fermenterControls: { ready: true, noteOn: vi.fn(), noteOff: vi.fn() },
                    },
                ],
            } as never);

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(applyNoteExpression).toHaveBeenCalledWith(expect.objectContaining({ bendRangeSemitones: 12 }));
        });

        it('defaults the worklet-synth range for a note with no recorded range', async () => {
            scheduleBentNote(bentNote({}), [{ id: 'ferm-1', type: 'fermenter' }]);
            vi.mocked(ensureTrackStrip).mockReturnValue({
                gainNode: {},
                preFaderTap: { connect: vi.fn() },
                deviceNodes: [
                    {
                        deviceId: 'ferm-1',
                        type: 'fermenter',
                        fermenterControls: { ready: true, noteOn: vi.fn(), noteOff: vi.fn() },
                    },
                ],
            } as never);

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(applyNoteExpression).toHaveBeenCalledWith(expect.objectContaining({ bendRangeSemitones: 48 }));
        });
    });

    // Crumbs' catalog id carries the `builtin-` prefix, so it was absent from
    // the worklet-synth table and a Crumbs track fell through to the fallback
    // sawtooth here — while the offline render, once Crumbs became renderable,
    // voiced the real sampler. Live and the export have to reach the same
    // engine, and the fallback substituting for a sampler is the "plausible
    // wrong instrument" failure, not a graceful degradation.
    it('routes a Crumbs track to its sampler rather than the fallback synth', async () => {
        const noteOn = vi.fn();
        const noteOff = vi.fn();
        const track = midiTrack({
            clips: [midiClip()],
            devices: [{ id: 'crumbs-1', type: 'builtin-crumbs' }],
        });
        (trackStore as { value: unknown }).value = { tracks: [track] };
        (midiStore as { value: unknown }).value = {
            notesByClipId: {
                'clip-1': [{ id: 'n1', pitch: 62, startBeat: 0.25, duration: 0.5, velocity: 96 }],
            },
        };
        vi.mocked(ensureTrackStrip).mockReturnValue({
            gainNode: {},
            preFaderTap: { connect: vi.fn() },
            deviceNodes: [
                {
                    deviceId: 'crumbs-1',
                    type: 'builtin-crumbs',
                    crumbsControls: { ready: true, noteOn, noteOff },
                },
            ],
        } as never);

        await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

        expect(scheduleNote).not.toHaveBeenCalled();
        // Every slot, not just pitch and velocity. Crumbs' node was written
        // against Toaster's pad order at first — `(pad, velocity, midiNote?,
        // sampleFrame?)` — which put this call's `sampleFrame` in a slot Crumbs
        // discards and its channel in `sampleFrame`, voicing every note at
        // frame 0. All four slots are `number`, so only asserting the values
        // catches it. At 120 bpm / 48 kHz, beat 0.25 is frame 6000 and the note
        // ends half a beat later at 18000.
        expect(noteOn.mock.calls[0]).toEqual([62, 96, 6000, 0]);
        expect(noteOff.mock.calls[0]).toEqual([62, 18000, 0]);
    });

    describe('a device the build withholds', () => {
        beforeEach(() => {
            injectedWithheldDeviceTypes.add('grand-boule');
        });

        function givenNoteOnTrack(deviceType: string) {
            const track = midiTrack({ clips: [midiClip()], devices: [{ id: 'd-1', type: deviceType }] });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: {
                    'clip-1': [{ id: 'n1', pitch: 64, startBeat: 0.5, duration: 0.5, velocity: 100 }],
                },
            };
        }

        it('routes the notes nowhere rather than onto the fallback synth', async () => {
            // `grand-boule` is a worklet synth in this scheduler's own table, so
            // without the admission question its notes land in the terminal
            // `else` and are voiced on the builtin sawtooth.
            givenNoteOnTrack('grand-boule');

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(scheduleNote).not.toHaveBeenCalled();
            // The fallback's parameters are not even fetched: the substitution
            // is refused before it is configured, not after.
            expect(getSynthParamsForTrack).not.toHaveBeenCalled();
        });

        it('leaves a device missing for an environment reason on its fallback', async () => {
            // The control, and the reason admission is asked rather than
            // `deviceNodes` inspected. Fermenter is admitted; its node is absent
            // here the way a failed worklet construction leaves it absent. That
            // device was supposed to work and the user can fix it, so its
            // long-standing fallback behaviour must survive this change.
            givenNoteOnTrack('fermenter');

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(vi.mocked(scheduleNote).mock.calls[0]?.[2]).toBe(64);
        });

        // A rack can hold more than one note-capable device, and the dispatch
        // tries exactly one of them: the first of its category, with no
        // fall-through to a second. These two pin the lookup to that same
        // choice. Read them as a pair — the only difference between them is
        // rack order, and the answers are opposite, which is what proves the
        // lookup is reading the order rather than the set.
        it('keeps the fallback when an admitted instrument sits ahead of a withheld one', async () => {
            // `fermenter` is admitted and is what the dispatch selects; it has
            // no node here, the way a missing worklet asset or a reload leaves
            // it. Its long-standing fallback must survive. A whole-rack scan
            // instead reports the `grand-boule` behind it — a device the notes
            // would never have reached — and drops them.
            const track = midiTrack({
                clips: [midiClip()],
                devices: [
                    { id: 'd-1', type: 'fermenter' },
                    { id: 'd-2', type: 'grand-boule' },
                ],
            });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: {
                    'clip-1': [{ id: 'n1', pitch: 64, startBeat: 0.5, duration: 0.5, velocity: 100 }],
                },
            };

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(vi.mocked(scheduleNote).mock.calls[0]?.[2]).toBe(64);
        });

        it('silences the same rack when the withheld instrument sits first', async () => {
            const track = midiTrack({
                clips: [midiClip()],
                devices: [
                    { id: 'd-2', type: 'grand-boule' },
                    { id: 'd-1', type: 'fermenter' },
                ],
            });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: {
                    'clip-1': [{ id: 'n1', pitch: 64, startBeat: 0.5, duration: 0.5, velocity: 100 }],
                },
            };

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(scheduleNote).not.toHaveBeenCalled();
        });

        // The one topology where the voicing device is not on the track being
        // scheduled. A toaster child's notes are dispatched to the *parent's*
        // toaster device, so a lookup over `track.devices` alone answers
        // "nothing withheld" here and hands the pad's part to the fallback
        // sawtooth — this pull request's own defect, surviving in a corner of
        // its own fix.
        it('routes a toaster child nowhere when the parent toaster is withheld', async () => {
            injectedWithheldDeviceTypes.add('toaster');
            const parent = midiTrack({
                id: 'toaster-parent',
                kind: 'folder',
                devices: [{ id: 'toaster', type: 'toaster' }],
            });
            const child = midiTrack({ parentId: 'toaster-parent', clips: [midiClip()] });
            (trackStore as { value: unknown }).value = { tracks: [parent, child] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: {
                    'clip-1': [{ id: 'n1', pitch: 36, startBeat: 1, duration: 0.25, velocity: 100 }],
                },
            };

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(scheduleNote).not.toHaveBeenCalled();
        });

        // A live parent must not be silenced by the widened lookup, and a child
        // carrying its own withheld instrument under that live parent must still
        // play the parent's toaster: the toaster is what voices those notes, so
        // the child's own device never sounded in this topology and silencing it
        // would be a regression rather than a fix.
        it('leaves a toaster child on the parent toaster when only the child device is withheld', async () => {
            injectedWithheldDeviceTypes.add('fermenter');
            const toasterNoteOn = vi.fn();
            const parent = midiTrack({
                id: 'toaster-parent',
                kind: 'folder',
                devices: [{ id: 'toaster', type: 'toaster', parameterValues: {} }],
            });
            const child = midiTrack({
                parentId: 'toaster-parent',
                clips: [midiClip()],
                devices: [{ id: 'd-1', type: 'fermenter' }],
            });
            (trackStore as { value: unknown }).value = { tracks: [parent, child] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: {
                    'clip-1': [{ id: 'n1', pitch: 36, startBeat: 1, duration: 0.25, velocity: 100 }],
                },
            };
            vi.mocked(ensureTrackStrip).mockImplementation(
                (trackId) =>
                    ({
                        gainNode: {},
                        preFaderTap: { connect: vi.fn() },
                        deviceNodes:
                            trackId === 'toaster-parent'
                                ? [{ deviceId: 'toaster', type: 'toaster', toasterControls: { noteOn: toasterNoteOn } }]
                                : [],
                    }) as never
            );

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(toasterNoteOn).toHaveBeenCalledTimes(1);
            expect(scheduleNote).not.toHaveBeenCalled();
        });
    });

    it('does not schedule synth when MIDI store is uninitialized', async () => {
        await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

        expect(getSynthParamsForTrack).not.toHaveBeenCalled();
    });

    it('should project the canonical clip assignment before transport scheduling', async () => {
        const track = midiTrack({ clips: [midiClip()] });
        const source = [{ id: 'n1', pitch: 60, startBeat: 0.25, duration: 0.25, velocity: 100 }];
        (trackStore as { value: unknown }).value = { tracks: [track] };
        (midiStore as { value: unknown }).value = { notesByClipId: { 'clip-1': source } };
        vi.mocked(projectClipMidiEvents).mockReturnValue([{ ...source[0]!, startBeat: 0.5, velocity: 40 }]);

        await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

        expect(projectClipMidiEvents).toHaveBeenCalledWith({
            events: [source[0]],
            clipId: 'clip-1',
            clipStartBeat: 0,
            clipEndBeat: 4,
            iterationStartBeat: 0,
            loopLengthBeats: 4,
            midiOffsetBeats: 0,
            loopEnabled: false,
            clipGrooveAlreadyApplied: false,
            eventsAreAbsolute: false,
        });
        expect(vi.mocked(scheduleNote).mock.calls[0]?.[3]).toBe(0.25);
        expect(vi.mocked(scheduleNote).mock.calls[0]?.[5]).toBe(40);
    });

    it('does not chord-project live Toaster child notes', async () => {
        const toasterNoteOn = vi.fn();
        const parent = midiTrack({
            id: 'toaster-parent',
            kind: 'folder',
            devices: [{ id: 'toaster', type: 'toaster' }],
        });
        const child = midiTrack({
            parentId: 'toaster-parent',
            clips: [midiClip()],
            followChordTrack: true,
        });
        (trackStore as { value: unknown }).value = { tracks: [parent, child] };
        (midiStore as { value: unknown }).value = {
            notesByClipId: {
                'clip-1': [{ id: 'n1', pitch: 36, startBeat: 1, duration: 0.25, velocity: 100 }],
            },
        };
        vi.mocked(ensureTrackStrip).mockImplementation(
            (trackId) =>
                ({
                    gainNode: {},
                    preFaderTap: { connect: vi.fn() },
                    deviceNodes:
                        trackId === 'toaster-parent'
                            ? [{ deviceId: 'toaster', type: 'toaster', toasterControls: { noteOn: toasterNoteOn } }]
                            : [],
                }) as never
        );

        await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

        expect(toasterNoteOn).toHaveBeenCalledTimes(1);
        expect(toasterNoteOn).toHaveBeenCalledWith(0, 100, 60, expect.any(Number));
        expect(transposeForChordTrack).not.toHaveBeenCalled();
    });

    it('maps direct Toaster-track GM notes to pads with neutral tuning', async () => {
        const toasterNoteOn = vi.fn();
        const parent = midiTrack({
            id: 'toaster-parent',
            clips: [midiClip()],
            devices: [{ id: 'toaster', type: 'toaster' }],
        });
        (trackStore as { value: unknown }).value = { tracks: [parent] };
        (midiStore as { value: unknown }).value = {
            notesByClipId: {
                'clip-1': [
                    { id: 'n1', pitch: 36, startBeat: 1, duration: 0.25, velocity: 100 },
                    { id: 'n2', pitch: 60, startBeat: 2, duration: 0.25, velocity: 90 },
                ],
            },
        };
        vi.mocked(ensureTrackStrip).mockReturnValue({
            gainNode: {},
            preFaderTap: { connect: vi.fn() },
            deviceNodes: [{ deviceId: 'toaster', type: 'toaster', toasterControls: { noteOn: toasterNoteOn } }],
        } as never);

        await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

        expect(toasterNoteOn).toHaveBeenNthCalledWith(1, 0, 100, 60, expect.any(Number));
        expect(toasterNoteOn).toHaveBeenNthCalledWith(2, 0, 90, 60, expect.any(Number));
    });

    it('applies the parent Toaster swing lane to live child-note timing', async () => {
        const toasterNoteOn = vi.fn();
        const parent = midiTrack({
            id: 'toaster-parent',
            kind: 'folder',
            automationMode: 'read',
            devices: [
                {
                    id: 'toaster',
                    type: 'toaster',
                    parameterValues: {},
                },
                { id: 'toaster-b', type: 'toaster', parameterValues: {} },
            ],
        });
        const child = midiTrack({
            parentId: 'toaster-parent',
            clips: [midiClip()],
            devices: [{ id: 'yeast', type: 'yeast' }],
        });
        (trackStore as { value: unknown }).value = { tracks: [parent, child] };
        (midiStore as { value: unknown }).value = {
            notesByClipId: {
                'clip-1': [{ id: 'n1', pitch: 36, startBeat: 1.25, duration: 0.25, velocity: 100 }],
            },
        };
        (automationStore as { value: unknown }).value = {
            lanes: [
                {
                    id: 'other-swing-lane',
                    trackId: 'toaster-parent',
                    parameterId: 'toaster-b:swing',
                    enabled: true,
                },
                {
                    id: 'swing-lane',
                    trackId: 'toaster-parent',
                    parameterId: 'toaster:swing',
                    enabled: true,
                },
            ],
        };
        vi.mocked(getAutomationValueAtBeat).mockImplementation((laneId) => (laneId === 'swing-lane' ? 0.4 : 1));
        vi.mocked(ensureTrackStrip).mockImplementation(
            (trackId) =>
                ({
                    gainNode: {},
                    preFaderTap: { connect: vi.fn() },
                    deviceNodes:
                        trackId === 'toaster-parent'
                            ? [{ deviceId: 'toaster', type: 'toaster', toasterControls: { noteOn: toasterNoteOn } }]
                            : [],
                }) as never
        );

        await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

        expect(processYeastMidi).toHaveBeenCalled();
        expect(toasterNoteOn.mock.calls[0]?.[3]).toBe(31_200);
    });

    it('admits a relocated parent-swung note on its compensated audible onset', async () => {
        const toasterNoteOn = vi.fn();
        const parent = midiTrack({
            id: 'toaster-parent',
            kind: 'folder',
            automationMode: 'read',
            devices: [{ id: 'toaster', type: 'toaster', parameterValues: {} }],
        });
        const child = midiTrack({
            parentId: 'toaster-parent',
            clips: [midiClip()],
            devices: [{ id: 'yeast', type: 'yeast' }],
        });
        (trackStore as { value: unknown }).value = { tracks: [parent, child] };
        (midiStore as { value: unknown }).value = {
            notesByClipId: {
                'clip-1': [{ id: 'n1', pitch: 36, startBeat: 1.25, duration: 0.25, velocity: 100 }],
            },
        };
        (automationStore as { value: unknown }).value = {
            lanes: [
                {
                    id: 'swing-lane',
                    trackId: 'toaster-parent',
                    parameterId: 'toaster:swing',
                    enabled: true,
                },
            ],
        };
        vi.mocked(getAutomationValueAtBeat).mockReturnValue(0.4);
        vi.mocked(getCompensationDelay).mockReturnValue(-0.02);
        vi.mocked(getCurrentTime).mockReturnValue(1);
        vi.mocked(ensureTrackStrip).mockImplementation(
            (trackId) =>
                ({
                    gainNode: {},
                    preFaderTap: { connect: vi.fn() },
                    deviceNodes:
                        trackId === 'toaster-parent'
                            ? [{ deviceId: 'toaster', type: 'toaster', toasterControls: { noteOn: toasterNoteOn } }]
                            : [],
                }) as never
        );

        await scheduleMidiNotes(1.25, 1.5, 1.25, new Set<string>(), [], defaultTransportState, 120, undefined, true);

        expect(toasterNoteOn).toHaveBeenCalledOnce();
        expect(toasterNoteOn).toHaveBeenCalledWith(0, 100, 60, 48_240);
    });

    // §1 — Per-note probability must be deterministic so replays are identical.
    it('makes per-note probability gating deterministic across runs (§55.3)', async () => {
        const track = midiTrack({ clips: [midiClip()] });
        (trackStore as { value: unknown }).value = { tracks: [track] };
        // 16 notes, each at 50% probability, spread across the clip window.
        const notes = Array.from({ length: 16 }, (_value, index) => ({
            id: `note-${index}`,
            pitch: 60 + index,
            startBeat: index * 0.2,
            duration: 0.1,
            velocity: 100,
            probability: 50,
        }));
        (midiStore as { value: unknown }).value = { notesByClipId: { 'clip-1': notes } };

        async function pitchesFromRun() {
            vi.mocked(scheduleNote).mockClear();
            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);
            return vi.mocked(scheduleNote).mock.calls.map((call) => call[2]);
        }

        shouldPlayProbability.mockImplementation(({ eventId }: { eventId: string }) => {
            const index = Number(eventId.slice('note-'.length));
            return index % 2 === 0;
        });

        const first = await pitchesFromRun();
        const second = await pitchesFromRun();

        // Same seed inputs => identical gating decisions, every run.
        expect(second).toEqual(first);
        // Sanity: 50% gating actually drops some of the 16 notes (not all-or-nothing).
        expect(first.length).toBeGreaterThan(0);
        expect(first.length).toBeLessThan(notes.length);
    });

    it('keys equal-position probability decisions by persisted seed and stable event id', async () => {
        const track = midiTrack({ clips: [midiClip()] });
        (trackStore as { value: unknown }).value = { tracks: [track] };
        (midiStore as { value: unknown }).value = {
            probabilitySeed: 0xdecafbad,
            notesByClipId: {
                'clip-1': [
                    { id: 'event-alpha', pitch: 60, startBeat: 1, duration: 0.25, velocity: 100, probability: 50 },
                    { id: 'event-beta', pitch: 61, startBeat: 1, duration: 0.25, velocity: 100, probability: 50 },
                ],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        };
        shouldPlayProbability.mockImplementation(({ eventId }: { eventId: string }) => eventId === 'event-alpha');

        await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

        expect(vi.mocked(scheduleNote).mock.calls.map((call) => call[2])).toEqual([60]);
        expect(shouldPlayMidiEvent).toHaveBeenCalledWith({
            projectProbabilitySeed: 0xdecafbad,
            clipId: 'clip-1',
            eventId: 'event-alpha',
            absoluteOccurrenceIndex: 0,
            probabilityPercent: 50,
        });
        expect(shouldPlayMidiEvent).toHaveBeenCalledWith({
            projectProbabilitySeed: 0xdecafbad,
            clipId: 'clip-1',
            eventId: 'event-beta',
            absoluteOccurrenceIndex: 0,
            probabilityPercent: 50,
        });
    });

    it('keeps probability occurrence anchored to the source loop through a comp segment', async () => {
        const sourceClip = midiClip({ startBeat: 0, endBeat: 8, loopEnabled: true, loopLength: 2 });
        const track = midiTrack({ clips: [sourceClip] });
        (trackStore as { value: unknown }).value = { tracks: [track] };
        (midiStore as { value: unknown }).value = {
            probabilitySeed: 0xdecafbad,
            notesByClipId: {
                'clip-1': [
                    { id: 'event-alpha', pitch: 60, startBeat: 0.5, duration: 0.25, velocity: 100, probability: 50 },
                ],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        };
        vi.mocked(resolveClipsWithComping).mockReturnValue([
            {
                ...sourceClip,
                startBeat: 4,
                endBeat: 6,
                regionStartBeat: 4,
                regionEndBeat: 6,
                sourceStartBeat: 0,
            },
        ]);

        await scheduleMidiNotes(4, 6, 4, new Set<string>(), [], defaultTransportState, 120);

        expect(shouldPlayMidiEvent).toHaveBeenCalledWith({
            projectProbabilitySeed: 0xdecafbad,
            clipId: 'clip-1',
            eventId: 'event-alpha',
            absoluteOccurrenceIndex: 2,
            probabilityPercent: 50,
        });
    });

    it.each([
        { recordingPassIndex: 1, heard: [67] },
        { recordingPassIndex: undefined, heard: [72, 67] },
    ])(
        'plays only the selected pass of a raw recording clip (pass $recordingPassIndex)',
        async ({ recordingPassIndex, heard }) => {
            const sourceClip = midiClip({ startBeat: 0, endBeat: 4, midiOffsetBeats: 3.5 });
            const track = midiTrack({ clips: [sourceClip] });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = {
                probabilitySeed: 0xdecafbad,
                notesByClipId: {
                    'clip-1': [
                        // The earlier pass's last row, inside the window the selected pass reads.
                        {
                            id: 'held-previous',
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
                },
                ccByClipId: {},
                pitchBendByClipId: {},
            };
            vi.mocked(resolveClipsWithComping).mockReturnValue([
                {
                    ...sourceClip,
                    regionStartBeat: 0,
                    regionEndBeat: 4,
                    sourceStartBeat: 0,
                    midiTakeId: 'selected',
                    midiTakeRecordingPassIndex: recordingPassIndex,
                },
            ]);

            await scheduleMidiNotes(0, 2, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(vi.mocked(scheduleNote).mock.calls.map(([, , pitch]) => pitch)).toEqual(heard);
        }
    );

    it('schedules selected frozen source in both first and rolling WebAudio windows', async () => {
        // A looping comp restarts the take each loop length, as live does.
        const sourceClip = midiClip({ startBeat: 0, endBeat: 8, loopEnabled: true, loopLength: 4 });
        const track = midiTrack({ clips: [sourceClip] });
        (trackStore as { value: unknown }).value = { tracks: [track] };
        (midiStore as { value: unknown }).value = {
            probabilitySeed: 0xdecafbad,
            notesByClipId: {
                'clip-1': [{ id: 'ordinary-row', pitch: 60, startBeat: 1, duration: 1, velocity: 100 }],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        };
        vi.mocked(resolveClipsWithComping).mockReturnValue([
            {
                ...sourceClip,
                regionStartBeat: 0,
                regionEndBeat: 8,
                sourceStartBeat: 0,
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
        ]);

        await scheduleMidiNotes(0, 1, 0, new Set<string>(), [], defaultTransportState, 120);
        await scheduleMidiNotes(4, 5, 4, new Set<string>(), [], defaultTransportState, 120);

        expect(vi.mocked(scheduleNote).mock.calls.map(([, , pitch]) => pitch)).toEqual([67, 67]);
        expect(shouldPlayMidiEvent).toHaveBeenCalledWith(
            expect.objectContaining({
                clipId: 'clip-1',
                eventId: 'selected-row',
                absoluteOccurrenceIndex: 1,
            })
        );
    });

    it('schedules a frozen first pass’s run-up under a comp that ends at the take start', async () => {
        // Recorded from 6 in loop [8, 12): the first pass's take opens on the loop, its run-up before it.
        const sourceClip = midiClip({ startBeat: 6, endBeat: 13 });
        const track = midiTrack({ clips: [sourceClip] });
        (trackStore as { value: unknown }).value = { tracks: [track] };
        (midiStore as { value: unknown }).value = {
            probabilitySeed: 0xdecafbad,
            notesByClipId: { 'clip-1': [] },
            ccByClipId: {},
            pitchBendByClipId: {},
        };
        vi.mocked(resolveClipsWithComping).mockReturnValue([
            {
                ...sourceClip,
                endBeat: 8,
                regionStartBeat: 6,
                regionEndBeat: 8,
                sourceStartBeat: 6,
                midiTakeId: 'first-pass',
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
                        controlChanges: { present: false, value: [] },
                        pitchBends: { present: false, value: [] },
                    },
                },
            },
        ]);

        await scheduleMidiNotes(6, 8, 6, new Set<string>(), [], defaultTransportState, 120);

        expect(vi.mocked(scheduleNote).mock.calls.map(([, , pitch]) => pitch)).toEqual([61]);
        expect(shouldPlayMidiEvent).toHaveBeenCalledWith(
            expect.objectContaining({ eventId: 'run-up', absoluteOccurrenceIndex: 0 })
        );
    });

    it('schedules a frozen take in a looping comp that opens mid-pass as live comp playback does, over two repeats', async () => {
        // Pass 1 of a loop [0, 4) recording reads source 5 at its pass head 0. The comp opens a beat into
        // the pass, so live restarts every loop length from beat 1 reading source 6 there: 63, a beat past
        // the pass end, closes the first repeat and 64, before the read, folds into its tail.
        const rows = [
            { id: 'fold', pitch: 64, startBeat: 5.75, duration: 0.25, velocity: 100 },
            { id: 'early', pitch: 61, startBeat: 6.25, duration: 0.25, velocity: 100 },
            { id: 'tagged', pitch: 62, startBeat: 7.5, duration: 0.25, velocity: 100, recordingPassIndex: 1 },
            { id: 'past-pass', pitch: 63, startBeat: 9.5, duration: 0.25, velocity: 100 },
        ];
        vi.mocked(projectClipMidiEvents).mockImplementation(realMidiUseCases.projectClipMidiEvents);
        const sourceClip = midiClip({ startBeat: 0, endBeat: 9, loopEnabled: true, loopLength: 4 });
        const fragment = {
            ...sourceClip,
            startBeat: 1,
            regionStartBeat: 1,
            regionEndBeat: 9,
            sourceStartBeat: -5,
            midiOffsetBeats: 6,
            midiTakeRecordingPassIndex: 1,
        };
        (trackStore as { value: unknown }).value = { tracks: [midiTrack({ clips: [sourceClip] })] };
        const heard = async (frozen: boolean) => {
            vi.mocked(scheduleNote).mockClear();
            (midiStore as { value: unknown }).value = {
                probabilitySeed: 0xdecafbad,
                notesByClipId: { 'clip-1': frozen ? [] : rows },
                ccByClipId: {},
                pitchBendByClipId: {},
            };
            vi.mocked(resolveClipsWithComping).mockReturnValue([
                frozen
                    ? {
                          ...fragment,
                          midiTakeId: 'pass-1',
                          midiTakeSource: {
                              sourceClipId: 'clip-1',
                              sourceEntryBeat: 5,
                              sourceEndBeat: 9,
                              phaseHeadBeat: 0,
                              passLengthBeats: 4,
                              rows: {
                                  notes: { present: true, value: rows },
                                  controlChanges: { present: false, value: [] },
                                  pitchBends: { present: false, value: [] },
                              },
                          },
                      }
                    : fragment,
            ]);
            await scheduleMidiNotes(0, 9, 0, new Set<string>(), [], defaultTransportState, 120);
            return vi
                .mocked(scheduleNote)
                .mock.calls.map(([, , pitch, time]) => [pitch, time])
                .sort((left, right) => Number(left[1]) - Number(right[1]));
        };

        const live = await heard(false);
        const frozen = await heard(true);

        expect(live.map(([pitch]) => pitch)).toEqual([61, 62, 63, 64, 61, 62, 63, 64]);
        expect(frozen).toEqual(live);
    });

    describe.each([
        { route: 'direct', devices: [] },
        { route: 'Yeast', devices: [{ id: 'y', type: 'yeast' }] },
    ])('a frozen take against the live fragment it replaces, through the $route route', ({ devices }) => {
        // Pass 0 of a loop recorded from 8 sounds source 0 at its pass head 8, four beats a pass. A live
        // fragment of it reads the clip's rows from its own media offset through the direct route; the
        // frozen one reads the captured rows through the route under test, so each case schedules the
        // same comp both ways and compares what sounds.
        const passZero = (rows: readonly MidiNote[]) => ({
            sourceClipId: 'clip-1',
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 8,
            passLengthBeats: 4,
            rows: {
                notes: { present: true, value: rows },
                controlChanges: { present: false, value: [] },
                pitchBends: { present: false, value: [] },
            },
        });
        /** A comp of Pass 0 over [startBeat, endBeat) of `clip`, as comp resolution hands it to the scheduler. */
        const comped = (clip: Clip, startBeat: number, endBeat: number) => ({
            ...clip,
            startBeat,
            endBeat,
            regionStartBeat: startBeat,
            regionEndBeat: endBeat,
            sourceStartBeat: 8,
            midiOffsetBeats: startBeat - 8,
            midiTakeRecordingPassIndex: 0,
        });
        const row = (id: string, pitch: number, startBeat: number, probability = 100, duration = 0.25): MidiNote => ({
            id,
            pitch,
            startBeat,
            duration,
            velocity: 100,
            probability,
            recordingPassIndex: 0,
        });

        async function heard(
            fragments: readonly ReturnType<typeof comped>[],
            rows: readonly MidiNote[],
            frozen: boolean
        ) {
            vi.mocked(projectClipMidiEvents).mockImplementation(realMidiUseCases.projectClipMidiEvents);
            vi.mocked(scheduleNote).mockClear();
            shouldPlayProbability.mockClear();
            (trackStore as { value: unknown }).value = {
                tracks: [midiTrack({ clips: fragments, devices: frozen ? devices : [] })],
            };
            (midiStore as { value: unknown }).value = {
                probabilitySeed: 0xdecafbad,
                notesByClipId: { 'clip-1': frozen ? [] : rows },
                ccByClipId: {},
                pitchBendByClipId: {},
            };
            vi.mocked(resolveClipsWithComping).mockReturnValue(
                fragments.map((fragment) =>
                    frozen ? { ...fragment, midiTakeId: 'pass-0', midiTakeSource: passZero(rows) } : fragment
                )
            );
            await scheduleMidiNotes(0, 24, 0, new Set<string>(), [], defaultTransportState, 120);
            return {
                notes: vi
                    .mocked(scheduleNote)
                    .mock.calls.map(([, , pitch, time, duration]) => [pitch, time, duration])
                    .sort((left, right) => Number(left[1]) - Number(right[1]) || Number(left[0]) - Number(right[0])),
                rolls: shouldPlayProbability.mock.calls
                    .map(([input]) => `${input.eventId}@${input.absoluteOccurrenceIndex}`)
                    .sort(),
            };
        }

        const chanceRows = [0.25, 1.25, 2.25, 3.25].map((startBeat, index) =>
            row(`chance-${index}`, 60 + index, startBeat, 50)
        );
        const looping = midiClip({ startBeat: 8, endBeat: 24, loopEnabled: true, loopLength: 4 });

        it('rolls each repeat of a split on the loop grid on the occurrence the unsplit comp rolled it on', async () => {
            const live = await heard([comped(looping, 8, 24)], chanceRows, false);
            const frozen = await heard(
                [comped(looping, 8, 16), { ...comped(looping, 16, 24), id: 'right' }],
                chanceRows,
                true
            );

            expect(live.rolls).toContain('chance-0@3');
            expect(frozen).toEqual(live);
        });

        it('keeps counting occurrences on the take’s own grid past an off-grid split', async () => {
            const live = await heard([comped(looping, 8, 24)], chanceRows, false);
            const frozen = await heard(
                [comped(looping, 8, 17), { ...comped(looping, 17, 24), id: 'right' }],
                chanceRows,
                true
            );

            expect(frozen.notes).toEqual(live.notes);
            // The right fragment opens two loops past the pass head: its repeats roll as the third and
            // fourth. Only 20.25 moves, onto the repeat that opens at 17, as live counts a fragment's repeats.
            const outsideTheRestart = (roll: string) => roll !== 'chance-0@3' && roll !== 'chance-0@2';
            expect(frozen.rolls.filter(outsideTheRestart)).toEqual(live.rolls.filter(outsideTheRestart));
            expect(frozen.rolls.filter((roll) => roll.startsWith('chance-1'))).toEqual([
                'chance-1@0',
                'chance-1@1',
                'chance-1@2',
                'chance-1@3',
            ]);
        });

        it.each([2, 3])(
            'restarts a comp looping every %d beats of a four-beat pass where live restarts it',
            async (loopLength) => {
                // `held` outlasts the loop, so the loop length, not the pass, bounds how long it sounds.
                const rows = [
                    row('a', 60, 0.25),
                    row('b', 61, 1.25),
                    row('c', 62, 2.25),
                    row('d', 63, 3.25),
                    row('held', 64, 0.5, 100, 3.25),
                ];
                const clip = midiClip({ startBeat: 8, endBeat: 20, loopEnabled: true, loopLength });
                const live = await heard([comped(clip, 8, 20)], rows, false);
                const frozen = await heard([comped(clip, 8, 20)], rows, true);

                // A repeat that restarted on the pass length instead would sound 60 at 8.25, 12.25 and 16.25 only.
                expect(live.notes.filter(([pitch]) => pitch === 60)).toHaveLength(12 / loopLength);
                // Live holds it for one whole loop length each repeat, wrapping what outlasts the repeat
                // into its head: twelve beats over the comp, six seconds at half a second a beat.
                const heldSeconds = live.notes
                    .filter(([pitch]) => pitch === 64)
                    .reduce((total, [, , duration]) => total + Number(duration), 0);
                expect(heldSeconds).toBeCloseTo(6, 9);
                expect(frozen).toEqual(live);
            }
        );

        it.each([
            {
                clip: 'a clip slipped three beats into its notes',
                clipOffset: 3,
                origin: { occurrenceOriginDepthBeats: 4 },
            },
            // A source saved before capture recorded its origin depth counts from where its first
            // source beat sounds, 8 - 4: live's origin whenever the clip carried no MIDI offset.
            { clip: 'an unslipped clip, from a source saved without its origin depth', clipOffset: 0, origin: {} },
        ])(
            'rolls a split take on $clip on the occurrences live rolled before the split',
            async ({ clipOffset, origin }) => {
                // Take 1 sits four beats deep in a recording at 8, so live reads media clipOffset + t - 4 at
                // beat t and counts the take's occurrences from beat 4: the comp opening at 10 starts on its
                // second. A split at 18 freezes the take onto both halves; the real comp resolution hands
                // the scheduler each side.
                const rows = [10.25, 11.25, 12.25, 13.25].map((beat, index) => ({
                    ...row(`slipped-${index}`, 60 + index, clipOffset + beat - 4, 50),
                    recordingPassIndex: 1,
                }));
                const take = {
                    id: 'take-1',
                    name: 'Take 1',
                    clipId: 'clip-1',
                    startBeat: 8,
                    endBeat: 12,
                    selected: false,
                    sourceOffsetBeats: 4,
                    recordingPassIndex: 1,
                };
                // As capture writes it: the pass head at the take start, entering media clipOffset + 8 - 4.
                const midiSource = {
                    sourceClipId: 'clip-1',
                    sourceEntryBeat: clipOffset + 4,
                    sourceEndBeat: clipOffset + 8,
                    phaseHeadBeat: 8,
                    passLengthBeats: 4,
                    ...origin,
                    rows: {
                        notes: { present: true, value: rows },
                        controlChanges: { present: false, value: [] },
                        pitchBends: { present: false, value: [] },
                    },
                };
                const slipped = { startBeat: 8, loopEnabled: true, loopLength: 4, midiOffsetBeats: clipOffset };
                const realArrangementUseCases = await vi.importActual<typeof import('#/modules/Arrangement/useCases')>(
                    '#/modules/Arrangement/useCases'
                );
                type CompLane = Pick<TakeLaneStoreState['lanes'][number], 'takes' | 'activeCompRegions'>;
                const resolved = (clips: Clip[], lane: CompLane) => {
                    takeLaneStore.set({ lanes: [{ id: 'lane', trackId: 'track-1', ...lane }] });
                    return realArrangementUseCases.resolveClipsWithComping('track-1', clips);
                };
                const scheduled = async (clips: Clip[], fragments: ReturnType<typeof resolved>, frozen: boolean) => {
                    vi.mocked(projectClipMidiEvents).mockImplementation(realMidiUseCases.projectClipMidiEvents);
                    vi.mocked(scheduleNote).mockClear();
                    shouldPlayProbability.mockClear();
                    (trackStore as { value: unknown }).value = {
                        tracks: [midiTrack({ clips, devices: frozen ? devices : [] })],
                    };
                    (midiStore as { value: unknown }).value = {
                        probabilitySeed: 0xdecafbad,
                        notesByClipId: { 'clip-1': frozen ? [] : rows },
                        ccByClipId: {},
                        pitchBendByClipId: {},
                    };
                    vi.mocked(resolveClipsWithComping).mockReturnValue(fragments);
                    await scheduleMidiNotes(0, 24, 0, new Set<string>(), [], defaultTransportState, 120);
                    return {
                        notes: vi
                            .mocked(scheduleNote)
                            .mock.calls.map(([, , pitch, time]) => [pitch, time])
                            .sort((left, right) => Number(left[1]) - Number(right[1])),
                        rolls: [
                            ...new Set(
                                shouldPlayProbability.mock.calls.map(
                                    ([input]) => `${input.eventId}@${input.absoluteOccurrenceIndex}`
                                )
                            ),
                        ].sort(),
                    };
                };

                try {
                    const unsplit = [midiClip({ ...slipped, endBeat: 24 })];
                    const live = await scheduled(
                        unsplit,
                        resolved(unsplit, {
                            takes: [take],
                            activeCompRegions: [{ startBeat: 10, endBeat: 24, takeId: 'take-1' }],
                        }),
                        false
                    );
                    const split = [
                        midiClip({ ...slipped, endBeat: 18 }),
                        midiClip({
                            ...slipped,
                            id: 'right',
                            startBeat: 18,
                            endBeat: 24,
                            midiOffsetBeats: clipOffset + 10,
                        }),
                    ];
                    const frozen = await scheduled(
                        split,
                        resolved(split, {
                            takes: [
                                { ...take, midiSource },
                                {
                                    ...take,
                                    id: 'take-1:right',
                                    clipId: 'right',
                                    startBeat: 18,
                                    endBeat: 24,
                                    midiSource,
                                },
                            ],
                            activeCompRegions: [
                                { startBeat: 10, endBeat: 18, takeId: 'take-1' },
                                { startBeat: 18, endBeat: 24, takeId: 'take-1:right' },
                            ],
                        }),
                        true
                    );

                    expect(live.rolls).toContain('slipped-0@1');
                    expect(live.rolls).not.toContain('slipped-0@0');
                    expect(frozen.notes).toEqual(live.notes);
                    // Live also rolls rows the clip end cuts from the last repeat; frozen rolls none live did not.
                    expect(frozen.rolls.length).toBeGreaterThan(0);
                    expect(live.rolls).toEqual(expect.arrayContaining(frozen.rolls));
                } finally {
                    takeLaneStore.set({ lanes: [] });
                }
            }
        );

        it('reads a comp that does not loop straight through, past the pass end', async () => {
            const rows = [row('before', 60, 0.25), row('a', 61, 1.25), row('b', 62, 3.25), row('past', 63, 5.5)];
            const clip = midiClip({ startBeat: 8, endBeat: 20 });
            const live = await heard([comped(clip, 9, 20)], rows, false);
            const frozen = await heard([comped(clip, 9, 20)], rows, true);

            expect(live.notes.map(([pitch]) => pitch)).toEqual([61, 62, 63]);
            expect(frozen).toEqual(live);
        });
    });

    it('prepares selected source for the first Yeast window and reads it again while rolling', async () => {
        const sourceClip = midiClip({ startBeat: 0, endBeat: 8, loopEnabled: true, loopLength: 4 });
        const track = midiTrack({ clips: [sourceClip], devices: [{ id: 'y', type: 'yeast' }] });
        (trackStore as { value: unknown }).value = { tracks: [track] };
        (midiStore as { value: unknown }).value = {
            probabilitySeed: 0xdecafbad,
            notesByClipId: { 'clip-1': [{ id: 'ordinary-row', pitch: 60, startBeat: 1, duration: 1, velocity: 100 }] },
            ccByClipId: {},
            pitchBendByClipId: {},
        };
        vi.mocked(resolveClipsWithComping).mockReturnValue([
            {
                ...sourceClip,
                regionStartBeat: 0,
                regionEndBeat: 8,
                sourceStartBeat: 0,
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
        ]);
        const cancellation: SchedulerCancellation = {
            generation: 1,
            discontinuityEpoch: 1,
            isCurrent: () => true,
            yeastRouteLineage: new Map(),
        };
        const prepared = await prepareInitialMidiWindow(0, 1, defaultTransportState, cancellation, {
            trackState: trackStore.value,
            midiState: midiStore.value,
            tempoState: tempoMapStore.value,
            isCurrent: () => true,
        });
        if (!prepared) {
            throw new Error('expected selected Yeast preparation');
        }
        expect(scheduleNote).not.toHaveBeenCalled();

        await scheduleMidiNotes(
            0,
            1,
            0,
            new Set<string>(),
            [],
            defaultTransportState,
            120,
            cancellation,
            false,
            prepared,
            0
        );
        await scheduleMidiNotes(4, 5, 4, new Set<string>(), [], defaultTransportState, 120, cancellation);

        expect(vi.mocked(scheduleNote).mock.calls.map(([, , pitch]) => pitch)).toEqual([67, 67]);
        expect(shouldPlayMidiEvent).toHaveBeenCalledWith(
            expect.objectContaining({
                clipId: 'clip-1',
                eventId: 'selected-row',
                absoluteOccurrenceIndex: 1,
            })
        );
    });

    it('counts a non-dyadic exact-multiple advance tolerantly through the live occurrence floor', async () => {
        // The live mirror of the offline twin's tolerant floor (#5198): 16.5
        // is exactly 15 × 1.1, but the correctly-rounded quotient sits one ulp
        // below the integer, so the raw floor counts 14 and the first
        // post-trim pass re-rolls a pass that had already sounded. The
        // segment shape below is the producing line's own input — a comp
        // segment whose source starts 16.5 beats before its window — read by
        // the real scheduler, so a revert of the live floor to the raw
        // quotient turns this red at 14.
        expect(16.5 / 1.1).toBeLessThan(15);
        const sourceClip = midiClip({ startBeat: 0, endBeat: 40, loopEnabled: true, loopLength: 1.1 });
        const track = midiTrack({ clips: [sourceClip] });
        (trackStore as { value: unknown }).value = { tracks: [track] };
        (midiStore as { value: unknown }).value = {
            probabilitySeed: 0xdecafbad,
            notesByClipId: {
                'clip-1': [
                    { id: 'event-alpha', pitch: 60, startBeat: 0.5, duration: 0.25, velocity: 100, probability: 50 },
                ],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        };
        vi.mocked(resolveClipsWithComping).mockReturnValue([
            {
                ...sourceClip,
                startBeat: 16.5,
                endBeat: 19,
                regionStartBeat: 16.5,
                regionEndBeat: 19,
                sourceStartBeat: 0,
            },
        ]);

        await scheduleMidiNotes(16.5, 18, 16.5, new Set<string>(), [], defaultTransportState, 120);

        expect(shouldPlayMidiEvent).toHaveBeenCalledWith({
            projectProbabilitySeed: 0xdecafbad,
            clipId: 'clip-1',
            eventId: 'event-alpha',
            absoluteOccurrenceIndex: 15,
            probabilityPercent: 50,
        });
    });

    // §6 — A Yeast generator can emit notes for a clip that has none. Those
    // notes must be fully-specified MidiNotes, not malformed {} spreads.
    it('schedules well-formed notes when Yeast generates onto an empty clip (§6)', async () => {
        const track = midiTrack({ clips: [midiClip()], devices: [{ id: 'y', type: 'yeast' }] });
        (trackStore as { value: unknown }).value = { tracks: [track] };
        // Empty source clip — no authored notes.
        (midiStore as { value: unknown }).value = { notesByClipId: { 'clip-1': [] } };

        vi.mocked(processYeastMidi).mockResolvedValue([
            { timeSamples: 24000, kind: { type: 'noteOn', channel: 0, note: 64, velocity: 90 } },
            { timeSamples: 48000, kind: { type: 'noteOff', channel: 0, note: 64 } },
        ]);

        await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

        expect(processYeastMidi).toHaveBeenCalledWith(
            expect.objectContaining({
                rackId: 'y',
                routeId: 'track-1',
                trackId: 'track-1',
            })
        );

        // The generated note reaches the synth as a complete note built from the
        // default template (rather than being dropped or silently malformed).
        // scheduleNote(ctx, gain, pitch, time, duration, velocity, params, mpe, gain).
        expect(scheduleNote).toHaveBeenCalledTimes(1);
        const call = vi.mocked(scheduleNote).mock.calls[0]!;
        expect(call[2]).toBe(64); // pitch from the generator
        expect(call[5]).toBe(90); // velocity carried through, not garbled
        // Probability defaults to 100 from the template, so the note is not gated out.
    });

    it('runs the Yeast block for a clip that has no note list, as for one with an empty list', async () => {
        const track = midiTrack({ clips: [midiClip()], devices: [{ id: 'y', type: 'yeast' }] });
        (trackStore as { value: unknown }).value = { tracks: [track] };
        (midiStore as { value: unknown }).value = { notesByClipId: {} };
        vi.mocked(processYeastMidi).mockResolvedValue([
            { timeSamples: 24000, kind: { type: 'noteOn', channel: 0, note: 64, velocity: 90 } },
            { timeSamples: 48000, kind: { type: 'noteOff', channel: 0, note: 64 } },
        ]);

        await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

        expect(processYeastMidi).toHaveBeenCalledWith(expect.objectContaining({ rackId: 'y', trackId: 'track-1' }));
        expect(scheduleNote).toHaveBeenCalledTimes(1);
    });

    it('routes grooved generator notes by their final carrier and clips the note tail', async () => {
        const firstClip = midiClip({ id: 'clip-1', startBeat: 0, endBeat: 2 });
        const secondClip = midiClip({ id: 'clip-2', startBeat: 2.5, endBeat: 4 });
        const track = midiTrack({
            clips: [firstClip, secondClip],
            followChordTrack: true,
            devices: [{ id: 'y', type: 'yeast' }],
        });
        (trackStore as { value: unknown }).value = { tracks: [track] };
        (midiStore as { value: unknown }).value = { notesByClipId: { 'clip-1': [], 'clip-2': [] } };
        vi.mocked(processYeastMidi).mockResolvedValue([
            {
                timeSamples: 42_000,
                timePpq: 1.75,
                kind: { type: 'noteOn', channel: 0, note: 64, velocity: 90 },
            },
            {
                timeSamples: 54_000,
                timePpq: 2.25,
                kind: { type: 'noteOn', channel: 0, note: 65, velocity: 80 },
            },
            { timeSamples: 72_000, timePpq: 3, kind: { type: 'noteOff', channel: 0, note: 65 } },
            { timeSamples: 120_000, timePpq: 5, kind: { type: 'noteOff', channel: 0, note: 64 } },
        ]);
        vi.mocked(projectCommittedGroove).mockImplementation(({ events }) =>
            events.map((event) => ({ ...event, startBeat: event.startBeat + 1 }))
        );

        await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

        expect(getChordAtBeat).toHaveBeenCalledWith(2.5);
        expect(getChordAtBeat).toHaveBeenCalledWith(2.75);
        expect(getChordAtBeat).not.toHaveBeenCalledWith(0);
        expect(scheduleNote).toHaveBeenCalledTimes(1);
        expect(vi.mocked(scheduleNote).mock.calls[0]?.[4]).toBe(0.625);
    });

    it('pairs an equal-sample Note Off only when it follows the Note On in stable event order', async () => {
        const track = midiTrack({ clips: [midiClip()], devices: [{ id: 'y', type: 'yeast' }] });
        (trackStore as { value: unknown }).value = { tracks: [track] };
        (midiStore as { value: unknown }).value = {
            notesByClipId: { 'clip-1': [{ id: 'n0', pitch: 60, startBeat: 1, duration: 1, velocity: 100 }] },
        };
        vi.mocked(processYeastMidi).mockResolvedValue([
            { timeSamples: 24000, kind: { type: 'noteOn', channel: 0, note: 60, velocity: 100 } },
            { timeSamples: 24000, kind: { type: 'noteOff', channel: 0, note: 60 } },
        ]);

        await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

        expect(scheduleNote).toHaveBeenCalledTimes(1);
        expect(vi.mocked(scheduleNote).mock.calls[0]![4]).toBe(0);
    });

    it('does not pair an equal-sample Note Off that precedes its Note On', async () => {
        const track = midiTrack({ clips: [midiClip()], devices: [{ id: 'y', type: 'yeast' }] });
        (trackStore as { value: unknown }).value = { tracks: [track] };
        (midiStore as { value: unknown }).value = {
            notesByClipId: { 'clip-1': [{ id: 'n0', pitch: 60, startBeat: 1, duration: 1, velocity: 100 }] },
        };
        vi.mocked(processYeastMidi).mockResolvedValue([
            { timeSamples: 24000, kind: { type: 'noteOff', channel: 0, note: 60 } },
            { timeSamples: 24000, kind: { type: 'noteOn', channel: 0, note: 60, velocity: 100 } },
        ]);

        await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

        expect(scheduleNote).toHaveBeenCalledTimes(1);
        expect(vi.mocked(scheduleNote).mock.calls[0]![4]).toBe(0.125);
    });

    it('preserves the ChordGenerator strum boundary when an off shares the latest on sample', async () => {
        const track = midiTrack({ clips: [midiClip()], devices: [{ id: 'y', type: 'yeast' }] });
        (trackStore as { value: unknown }).value = { tracks: [track] };
        (midiStore as { value: unknown }).value = {
            notesByClipId: { 'clip-1': [{ id: 'n0', pitch: 60, startBeat: 1, duration: 1, velocity: 100 }] },
        };
        vi.mocked(processYeastMidi).mockResolvedValue([
            { timeSamples: 24000, kind: { type: 'noteOn', channel: 0, note: 67, velocity: 100 } },
            { timeSamples: 24240, kind: { type: 'noteOn', channel: 0, note: 64, velocity: 100 } },
            { timeSamples: 24480, kind: { type: 'noteOn', channel: 0, note: 60, velocity: 100 } },
            { timeSamples: 24480, kind: { type: 'noteOff', channel: 0, note: 60 } },
            { timeSamples: 24480, kind: { type: 'noteOff', channel: 0, note: 64 } },
            { timeSamples: 24480, kind: { type: 'noteOff', channel: 0, note: 67 } },
        ]);

        await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

        const durationByPitch = new Map(vi.mocked(scheduleNote).mock.calls.map((call) => [call[2], call[4]] as const));
        expect(durationByPitch.get(60)).toBe(0);
        expect(durationByPitch.get(64)).toBeCloseTo(0.005, 12);
        expect(durationByPitch.get(67)).toBeCloseTo(0.01, 12);
    });

    it('drops transformed MIDI when the scheduler generation is cancelled during Yeast processing', async () => {
        const track = midiTrack({ clips: [midiClip()], devices: [{ id: 'y', type: 'yeast' }] });
        (trackStore as { value: unknown }).value = { tracks: [track] };
        (midiStore as { value: unknown }).value = {
            notesByClipId: { 'clip-1': [{ id: 'n0', pitch: 60, startBeat: 0, duration: 1, velocity: 100 }] },
        };

        type YeastProcessResult = Awaited<ReturnType<typeof processYeastMidi>>;
        let resolveYeast!: (events: YeastProcessResult) => void;
        const pendingYeast = new Promise<YeastProcessResult>((resolve) => {
            resolveYeast = resolve;
        });
        vi.mocked(processYeastMidi).mockReturnValueOnce(pendingYeast);
        let current = true;
        const cancellation: SchedulerCancellation = {
            generation: 1,
            discontinuityEpoch: 1,
            isCurrent: () => current,
            yeastRouteLineage: new Map(),
        };

        const scheduling = scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120, cancellation);
        await Promise.resolve();
        expect(processYeastMidi).toHaveBeenCalledWith(
            expect.objectContaining({
                transport: expect.objectContaining({ discontinuityEpoch: 1 }),
            })
        );
        current = false;
        resolveYeast([
            { timeSamples: 0, kind: { type: 'noteOn', channel: 0, note: 64, velocity: 100 } },
            { timeSamples: 48000, kind: { type: 'noteOff', channel: 0, note: 64 } },
        ]);

        await scheduling;

        expect(scheduleNote).not.toHaveBeenCalled();
    });

    // §2 — A looping Yeast clip must feed every visible iteration into one rack
    // transaction so stateful processors advance once per scheduler block.
    it('runs one Yeast rack pass containing every looping clip iteration (§2)', async () => {
        const track = midiTrack({
            clips: [midiClip({ endBeat: 8, loopEnabled: true, loopLength: 2 })],
            devices: [{ id: 'y', type: 'yeast' }],
        });
        (trackStore as { value: unknown }).value = { tracks: [track] };
        // One source note at clip-relative beat 0 — it recurs at each loop iteration.
        (midiStore as { value: unknown }).value = {
            notesByClipId: { 'clip-1': [{ id: 'n0', pitch: 60, startBeat: 0, duration: 1, velocity: 100 }] },
        };

        // The processor echoes its input so route-preserved source notes can be
        // projected back through their owning iterations.
        let seenNoteOnSamples: number[] = [];
        const processYeast = vi.fn<typeof processYeastMidi>((input) => {
            const events = input.events;
            seenNoteOnSamples = events
                .filter((event) => event.kind.type === 'noteOn')
                .map((event) => event.timeSamples);
            return Promise.resolve([...events]);
        });
        vi.mocked(processYeastMidi).mockImplementation(processYeast);

        // clip endBeat 8, loopLength 2 => ceil(8/2) = 4 iterations.
        await scheduleMidiNotes(0, 8, 0, new Set<string>(), [], defaultTransportState, 120);

        expect(processYeast).toHaveBeenCalledTimes(1);
        expect(processYeast).toHaveBeenCalledWith(expect.objectContaining({ preserveInputTrackIds: true }));
        expect(seenNoteOnSamples).toEqual([0, 48000, 96000, 144000]);
    });

    it('schedules track-scoped generator output in a narrow later-loop window', async () => {
        const track = midiTrack({
            clips: [midiClip({ endBeat: 8, loopEnabled: true, loopLength: 2 })],
            devices: [{ id: 'y', type: 'yeast' }],
        });
        (trackStore as { value: unknown }).value = { tracks: [track] };
        (midiStore as { value: unknown }).value = {
            notesByClipId: { 'clip-1': [{ id: 'n0', pitch: 60, startBeat: 0, duration: 1, velocity: 100 }] },
        };
        vi.mocked(processYeastMidi).mockResolvedValue([
            {
                timeSamples: 144000,
                timePpq: 6,
                trackId: 'track-1',
                kind: { type: 'noteOn', channel: 0, note: 64, velocity: 90 },
            },
            {
                timeSamples: 168000,
                timePpq: 7,
                trackId: 'track-1',
                kind: { type: 'noteOff', channel: 0, note: 64 },
            },
        ]);

        await scheduleMidiNotes(6, 8, 6, new Set<string>(), [], defaultTransportState, 120);

        expect(processYeastMidi).toHaveBeenCalledTimes(1);
        expect(processYeastMidi).toHaveBeenCalledWith(
            expect.objectContaining({
                blockStartSamples: 144000,
                blockEndSamples: 192000,
                preserveInputTrackIds: true,
            })
        );
        expect(scheduleNote).toHaveBeenCalledTimes(1);
        const scheduled = vi.mocked(scheduleNote).mock.calls[0]!;
        expect(scheduled[2]).toBe(64);
        expect(scheduled[3]).toBe(0);
        expect(scheduled[4]).toBe(0.5);
    });

    it('does not recarry delayed route-owned Yeast output onto a later occurrence', async () => {
        const routeId = 'live-yeast:track-1:clip-1:0';
        const track = midiTrack({
            clips: [midiClip({ endBeat: 8, gain: 0.25, loopEnabled: true, loopLength: 2 })],
            devices: [{ id: 'y', type: 'yeast' }],
        });
        (trackStore as { value: unknown }).value = { tracks: [track] };
        (midiStore as { value: unknown }).value = {
            notesByClipId: {
                'clip-1': [{ id: 'n0', pitch: 60, startBeat: 0.25, duration: 0.25, velocity: 100 }],
            },
        };
        const cancellation = {
            generation: 1,
            discontinuityEpoch: 1,
            isCurrent: () => true,
            yeastRouteLineage: new Map(),
        };
        vi.mocked(processYeastMidi)
            .mockImplementationOnce(({ events }) => Promise.resolve([...events]))
            .mockResolvedValueOnce([
                {
                    timeSamples: 108_000,
                    timePpq: 4.5,
                    durationSamples: 12_000,
                    trackId: routeId,
                    noteInstanceId: `${routeId}:n0`,
                    kind: { type: 'noteOn', channel: 0, note: 60, velocity: 100 },
                },
            ]);

        await scheduleMidiNotes(0, 1, 0, new Set<string>(), [], defaultTransportState, 120, cancellation);
        vi.mocked(scheduleNote).mockClear();
        await scheduleMidiNotes(4, 5, 4, new Set<string>(), [], defaultTransportState, 120, cancellation);

        expect(scheduleNote).not.toHaveBeenCalled();
    });

    // §3 — The Yeast block's beats↔samples conversion must use the tempo map's
    // value at the block, not the flat transport tempo.
    it('uses the tempo map (not flat transport tempo) for Yeast beats↔samples (§3)', async () => {
        const track = midiTrack({ clips: [midiClip()], devices: [{ id: 'y', type: 'yeast' }] });
        (trackStore as { value: unknown }).value = { tracks: [track] };
        (midiStore as { value: unknown }).value = {
            notesByClipId: { 'clip-1': [{ id: 'n0', pitch: 60, startBeat: 1, duration: 1, velocity: 100 }] },
        };
        // Tempo map reports 240bpm at the block; transport.tempo stays at 120.
        (tempoMapStore as { value: unknown }).value = {
            changes: [{ id: 'tempo-0', beat: 0, tempo: 240, curve: 'instant' }],
        };

        let seenNoteOnSample: number | undefined;
        const processYeast = vi.fn<typeof processYeastMidi>(async (input) => {
            seenNoteOnSample = input.events.find((e) => e.kind.type === 'noteOn')?.timeSamples;
            return [...input.events];
        });
        vi.mocked(processYeastMidi).mockImplementation(processYeast);

        await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

        // spb = 240/60 = 4; beat 1 => round(1 * 48000 / 4) = 12000.
        // Flat-tempo (buggy) spb = 120/60 = 2 would give 24000.
        expect(seenNoteOnSample).toBe(12000);
    });

    it('uses integrated samples and drains a spanning note-off in the post-change Worker block', async () => {
        const track = midiTrack({
            clips: [midiClip({ endBeat: 8 })],
            devices: [{ id: 'y', type: 'yeast' }],
        });
        (trackStore as { value: unknown }).value = { tracks: [track] };
        (midiStore as { value: unknown }).value = {
            notesByClipId: {
                'clip-1': [{ id: 'n0', pitch: 60, startBeat: 3, duration: 2, velocity: 100 }],
            },
        };
        (tempoMapStore as { value: unknown }).value = {
            changes: [
                { id: 'tempo-0', beat: 0, tempo: 120, curve: 'instant' },
                { id: 'tempo-1', beat: 4, tempo: 240, curve: 'instant' },
            ],
        };
        type YeastMidiEvent = Awaited<ReturnType<typeof processYeastMidi>>[number];
        const retained: YeastMidiEvent[] = [];
        const processYeast = vi.fn<typeof processYeastMidi>(async (input) => {
            retained.push(...input.events);
            const due = retained.filter((event) => event.timeSamples < input.blockEndSamples);
            const future = retained.filter((event) => event.timeSamples >= input.blockEndSamples);
            retained.splice(0, retained.length, ...future);
            return Promise.resolve(due);
        });
        vi.mocked(processYeastMidi).mockImplementation(processYeast);

        await scheduleMidiNotes(3, 6, 3, new Set<string>(), [], defaultTransportState, 120);

        expect(processYeast).toHaveBeenCalledTimes(2);
        expect(processYeast.mock.calls.map(([input]) => input.blockStartSamples)).toEqual([72000, 96000]);
        expect(processYeast.mock.calls.map(([input]) => input.blockEndSamples)).toEqual([96000, 120000]);
        expect(processYeast.mock.calls.map(([input]) => input.transport)).toEqual([
            expect.objectContaining({ bpm: 120, ppqPosition: 3 }),
            expect.objectContaining({ bpm: 240, ppqPosition: 4 }),
        ]);
        expect(processYeast.mock.calls[0]![0].events.map((event) => event.timeSamples)).toEqual([72000]);
        expect(processYeast.mock.calls[1]![0].events.map((event) => event.timeSamples)).toEqual([108000]);
        expect(retained).toEqual([]);
        expect(scheduleNote).toHaveBeenCalledTimes(1);
        expect(vi.mocked(scheduleNote).mock.calls[0]![4]).toBe(0.75);
    });

    it('feeds each raw event to one owning block while draining a delayed Yeast note once', async () => {
        const track = midiTrack({
            clips: [midiClip({ endBeat: 8 })],
            devices: [{ id: 'y', type: 'yeast' }],
        });
        (trackStore as { value: unknown }).value = { tracks: [track] };
        (midiStore as { value: unknown }).value = {
            notesByClipId: {
                'clip-1': [{ id: 'n0', pitch: 60, startBeat: 3.9, duration: 0.2, velocity: 100 }],
            },
        };
        type YeastMidiEvent = Awaited<ReturnType<typeof processYeastMidi>>[number];
        const retained: YeastMidiEvent[] = [];
        const processYeast = vi.fn<typeof processYeastMidi>((input) => {
            for (const event of input.events) {
                retained.push({
                    ...event,
                    timeSamples: event.timeSamples + 4_800,
                    timePpq: (event.timePpq ?? 0) + 0.2,
                });
            }
            const due = retained.filter((event) => event.timeSamples < input.blockEndSamples);
            const future = retained.filter((event) => event.timeSamples >= input.blockEndSamples);
            retained.splice(0, retained.length, ...future);
            return Promise.resolve(due);
        });
        vi.mocked(processYeastMidi).mockImplementation(processYeast);

        await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);
        await scheduleMidiNotes(4, 8, 4, new Set<string>(), [], defaultTransportState, 120);

        expect(processYeast.mock.calls[0]![0].events.map((event) => event.kind.type)).toEqual(['noteOn']);
        expect(processYeast.mock.calls[1]![0].events.map((event) => event.kind.type)).toEqual(['noteOff']);
        expect(scheduleNote).toHaveBeenCalledTimes(1);
        expect(retained).toEqual([]);
    });

    // audit row 2 — The Yeast transport metadata (bar index, beat-in-bar, time
    // signature) must derive from the time-signature map, the same authority the
    // metronome uses — not the flat transport numerator/denominator. After a
    // mid-project meter change a bar-aware processor would otherwise read the
    // wrong bar while the metronome stays correct.
    it('derives Yeast bar/time-signature metadata from the time-signature map (audit row 2)', async () => {
        const track = midiTrack({ clips: [midiClip({ endBeat: 12 })], devices: [{ id: 'y', type: 'yeast' }] });
        (trackStore as { value: unknown }).value = { tracks: [track] };
        (midiStore as { value: unknown }).value = {
            notesByClipId: { 'clip-1': [{ id: 'n0', pitch: 60, startBeat: 6, duration: 1, velocity: 100 }] },
        };
        // A 3/4 meter from beat 0. transport defaults stay at 4/4 so a flat-numerator
        // reading would disagree with the map.
        (timeSignatureMapStore as { value: unknown }).value = {
            changes: [{ id: 'ts0', beat: 0, numerator: 3, denominator: 4 }],
        };

        let seenTransport: { barIndex: number; beatInBar: number; timeSigNum: number; timeSigDen: number } | undefined;
        const processYeast = vi.fn<typeof processYeastMidi>((input) => {
            seenTransport = input.transport;
            return Promise.resolve([]);
        });
        vi.mocked(processYeastMidi).mockImplementation(processYeast);

        // Block starts at beat 6 — bar 3 (index 2), beat 1 in 3/4. Flat 4/4 (buggy)
        // would report barIndex floor(6/4)=1, beatInBar 6%4=2, timeSigNum 4.
        await scheduleMidiNotes(6, 10, 6, new Set<string>(), [], { ...defaultTransportState }, 120);

        expect(seenTransport).toBeDefined();
        expect(seenTransport!.timeSigNum).toBe(3);
        expect(seenTransport!.timeSigDen).toBe(4);
        expect(seenTransport!.barIndex).toBe(2);
        expect(seenTransport!.beatInBar).toBe(0);
    });

    // §4 — A negative groove offset must clamp a note to the iteration start, not
    // silently drop it (data loss).
    it('clamps a note moved earlier by a negative groove offset instead of dropping it (§4)', async () => {
        const track = midiTrack({ clips: [midiClip()] });
        (trackStore as { value: unknown }).value = { tracks: [track] };
        (midiStore as { value: unknown }).value = {
            notesByClipId: { 'clip-1': [{ id: 'n0', pitch: 60, startBeat: 0, duration: 1, velocity: 100 }] },
        };
        vi.mocked(projectClipMidiEvents).mockImplementation((input) =>
            input.events.map((event) => ({ ...event, startBeat: input.iterationStartBeat }))
        );

        await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

        // Old behaviour: noteStartBeat (-1) < clip.startBeat (0) => dropped.
        // New behaviour: clamped to the iteration start (0) and scheduled.
        expect(scheduleNote).toHaveBeenCalledTimes(1);
        expect(vi.mocked(scheduleNote).mock.calls[0]![2]).toBe(60);
    });

    // audit MD-2 — a recorded MPE note must sound its captured expression on
    // playback, through the same surface the live Web MIDI handlers use.
    describe('MPE per-note expression on scheduled playback', () => {
        function fermenterStripWithNoteCapture() {
            const noteOn = vi.fn();
            vi.mocked(ensureTrackStrip).mockImplementation(
                () =>
                    ({
                        gainNode: {},
                        preFaderTap: { connect: vi.fn() },
                        deviceNodes: [
                            {
                                type: 'fermenter',
                                deviceId: 'device-1',
                                fermenterControls: { noteOn, noteOff: vi.fn(), noteExpression: vi.fn() },
                            },
                        ],
                    }) as never
            );
            return noteOn;
        }

        it('applies the captured pressure, slide and bend at the note own start frame', async () => {
            const noteOn = fermenterStripWithNoteCapture();
            const track = midiTrack({
                clips: [midiClip()],
                devices: [{ id: 'device-1', type: 'fermenter' }],
            });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: {
                    'clip-1': [
                        {
                            id: 'n0',
                            pitch: 64,
                            startBeat: 0,
                            duration: 1,
                            velocity: 100,
                            pressure: 90,
                            slide: 20,
                            pitchBend: -4096,
                            channel: 3,
                        },
                    ],
                },
            };

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(noteOn).toHaveBeenCalledTimes(1);
            const noteSampleFrame = vi.mocked(noteOn).mock.calls[0]![2] as number;
            expect(applyNoteExpression).toHaveBeenCalledTimes(1);
            expect(applyNoteExpression).toHaveBeenCalledWith({
                trackId: 'track-1',
                note: 64,
                channel: 3,
                expression: { pressure: 90, slide: 20, pitchBend: -4096 },
                sampleFrame: noteSampleFrame,
                // This note carries no recorded range, so it plays at the depth
                // it was performed at before RPN 0 was decoded (audit MD-8).
                bendRangeSemitones: 48,
            });
            // The note-on and note-off carry the same member channel, so the
            // engine can address this note rather than the pitch.
            expect(vi.mocked(noteOn).mock.calls[0]![3]).toBe(3);
        });

        it('clamps loaded out-of-range expression to the offline MPE ranges', async () => {
            fermenterStripWithNoteCapture();
            const track = midiTrack({
                clips: [midiClip()],
                devices: [{ id: 'device-1', type: 'fermenter' }],
            });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: {
                    'clip-1': [
                        {
                            id: 'n0',
                            pitch: 64,
                            startBeat: 0,
                            duration: 1,
                            velocity: 100,
                            pressure: 200,
                            slide: -10,
                            pitchBend: 9000,
                            pitchBendRangeSemitones: 200,
                        },
                    ],
                },
            };

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(applyNoteExpression).toHaveBeenCalledWith({
                trackId: 'track-1',
                note: 64,
                channel: 0,
                expression: { pressure: 127, slide: 0, pitchBend: 8191 },
                sampleFrame: expect.any(Number),
                bendRangeSemitones: 127,
            });
        });

        it('passes the same clamped expression to the built-in synth', async () => {
            const track = midiTrack({ clips: [midiClip()] });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: {
                    'clip-1': [
                        {
                            id: 'n0',
                            pitch: 64,
                            startBeat: 0,
                            duration: 1,
                            velocity: 100,
                            pressure: 200,
                            slide: -10,
                            pitchBend: 9000,
                            pitchBendRangeSemitones: 200,
                        },
                    ],
                },
            };

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(vi.mocked(scheduleNote).mock.calls[0]![7]).toEqual({
                pressure: 127,
                slide: 0,
                pitchBend: 8191,
                pitchBendRangeSemitones: 127,
            });
        });

        it('forwards an unexpressive note as three neutral dimensions, never a stale value', async () => {
            fermenterStripWithNoteCapture();
            const track = midiTrack({
                clips: [midiClip()],
                devices: [{ id: 'device-1', type: 'fermenter' }],
            });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: {
                    'clip-1': [{ id: 'n0', pitch: 64, startBeat: 0, duration: 1, velocity: 100 }],
                },
            };

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(applyNoteExpression).toHaveBeenCalledWith({
                trackId: 'track-1',
                note: 64,
                channel: 0,
                expression: { pressure: undefined, slide: undefined, pitchBend: undefined },
                sampleFrame: expect.any(Number),
                // No bend, so no range — this assertion keeps its original
                // exact shape rather than gaining a pinned fallback.
            });
        });

        describe('recorded expression curves', () => {
            function fermenterStripWithControls() {
                const noteOn = vi.fn();
                const noteOff = vi.fn();
                vi.mocked(ensureTrackStrip).mockImplementation(
                    () =>
                        ({
                            gainNode: {},
                            preFaderTap: { connect: vi.fn() },
                            deviceNodes: [
                                {
                                    type: 'fermenter',
                                    deviceId: 'device-1',
                                    fermenterControls: { noteOn, noteOff, noteExpression: vi.fn() },
                                },
                            ],
                        }) as never
                );
                return { noteOn, noteOff };
            }

            function scheduleFermenterNotes(notes: Record<string, unknown>[], clip: Record<string, unknown> = {}) {
                const track = midiTrack({
                    clips: [midiClip(clip)],
                    devices: [{ id: 'device-1', type: 'fermenter' }],
                });
                (trackStore as { value: unknown }).value = { tracks: [track] };
                (midiStore as { value: unknown }).value = { notesByClipId: { 'clip-1': notes } };
            }

            /** What the engine was asked to apply, as frame and expression, in the order it was asked. */
            function appliedExpression() {
                return vi.mocked(applyNoteExpression).mock.calls.map(([input]) => ({
                    sampleFrame: input.sampleFrame,
                    expression: input.expression,
                    bendRangeSemitones: input.bendRangeSemitones,
                }));
            }

            /** The voice each update was addressed to, in the order the engine was asked. */
            function appliedAddress() {
                return vi.mocked(applyNoteExpression).mock.calls.map(([input]) => ({
                    trackId: input.trackId,
                    note: input.note,
                    channel: input.channel,
                }));
            }

            const frameAt = (seconds: number) => Math.round(seconds * 48_000);

            it('addresses every in-window update to the note pitch and channel', async () => {
                fermenterStripWithControls();
                scheduleFermenterNotes([
                    {
                        id: 'n0',
                        pitch: 67,
                        channel: 3,
                        startBeat: 0,
                        duration: 3,
                        velocity: 100,
                        pressure: 10,
                        expression: {
                            pressure: [
                                { offsetBeats: 0.5, value: 40 },
                                { offsetBeats: 1, value: 90 },
                            ],
                        },
                    },
                ]);

                await scheduleMidiNotes(0, 8, 0, new Set<string>(), [], defaultTransportState, 120);

                // The note-on's own update and both curve changes, all posted by this one window.
                const voice = { trackId: 'track-1', note: 67, channel: 3 };
                expect(appliedAddress()).toEqual([voice, voice, voice]);
                expect(appliedExpression().map(({ expression }) => expression.pressure)).toEqual([10, 40, 90]);
            });

            it('addresses a change posted in a later window to the note pitch and channel', async () => {
                fermenterStripWithControls();
                scheduleFermenterNotes([
                    {
                        id: 'n0',
                        pitch: 67,
                        channel: 3,
                        startBeat: 1,
                        duration: 3,
                        velocity: 100,
                        pressure: 10,
                        expression: { pressure: [{ offsetBeats: 1, value: 80 }] },
                    },
                ]);

                await scheduleMidiNotes(0, 1.5, 0, new Set<string>(), [], defaultTransportState, 120);
                expect(appliedExpression().map(({ expression }) => expression.pressure)).toEqual([10]);

                await scheduleMidiNotes(1.5, 3, 1.5, new Set<string>(), [], defaultTransportState, 120);

                // The second update is the change the first window parked, posted by the second.
                const voice = { trackId: 'track-1', note: 67, channel: 3 };
                expect(appliedExpression().map(({ expression }) => expression.pressure)).toEqual([10, 80]);
                expect(appliedAddress()).toEqual([voice, voice]);
            });

            it('applies each point at its own frame, across a tempo change inside the note', async () => {
                const { noteOn, noteOff } = fermenterStripWithControls();
                // 120 BPM to beat 2, 60 BPM after: beats 1 to 4 span 3 s, and
                // the points at beats 1.5, 2.5 and 3.5 sit at 0.75 s, 1.5 s and 2.5 s.
                (tempoMapStore as { value: unknown }).value = {
                    changes: [
                        { id: 'tempo-0', beat: 0, tempo: 120, curve: 'instant' },
                        { id: 'tempo-1', beat: 2, tempo: 60, curve: 'instant' },
                    ],
                };
                scheduleFermenterNotes([
                    {
                        id: 'n0',
                        pitch: 64,
                        startBeat: 1,
                        duration: 3,
                        velocity: 100,
                        pressure: 10,
                        slide: 64,
                        pitchBend: 1000,
                        pitchBendRangeSemitones: 12,
                        expression: {
                            pressure: [
                                { offsetBeats: 0.5, value: 40 },
                                { offsetBeats: 1.5, value: 90 },
                                { offsetBeats: 2.5, value: 20 },
                            ],
                        },
                    },
                ]);

                await scheduleMidiNotes(0, 8, 0, new Set<string>(), [], defaultTransportState, 120);

                const carried = { slide: 64, pitchBend: 1000 };
                expect(appliedExpression()).toEqual([
                    { sampleFrame: frameAt(0.5), expression: { pressure: 10, ...carried }, bendRangeSemitones: 12 },
                    { sampleFrame: frameAt(0.75), expression: { pressure: 40, ...carried }, bendRangeSemitones: 12 },
                    { sampleFrame: frameAt(1.5), expression: { pressure: 90, ...carried }, bendRangeSemitones: 12 },
                    { sampleFrame: frameAt(2.5), expression: { pressure: 20, ...carried }, bendRangeSemitones: 12 },
                ]);
                expect(noteOff.mock.calls[0]![1]).toBe(frameAt(3));
                // The note-on is queued ahead of the first update at its frame.
                expect(noteOn.mock.calls[0]![2]).toBe(frameAt(0.5));
                expect(noteOn.mock.invocationCallOrder[0]).toBeLessThan(
                    vi.mocked(applyNoteExpression).mock.invocationCallOrder[0]!
                );
            });

            it('plays the curve of a note recorded without any note-on expression', async () => {
                // Aftertouch that arrives after key-down records a curve on a note whose key-down carried no
                // pressure, slide or bend, so the note has no scalars to gate the curve on.
                fermenterStripWithControls();
                scheduleFermenterNotes([
                    {
                        id: 'n0',
                        pitch: 64,
                        startBeat: 1,
                        duration: 3,
                        velocity: 100,
                        expression: {
                            pressure: [
                                { offsetBeats: 0.5, value: 40 },
                                { offsetBeats: 1.5, value: 90 },
                            ],
                        },
                    },
                ]);

                await scheduleMidiNotes(0, 8, 0, new Set<string>(), [], defaultTransportState, 120);

                expect(
                    appliedExpression().map(({ sampleFrame, expression }) => [sampleFrame, expression.pressure])
                ).toEqual([
                    // The note-on's own update is neutral, as for any note without expression.
                    [frameAt(0.5), undefined],
                    [frameAt(0.75), 40],
                    [frameAt(1.25), 90],
                ]);
            });

            it('places each point at the compensated note-on frame plus its own offset', async () => {
                const { noteOn } = fermenterStripWithControls();
                // The track's plugin delay moves the whole note, so a point keeps its offset from the note-on.
                vi.mocked(getCompensationDelay).mockReturnValue(0.05);
                scheduleFermenterNotes([
                    {
                        id: 'n0',
                        pitch: 64,
                        startBeat: 1,
                        duration: 2,
                        velocity: 100,
                        pressure: 10,
                        expression: {
                            // Closer to the note-on than the compensation is, so a point that missed the
                            // delay would land before the note it belongs to.
                            pressure: [
                                { offsetBeats: 0.05, value: 40 },
                                { offsetBeats: 0.5, value: 90 },
                            ],
                        },
                    },
                ]);

                await scheduleMidiNotes(0, 8, 0, new Set<string>(), [], defaultTransportState, 120);

                const noteOnFrame = frameAt(0.5 + 0.05);
                expect(noteOn.mock.calls[0]![2]).toBe(noteOnFrame);
                // A beat is 24 000 frames at 120 BPM: the offsets are 1 200 and 12 000 frames.
                expect(
                    appliedExpression().map(({ sampleFrame, expression }) => [sampleFrame, expression.pressure])
                ).toEqual([
                    [noteOnFrame, 10],
                    [noteOnFrame + 1_200, 40],
                    [noteOnFrame + 12_000, 90],
                ]);
                expect(noteOn.mock.invocationCallOrder[0]).toBeLessThan(
                    vi.mocked(applyNoteExpression).mock.invocationCallOrder[0]!
                );
            });

            it('carries the dimension that did not move at each point', async () => {
                fermenterStripWithControls();
                scheduleFermenterNotes([
                    {
                        id: 'n0',
                        pitch: 64,
                        startBeat: 0,
                        duration: 2,
                        velocity: 100,
                        pressure: 10,
                        slide: 64,
                        expression: {
                            pressure: [
                                { offsetBeats: 0.5, value: 40 },
                                { offsetBeats: 1, value: 90 },
                            ],
                            pitchBend: [{ offsetBeats: 0.25, value: 1000 }],
                        },
                    },
                ]);

                await scheduleMidiNotes(0, 8, 0, new Set<string>(), [], defaultTransportState, 120);

                expect(appliedExpression().map(({ expression }) => expression)).toEqual([
                    { pressure: 10, slide: 64, pitchBend: undefined },
                    { pressure: 10, slide: 64, pitchBend: 1000 },
                    { pressure: 40, slide: 64, pitchBend: 1000 },
                    { pressure: 90, slide: 64, pitchBend: 1000 },
                ]);
            });

            it('merges a point on the start frame into the start event', async () => {
                fermenterStripWithControls();
                scheduleFermenterNotes([
                    {
                        id: 'n0',
                        pitch: 64,
                        startBeat: 1,
                        duration: 2,
                        velocity: 100,
                        pressure: 10,
                        expression: {
                            pressure: [
                                { offsetBeats: 1e-6, value: 70 },
                                { offsetBeats: 1, value: 90 },
                            ],
                        },
                    },
                ]);

                await scheduleMidiNotes(0, 8, 0, new Set<string>(), [], defaultTransportState, 120);

                expect(
                    appliedExpression().map(({ sampleFrame, expression }) => [sampleFrame, expression.pressure])
                ).toEqual([
                    [frameAt(0.5), 70],
                    [frameAt(1), 90],
                ]);
            });

            it('posts nothing at or after the frame the release is posted on', async () => {
                const { noteOff } = fermenterStripWithControls();
                // The loop ends the note after one beat, so the points at
                // beats 1.5 and 2 of the recording never play.
                scheduleFermenterNotes(
                    [
                        {
                            id: 'n0',
                            pitch: 64,
                            startBeat: 0,
                            duration: 3,
                            velocity: 100,
                            pressure: 10,
                            expression: {
                                pressure: [
                                    { offsetBeats: 0.5, value: 40 },
                                    { offsetBeats: 1, value: 90 },
                                    { offsetBeats: 2, value: 20 },
                                ],
                            },
                        },
                    ],
                    { endBeat: 1 }
                );
                vi.mocked(projectClipMidiEvents).mockImplementation((input) =>
                    input.events.map((event) => ({ ...event, duration: 1 }))
                );

                await scheduleMidiNotes(0, 8, 0, new Set<string>(), [], defaultTransportState, 120);

                const releaseFrame = noteOff.mock.calls[0]![1] as number;
                expect(releaseFrame).toBe(frameAt(0.5));
                expect(appliedExpression().map(({ sampleFrame }) => sampleFrame)).toEqual([0, frameAt(0.25)]);
                expect(appliedExpression().every(({ sampleFrame }) => (sampleFrame ?? 0) < releaseFrame)).toBe(true);
            });

            it('moves the points with a grooved note on each pass of a looped clip', async () => {
                const { noteOn } = fermenterStripWithControls();
                // The groove pushes every note a quarter beat late.
                vi.mocked(projectClipMidiEvents).mockImplementation((input) =>
                    input.events.map((event) => ({
                        ...event,
                        startBeat: input.iterationStartBeat + event.startBeat - input.midiOffsetBeats + 0.25,
                    }))
                );
                scheduleFermenterNotes(
                    [
                        {
                            id: 'n0',
                            pitch: 64,
                            startBeat: 0.5,
                            duration: 1,
                            velocity: 100,
                            pressure: 10,
                            expression: { pressure: [{ offsetBeats: 0.5, value: 80 }] },
                        },
                    ],
                    { loopEnabled: true, loopLength: 2 }
                );

                await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

                // Passes start at beats 0 and 2: the notes sound at 0.75 and
                // 2.75, their curve points half a beat after.
                expect(noteOn.mock.calls.map((call) => call[2])).toEqual([frameAt(0.375), frameAt(1.375)]);
                expect(
                    appliedExpression().map(({ sampleFrame, expression }) => [sampleFrame, expression.pressure])
                ).toEqual([
                    [frameAt(0.375), 10],
                    [frameAt(0.625), 80],
                    [frameAt(1.375), 10],
                    [frameAt(1.625), 80],
                ]);
            });

            /** The points of one curve, one every `spacingBeats`, valued by their index so each is distinct. */
            function denseCurve(count: number, spacingBeats: number) {
                return Array.from({ length: count }, (_, index) => ({
                    offsetBeats: (index + 1) * spacingBeats,
                    value: index % 128,
                }));
            }

            it('posts each change in the window that contains it, not with the note', async () => {
                fermenterStripWithControls();
                scheduleFermenterNotes([
                    {
                        id: 'n0',
                        pitch: 64,
                        startBeat: 1,
                        duration: 3,
                        velocity: 100,
                        pressure: 10,
                        expression: { pressure: [{ offsetBeats: 1, value: 80 }] },
                    },
                ]);

                // The point at beat 2 lies in the second window, though the note starts in the first.
                await scheduleMidiNotes(0, 1.5, 0, new Set<string>(), [], defaultTransportState, 120);
                expect(appliedExpression().map(({ expression }) => expression.pressure)).toEqual([10]);

                await scheduleMidiNotes(1.5, 3, 1.5, new Set<string>(), [], defaultTransportState, 120);
                expect(appliedExpression().map(({ expression }) => expression.pressure)).toEqual([10, 80]);
                expect(appliedExpression().map(({ sampleFrame }) => sampleFrame)).toEqual([frameAt(0.5), frameAt(1)]);
            });

            it('posts only the in-window changes of a recording-capped curve on each call', async () => {
                const { noteOff } = fermenterStripWithControls();
                // A full recording: 4096 points over a 16-beat note, 256 to a beat.
                scheduleFermenterNotes(
                    [
                        {
                            id: 'n0',
                            pitch: 64,
                            startBeat: 0,
                            duration: 16,
                            velocity: 100,
                            pressure: 10,
                            expression: { pressure: denseCurve(4095, 16 / 4096) },
                        },
                    ],
                    { endBeat: 16 }
                );

                const perCall: number[] = [];
                for (let fromBeat = 0; fromBeat < 16; fromBeat += 1) {
                    const before = vi.mocked(applyNoteExpression).mock.calls.length;
                    await scheduleMidiNotes(
                        fromBeat,
                        fromBeat + 1,
                        fromBeat,
                        new Set<string>(),
                        [],
                        defaultTransportState,
                        120
                    );
                    perCall.push(vi.mocked(applyNoteExpression).mock.calls.length - before);
                }

                // The first window carries the note-on's own update and its 256 points (the one on beat 1 belongs
                // to the second); no call carries more than a beat's share.
                expect(perCall[0]).toBe(1 + 255);
                expect(Math.max(...perCall)).toBeLessThanOrEqual(256 + 1);
                expect(perCall.reduce((sum, count) => sum + count, 0)).toBe(1 + 4095);
                // Every change lands before the release the first call posted.
                const releaseFrame = noteOff.mock.calls[0]![1] as number;
                expect(appliedExpression().every(({ sampleFrame }) => (sampleFrame ?? 0) < releaseFrame)).toBe(true);
            });

            it('never posts more than the window share of a dense chord', async () => {
                fermenterStripWithControls();
                const chord = [60, 64, 67].map((pitch) => ({
                    id: `n${pitch}`,
                    pitch,
                    startBeat: 0,
                    duration: 16,
                    velocity: 100,
                    pressure: 10,
                    expression: { pressure: denseCurve(4095, 16 / 4096) },
                }));
                scheduleFermenterNotes(chord, { endBeat: 16 });

                // A look-ahead window of a tenth of a second at 120 BPM is a fifth of a beat.
                const windowBeats = 0.2;
                const postedPerCall: number[] = [];
                for (let fromBeat = 0; fromBeat < 16; fromBeat += windowBeats) {
                    const before = vi.mocked(applyNoteExpression).mock.calls.length;
                    await scheduleMidiNotes(
                        fromBeat,
                        fromBeat + windowBeats,
                        fromBeat,
                        new Set<string>(),
                        [],
                        defaultTransportState,
                        120
                    );
                    postedPerCall.push(vi.mocked(applyNoteExpression).mock.calls.length - before);
                }

                // 256 points a beat make about 51 a window per note; the notes' three start updates ride in the first.
                expect(Math.max(...postedPerCall)).toBeLessThanOrEqual(3 * 52 + 3);
                expect(postedPerCall.reduce((sum, count) => sum + count, 0)).toBe(3 * 4096);
            });

            it('posts no change for a note a seek lands inside, which the window never started', async () => {
                fermenterStripWithControls();
                scheduleFermenterNotes([
                    {
                        id: 'n0',
                        pitch: 64,
                        startBeat: 1,
                        duration: 3,
                        velocity: 100,
                        pressure: 10,
                        expression: { pressure: [{ offsetBeats: 1.5, value: 80 }] },
                    },
                ]);

                // Playback begins at beat 2, inside the note: nothing starts it, so nothing bends it.
                await scheduleMidiNotes(2, 3, 2, new Set<string>(), [], defaultTransportState, 120);
                await scheduleMidiNotes(3, 4, 3, new Set<string>(), [], defaultTransportState, 120);

                expect(applyNoteExpression).not.toHaveBeenCalled();
            });

            it('drops the changes of a started note when playback stops', async () => {
                fermenterStripWithControls();
                scheduleFermenterNotes([
                    {
                        id: 'n0',
                        pitch: 64,
                        startBeat: 0,
                        duration: 4,
                        velocity: 100,
                        pressure: 10,
                        expression: { pressure: [{ offsetBeats: 2, value: 80 }] },
                    },
                ]);

                await scheduleMidiNotes(0, 1, 0, new Set<string>(), [], defaultTransportState, 120);
                // The stop door of the scheduler is the one that forgets what a playback parked.
                disposePlayheadScheduler();
                await scheduleMidiNotes(1, 3, 1, new Set<string>(), [], defaultTransportState, 120);

                expect(appliedExpression().map(({ expression }) => expression.pressure)).toEqual([10]);
            });

            it('drops the changes of a started note when a window opens at a relocation', async () => {
                fermenterStripWithControls();
                scheduleFermenterNotes([
                    {
                        id: 'n0',
                        pitch: 64,
                        startBeat: 0.5,
                        duration: 4,
                        velocity: 100,
                        pressure: 10,
                        expression: { pressure: [{ offsetBeats: 1.5, value: 80 }] },
                    },
                ]);

                await scheduleMidiNotes(0, 1, 0, new Set<string>(), [], defaultTransportState, 120);
                // Playback jumps back past the note's start; the beat 2 change was parked for the old position.
                await scheduleMidiNotes(
                    1.5,
                    2.5,
                    1.5,
                    new Set<string>(),
                    [],
                    defaultTransportState,
                    120,
                    undefined,
                    true
                );

                expect(appliedExpression().map(({ expression }) => expression.pressure)).toEqual([10]);
            });

            it('gives a note the expression in force when its track resumes, never the skipped change late', async () => {
                fermenterStripWithControls();
                scheduleFermenterNotes(
                    [
                        {
                            id: 'n0',
                            pitch: 64,
                            startBeat: 0,
                            duration: 6,
                            velocity: 100,
                            pressure: 10,
                            expression: {
                                pressure: [
                                    { offsetBeats: 2, value: 80 },
                                    { offsetBeats: 4.5, value: 90 },
                                ],
                            },
                        },
                    ],
                    { endBeat: 8 }
                );

                await scheduleMidiNotes(0, 1, 0, new Set<string>(), [], defaultTransportState, 120);
                // The windows through beat 3 were not run for this track. The beat 2 change is not posted at its
                // own frame, which has passed, but the held note must not stay on the pressure it had before it.
                await scheduleMidiNotes(3, 5, 3, new Set<string>(), [], defaultTransportState, 120);

                expect(appliedExpression().map(({ expression }) => expression.pressure)).toEqual([10, 80, 90]);
            });

            it('chases a held note to the expression in force at the window a muted track resumes in', async () => {
                fermenterStripWithControls();
                scheduleFermenterNotes(
                    [
                        {
                            id: 'n0',
                            pitch: 64,
                            startBeat: 0,
                            duration: 6,
                            velocity: 100,
                            pressure: 10,
                            expression: {
                                pressure: [
                                    { offsetBeats: 2, value: 80 },
                                    { offsetBeats: 4.5, value: 90 },
                                ],
                            },
                        },
                    ],
                    { endBeat: 8 }
                );
                const setMuted = (muted: boolean) => {
                    (trackStore as { value: unknown }).value = {
                        tracks: [
                            midiTrack({
                                muted,
                                clips: [midiClip({ endBeat: 8 })],
                                devices: [{ id: 'device-1', type: 'fermenter' }],
                            }),
                        ],
                    };
                };

                // The track's plugin delay moves everything it plays, the chase included.
                vi.mocked(getCompensationDelay).mockImplementation((trackId) => (trackId === 'track-1' ? 0.05 : 0));

                await scheduleMidiNotes(0, 1, 0, new Set<string>(), [], defaultTransportState, 120);
                setMuted(true);
                await scheduleMidiNotes(1, 3, 0, new Set<string>(), [], defaultTransportState, 120);
                setMuted(false);
                await scheduleMidiNotes(3, 5, 0, new Set<string>(), [], defaultTransportState, 120);

                // The beat 2 change fell in the muted window: it is posted once, at the frame beat 3 opens the
                // window on (not at its own, passed, frame), then the window's own beat 4.5 change follows.
                expect(
                    appliedExpression().map(({ sampleFrame, expression }) => [sampleFrame, expression.pressure])
                ).toEqual([
                    [frameAt(0.05), 10],
                    [frameAt(1.5 + 0.05), 80],
                    [frameAt(2.25 + 0.05), 90],
                ]);
            });

            it('chases a held note to the expression in force at the window a disabled track is enabled in', async () => {
                fermenterStripWithControls();
                scheduleFermenterNotes(
                    [
                        {
                            id: 'n0',
                            pitch: 64,
                            startBeat: 0,
                            duration: 6,
                            velocity: 100,
                            pressure: 10,
                            expression: {
                                pressure: [
                                    { offsetBeats: 2, value: 80 },
                                    { offsetBeats: 4.5, value: 90 },
                                ],
                            },
                        },
                    ],
                    { endBeat: 8 }
                );
                const setDisabled = (disabled: boolean) => {
                    (trackStore as { value: unknown }).value = {
                        tracks: [
                            midiTrack({
                                disabled,
                                clips: [midiClip({ endBeat: 8 })],
                                devices: [{ id: 'device-1', type: 'fermenter' }],
                            }),
                        ],
                    };
                };

                // The track's plugin delay moves everything it plays, the chase included.
                vi.mocked(getCompensationDelay).mockImplementation((trackId) => (trackId === 'track-1' ? 0.05 : 0));

                await scheduleMidiNotes(0, 1, 0, new Set<string>(), [], defaultTransportState, 120);
                setDisabled(true);
                await scheduleMidiNotes(1, 3, 0, new Set<string>(), [], defaultTransportState, 120);
                setDisabled(false);
                await scheduleMidiNotes(3, 5, 0, new Set<string>(), [], defaultTransportState, 120);

                expect(
                    appliedExpression().map(({ sampleFrame, expression }) => [sampleFrame, expression.pressure])
                ).toEqual([
                    [frameAt(0.05), 10],
                    [frameAt(1.5 + 0.05), 80],
                    [frameAt(2.25 + 0.05), 90],
                ]);
            });

            it('posts a chase after the note-ons that share its frame, as an update follows its note-on', async () => {
                const { noteOn } = fermenterStripWithControls();
                scheduleFermenterNotes(
                    [
                        {
                            id: 'held',
                            pitch: 64,
                            startBeat: 0,
                            duration: 6,
                            velocity: 100,
                            pressure: 10,
                            expression: { pressure: [{ offsetBeats: 2, value: 80 }] },
                        },
                        { id: 'struck', pitch: 67, startBeat: 3, duration: 1, velocity: 100, pressure: 20 },
                    ],
                    { endBeat: 8 }
                );

                await scheduleMidiNotes(0, 1, 0, new Set<string>(), [], defaultTransportState, 120);
                await scheduleMidiNotes(3, 5, 0, new Set<string>(), [], defaultTransportState, 120);

                // The chase of the held note and the note struck on beat 3 share a frame; the held note's chase
                // is taken first, but the engine must still receive the note-on ahead of it.
                const struckNoteOn = noteOn.mock.invocationCallOrder[1]!;
                const chase = vi
                    .mocked(applyNoteExpression)
                    .mock.calls.findIndex(([input]) => input.note === 64 && input.expression.pressure === 80);
                expect(noteOn.mock.calls[1]![0]).toBe(67);
                expect(struckNoteOn).toBeLessThan(vi.mocked(applyNoteExpression).mock.invocationCallOrder[chase]!);
            });

            it('posts nothing for a held note released before the window its track resumes in', async () => {
                fermenterStripWithControls();
                scheduleFermenterNotes(
                    [
                        {
                            id: 'n0',
                            pitch: 64,
                            startBeat: 0,
                            duration: 2.5,
                            velocity: 100,
                            pressure: 10,
                            expression: { pressure: [{ offsetBeats: 2, value: 80 }] },
                        },
                    ],
                    { endBeat: 8 }
                );

                await scheduleMidiNotes(0, 1, 0, new Set<string>(), [], defaultTransportState, 120);
                // The note was released at beat 2.5, while the track did not run: nothing addresses it at beat 3.
                await scheduleMidiNotes(3, 5, 0, new Set<string>(), [], defaultTransportState, 120);

                expect(appliedExpression().map(({ expression }) => expression.pressure)).toEqual([10]);
            });

            it('drops the parked changes of a note whose instrument was bypassed mid-note', async () => {
                fermenterStripWithControls();
                scheduleFermenterNotes(
                    [
                        {
                            id: 'n0',
                            pitch: 64,
                            startBeat: 0,
                            duration: 6,
                            velocity: 100,
                            pressure: 10,
                            expression: { pressure: [{ offsetBeats: 4.5, value: 90 }] },
                        },
                    ],
                    { endBeat: 8 }
                );
                const setBypassed = (bypassed: boolean) => {
                    (trackStore as { value: unknown }).value = {
                        tracks: [
                            midiTrack({
                                clips: [midiClip({ endBeat: 8 })],
                                devices: [{ id: 'device-1', type: 'fermenter', bypassed }],
                            }),
                        ],
                    };
                };

                await scheduleMidiNotes(0, 1, 0, new Set<string>(), [], defaultTransportState, 120);
                // The bypass sends allNotesOff outside the transport teardown: the note is gone.
                setBypassed(true);
                await scheduleMidiNotes(1, 2, 0, new Set<string>(), [], defaultTransportState, 120);
                setBypassed(false);
                await scheduleMidiNotes(2, 5, 0, new Set<string>(), [], defaultTransportState, 120);

                expect(appliedExpression().map(({ expression }) => expression.pressure)).toEqual([10]);
            });

            it('drops the parked changes of a note bypassed while its track was muted, which the unmute must not chase', async () => {
                fermenterStripWithControls();
                scheduleFermenterNotes(
                    [
                        {
                            id: 'n0',
                            pitch: 64,
                            startBeat: 0,
                            duration: 6,
                            velocity: 100,
                            pressure: 10,
                            expression: {
                                pressure: [
                                    { offsetBeats: 2, value: 80 },
                                    { offsetBeats: 4.5, value: 90 },
                                ],
                            },
                        },
                    ],
                    { endBeat: 8 }
                );
                const setState = (muted: boolean, bypassed: boolean) => {
                    (trackStore as { value: unknown }).value = {
                        tracks: [
                            midiTrack({
                                muted,
                                clips: [midiClip({ endBeat: 8 })],
                                devices: [{ id: 'device-1', type: 'fermenter', bypassed }],
                            }),
                        ],
                    };
                };

                await scheduleMidiNotes(0, 1, 0, new Set<string>(), [], defaultTransportState, 120);
                setState(true, true);
                await scheduleMidiNotes(1, 3, 0, new Set<string>(), [], defaultTransportState, 120);
                setState(false, false);
                await scheduleMidiNotes(3, 5, 0, new Set<string>(), [], defaultTransportState, 120);

                expect(appliedExpression().map(({ expression }) => expression.pressure)).toEqual([10]);
            });

            it('drops the parked changes of a note when the instrument is swapped mid-note', async () => {
                fermenterStripWithControls();
                scheduleFermenterNotes(
                    [
                        {
                            id: 'n0',
                            pitch: 64,
                            startBeat: 0,
                            duration: 6,
                            velocity: 100,
                            pressure: 10,
                            expression: { pressure: [{ offsetBeats: 4.5, value: 90 }] },
                        },
                    ],
                    { endBeat: 8 }
                );

                await scheduleMidiNotes(0, 1, 0, new Set<string>(), [], defaultTransportState, 120);
                // The new instrument voiced no note: the strip carries a node for it, as the engine would build.
                vi.mocked(ensureTrackStrip).mockImplementation(
                    () =>
                        ({
                            gainNode: {},
                            preFaderTap: { connect: vi.fn() },
                            deviceNodes: [
                                {
                                    type: 'fermenter',
                                    deviceId: 'device-2',
                                    fermenterControls: { noteOn: vi.fn(), noteOff: vi.fn(), noteExpression: vi.fn() },
                                },
                            ],
                        }) as never
                );
                (trackStore as { value: unknown }).value = {
                    tracks: [
                        midiTrack({
                            clips: [midiClip({ endBeat: 8 })],
                            devices: [{ id: 'device-2', type: 'fermenter' }],
                        }),
                    ],
                };
                await scheduleMidiNotes(1, 5, 0, new Set<string>(), [], defaultTransportState, 120);

                expect(appliedExpression().map(({ expression }) => expression.pressure)).toEqual([10]);
            });

            it('posts none of a note’s changes at or after the frame the loop seam ends its pass', async () => {
                fermenterStripWithControls();
                // The transport loops beats 0 to 4. Note A starts at beat 3 and its curve runs three beats past
                // the seam; note B starts at the loop start on the same pitch and channel.
                scheduleFermenterNotes(
                    [
                        {
                            id: 'a',
                            pitch: 64,
                            startBeat: 3,
                            duration: 4,
                            velocity: 100,
                            pressure: 10,
                            expression: {
                                pressure: [
                                    { offsetBeats: 0.5, value: 40 },
                                    { offsetBeats: 1.5, value: 50 },
                                    { offsetBeats: 2.5, value: 60 },
                                    { offsetBeats: 3.5, value: 70 },
                                ],
                            },
                        },
                        { id: 'b', pitch: 64, startBeat: 0, duration: 1, velocity: 100, pressure: 33 },
                    ],
                    { endBeat: 8 }
                );

                // The dying pass ends at the seam; the incoming pass opens at the loop start on the audio clock's
                // seam instant (beat 4 is half a second after beat 3 at 120 BPM).
                await scheduleMidiNotes(3, 4, 3, new Set<string>(), [], defaultTransportState, 120);
                vi.mocked(getCurrentTime).mockReturnValue(0.5);
                await scheduleMidiNotes(0, 1, 0, new Set<string>(), [], defaultTransportState, 120, undefined, true);
                // The incoming pass goes on through the beats where the dying pass's note had changes left.
                vi.mocked(getCurrentTime).mockReturnValue(1);
                await scheduleMidiNotes(1, 3, 1, new Set<string>(), [], defaultTransportState, 120);

                const seamFrame = frameAt(0.5);
                const pressures = appliedExpression().map(({ sampleFrame, expression }) => [
                    sampleFrame,
                    expression.pressure,
                ]);
                // B's own start is the only update at or after the seam instant, and A's one change before it stays.
                expect(pressures.filter(([sampleFrame]) => (sampleFrame ?? 0) >= seamFrame)).toEqual([[seamFrame, 33]]);
                expect(pressures).toEqual([
                    [frameAt(0), 10],
                    [frameAt(0.25), 40],
                    [seamFrame, 33],
                ]);
            });

            // The export's case for the same track (scheduleTrackClips.spec.ts, "plays the curves of a note a Yeast
            // track plays, as live playback does"): Yeast hands the note's template, curves included, to the notes it
            // plays, and both routes place the same updates on the same frames.
            it('plays the curves of a note a Yeast track plays, as the export does', async () => {
                const { noteOn } = fermenterStripWithControls();
                const track = midiTrack({
                    clips: [midiClip()],
                    devices: [
                        { id: 'y', type: 'yeast' },
                        { id: 'device-1', type: 'fermenter' },
                    ],
                });
                (trackStore as { value: unknown }).value = { tracks: [track] };
                (midiStore as { value: unknown }).value = {
                    notesByClipId: {
                        'clip-1': [
                            {
                                id: 'n0',
                                pitch: 64,
                                startBeat: 1,
                                duration: 2,
                                velocity: 100,
                                pressure: 10,
                                expression: {
                                    pressure: [
                                        { offsetBeats: 0.5, value: 40 },
                                        { offsetBeats: 1, value: 90 },
                                    ],
                                },
                            },
                        ],
                    },
                };

                await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

                expect(noteOn.mock.calls.map((call) => call[2])).toEqual([frameAt(0.5)]);
                expect(
                    appliedExpression().map(({ sampleFrame, expression }) => [sampleFrame, expression.pressure])
                ).toEqual([
                    [frameAt(0.5), 10],
                    [frameAt(0.75), 40],
                    [frameAt(1), 90],
                ]);
            });

            // The export's case: scheduleTrackClips.spec.ts, "posts no curve for a note a Yeast track generates".
            it('posts no curve for a note a Yeast track generates, which no curve was recorded on', async () => {
                const { noteOn } = fermenterStripWithControls();
                const routeId = 'live-yeast:track-1:clip-1:0';
                const track = midiTrack({
                    clips: [midiClip()],
                    devices: [
                        { id: 'y', type: 'yeast' },
                        { id: 'device-1', type: 'fermenter' },
                    ],
                });
                (trackStore as { value: unknown }).value = { tracks: [track] };
                (midiStore as { value: unknown }).value = {
                    notesByClipId: {
                        'clip-1': [
                            {
                                id: 'n0',
                                pitch: 64,
                                startBeat: 1,
                                duration: 2,
                                velocity: 100,
                                pressure: 10,
                                expression: {
                                    pressure: [
                                        { offsetBeats: 0.5, value: 40 },
                                        { offsetBeats: 1, value: 90 },
                                    ],
                                },
                            },
                        ],
                    },
                };
                // An arpeggiator step: a fresh instance and another pitch, struck while the source note is held.
                vi.mocked(processYeastMidi).mockImplementation(({ events }) =>
                    Promise.resolve([
                        ...events,
                        {
                            timeSamples: frameAt(1.5),
                            timePpq: 3,
                            durationSamples: frameAt(0.5),
                            trackId: routeId,
                            noteInstanceId: 'arp-step-1',
                            kind: { type: 'noteOn', channel: 0, note: 71, velocity: 100 },
                        },
                    ])
                );

                await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

                expect(noteOn.mock.calls.map((call) => [call[0], call[2]])).toEqual([
                    [64, frameAt(0.5)],
                    [71, frameAt(1.5)],
                ]);
                const generatedUpdates = vi
                    .mocked(applyNoteExpression)
                    .mock.calls.map(([input]) => input)
                    .filter((input) => input.note === 71);
                expect(generatedUpdates.map((input) => [input.sampleFrame, input.expression.pressure])).toEqual([
                    [frameAt(1.5), 10],
                ]);
                expect(appliedAddress().filter((address) => address.note === 64)).toHaveLength(3);
            });

            describe('from the note’s own start when a cut took its head off', () => {
                beforeEach(() => {
                    vi.mocked(projectClipMidiEvents).mockImplementation(realMidiUseCases.projectClipMidiEvents);
                });

                it('measures offsets from the uncut start of a note held past a trimmed clip head', async () => {
                    fermenterStripWithControls();
                    // The clip's head is one beat into a note held for four, with pressure points at offsets 0.5 and 2.
                    scheduleFermenterNotes(
                        [
                            {
                                id: 'n0',
                                pitch: 64,
                                startBeat: 1,
                                duration: 4,
                                velocity: 100,
                                pressure: 10,
                                expression: {
                                    pressure: [
                                        { offsetBeats: 0.5, value: 40 },
                                        { offsetBeats: 2, value: 90 },
                                    ],
                                },
                            },
                        ],
                        { startBeat: 0, endBeat: 8, midiOffsetBeats: 2 }
                    );

                    await scheduleMidiNotes(0, 8, 0, new Set<string>(), [], defaultTransportState, 120);

                    // The note began at beat -1 of the clip, so the point at 0.5 passed before the head and is the
                    // note-on's own value, and the point at 2 sounds one beat in.
                    expect(
                        appliedExpression().map(({ sampleFrame, expression }) => [sampleFrame, expression.pressure])
                    ).toEqual([
                        [frameAt(0), 40],
                        [frameAt(0.5), 90],
                    ]);
                });

                it('starts a note held past a trimmed clip head on the last point the cut passed', async () => {
                    fermenterStripWithControls();
                    // Two points, at offsets 0.25 and 0.5, lie behind the head, which is one beat into the note.
                    scheduleFermenterNotes(
                        [
                            {
                                id: 'n0',
                                pitch: 64,
                                startBeat: 1,
                                duration: 4,
                                velocity: 100,
                                pressure: 10,
                                expression: {
                                    pressure: [
                                        { offsetBeats: 0.25, value: 40 },
                                        { offsetBeats: 0.5, value: 60 },
                                        { offsetBeats: 2, value: 90 },
                                    ],
                                },
                            },
                        ],
                        { startBeat: 0, endBeat: 8, midiOffsetBeats: 2 }
                    );

                    await scheduleMidiNotes(0, 8, 0, new Set<string>(), [], defaultTransportState, 120);

                    expect(
                        appliedExpression().map(({ sampleFrame, expression }) => [sampleFrame, expression.pressure])
                    ).toEqual([
                        [frameAt(0), 60],
                        [frameAt(0.5), 90],
                    ]);
                });

                // The export's case for the same track (scheduleTrackClips.spec.ts, "measures offsets from the uncut start
                // of a note a Yeast track plays past a trimmed clip head"): Yeast sees the note from the clip's head, and
                // the curve is still measured from where the note began.
                it('measures the curve of a Yeast note held past a trimmed clip head from the uncut start', async () => {
                    fermenterStripWithControls();
                    const track = midiTrack({
                        clips: [midiClip({ startBeat: 0, endBeat: 8, midiOffsetBeats: 2 })],
                        devices: [
                            { id: 'y', type: 'yeast' },
                            { id: 'device-1', type: 'fermenter' },
                        ],
                    });
                    (trackStore as { value: unknown }).value = { tracks: [track] };
                    (midiStore as { value: unknown }).value = {
                        notesByClipId: {
                            'clip-1': [
                                {
                                    id: 'n0',
                                    pitch: 64,
                                    startBeat: 1,
                                    duration: 4,
                                    velocity: 100,
                                    pressure: 10,
                                    expression: {
                                        pressure: [
                                            { offsetBeats: 0.5, value: 40 },
                                            { offsetBeats: 2, value: 90 },
                                        ],
                                    },
                                },
                            ],
                        },
                    };

                    await scheduleMidiNotes(0, 8, 0, new Set<string>(), [], defaultTransportState, 120);

                    expect(
                        appliedExpression().map(({ sampleFrame, expression }) => [sampleFrame, expression.pressure])
                    ).toEqual([
                        [frameAt(0), 40],
                        [frameAt(0.5), 90],
                    ]);
                });

                it('measures a Yeast note’s curve from the uncut start whatever length the clip head cut off', async () => {
                    fermenterStripWithControls();
                    // The head is a beat and a half into a note held for four, so its point at 2 sounds half a beat in.
                    const track = midiTrack({
                        clips: [midiClip({ startBeat: 0, endBeat: 8, midiOffsetBeats: 2.5 })],
                        devices: [
                            { id: 'y', type: 'yeast' },
                            { id: 'device-1', type: 'fermenter' },
                        ],
                    });
                    (trackStore as { value: unknown }).value = { tracks: [track] };
                    (midiStore as { value: unknown }).value = {
                        notesByClipId: {
                            'clip-1': [
                                {
                                    id: 'n0',
                                    pitch: 64,
                                    startBeat: 1,
                                    duration: 4,
                                    velocity: 100,
                                    pressure: 10,
                                    expression: {
                                        pressure: [
                                            { offsetBeats: 0.5, value: 40 },
                                            { offsetBeats: 2, value: 90 },
                                        ],
                                    },
                                },
                            ],
                        },
                    };

                    await scheduleMidiNotes(0, 8, 0, new Set<string>(), [], defaultTransportState, 120);

                    expect(
                        appliedExpression().map(({ sampleFrame, expression }) => [sampleFrame, expression.pressure])
                    ).toEqual([
                        [frameAt(0), 40],
                        [frameAt(0.25), 90],
                    ]);
                });

                // The export's case for the same track (scheduleTrackClips.spec.ts, "measures the tail of a note a Yeast
                // track plays across a clip loop from the note's own start").
                it('measures the tail of a Yeast note that wraps a clip loop from the note’s own start', async () => {
                    fermenterStripWithControls();
                    const track = midiTrack({
                        clips: [midiClip({ startBeat: 0, endBeat: 4, loopEnabled: true, loopLength: 4 })],
                        devices: [
                            { id: 'y', type: 'yeast' },
                            { id: 'device-1', type: 'fermenter' },
                        ],
                    });
                    (trackStore as { value: unknown }).value = { tracks: [track] };
                    (midiStore as { value: unknown }).value = {
                        notesByClipId: {
                            'clip-1': [
                                {
                                    id: 'n0',
                                    pitch: 64,
                                    startBeat: 3,
                                    duration: 3,
                                    velocity: 100,
                                    pressure: 10,
                                    expression: {
                                        pressure: [
                                            { offsetBeats: 0.5, value: 40 },
                                            { offsetBeats: 1.5, value: 90 },
                                        ],
                                    },
                                },
                            ],
                        },
                    };

                    await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

                    expect(
                        appliedExpression().map(({ sampleFrame, expression }) => [sampleFrame, expression.pressure])
                    ).toEqual([
                        [frameAt(0), 40],
                        [frameAt(0.25), 90],
                        [frameAt(1.5), 10],
                        [frameAt(1.75), 40],
                    ]);
                });

                it('plays a Yeast note a clip offset wrapped to the loop end in full, its curve from its own start', async () => {
                    fermenterStripWithControls();
                    // The offset puts the note before the clip's head, and the loop wraps it to the pass end: the
                    // wrapped note plays its whole length from the wrapped start, ending on the pass end, so no head
                    // of it was cut.
                    const track = midiTrack({
                        clips: [
                            midiClip({
                                startBeat: 0,
                                endBeat: 4,
                                loopEnabled: true,
                                loopLength: 4,
                                midiOffsetBeats: 1,
                            }),
                        ],
                        devices: [
                            { id: 'y', type: 'yeast' },
                            { id: 'device-1', type: 'fermenter' },
                        ],
                    });
                    (trackStore as { value: unknown }).value = { tracks: [track] };
                    (midiStore as { value: unknown }).value = {
                        notesByClipId: {
                            'clip-1': [
                                {
                                    id: 'n0',
                                    pitch: 64,
                                    startBeat: 0.5,
                                    duration: 0.5,
                                    velocity: 100,
                                    pressure: 10,
                                    expression: { pressure: [{ offsetBeats: 0.25, value: 40 }] },
                                },
                            ],
                        },
                    };

                    await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

                    expect(
                        appliedExpression().map(({ sampleFrame, expression }) => [sampleFrame, expression.pressure])
                    ).toEqual([
                        [frameAt(1.75), 10],
                        [frameAt(1.875), 40],
                    ]);
                });

                it('measures the tail of a note that wraps a clip loop from the note’s own start', async () => {
                    const { noteOn } = fermenterStripWithControls();
                    // A loop of 4 beats: the note starts at beat 3 and lasts 3, so it wraps one beat in.
                    scheduleFermenterNotes(
                        [
                            {
                                id: 'n0',
                                pitch: 64,
                                startBeat: 3,
                                duration: 3,
                                velocity: 100,
                                pressure: 10,
                                expression: {
                                    pressure: [
                                        { offsetBeats: 0.5, value: 40 },
                                        { offsetBeats: 1.5, value: 90 },
                                    ],
                                },
                            },
                        ],
                        { startBeat: 0, endBeat: 4, loopEnabled: true, loopLength: 4 }
                    );

                    await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

                    // The tail opens the pass at beat 0 for two beats, one beat into the note: the point at 0.5
                    // passed, and the one at 1.5 sounds half a beat into the tail. The head at beat 3 sounds its
                    // own point at 3.5.
                    const starts = noteOn.mock.calls.map((call) => call[2]);
                    expect(starts).toEqual([frameAt(0), frameAt(1.5)]);
                    expect(
                        appliedExpression().map(({ sampleFrame, expression }) => [sampleFrame, expression.pressure])
                    ).toEqual([
                        [frameAt(0), 40],
                        [frameAt(0.25), 90],
                        [frameAt(1.5), 10],
                        [frameAt(1.75), 40],
                    ]);
                });
            });
        });
    });

    describe('per-track dispatch decision (§154.3)', () => {
        it('routes a drum-kit-def track through scheduleDrumKitNote', async () => {
            vi.mocked(getDrumKitDefByIndex).mockReturnValue({ id: 'kit-1', voices: [] } as never);
            const track = midiTrack({
                clips: [midiClip({ gain: 0.9 })],
                devices: [{ id: 'dk', type: 'builtin-drum-kit', parameterValues: { kit: 0, level: -6 } }],
            });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: { 'clip-1': [{ id: 'n1', pitch: 36, startBeat: 0, duration: 0.25, velocity: 110 }] },
            };

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(scheduleDrumKitNote).toHaveBeenCalledTimes(1);
            // Clip gain, then the kit's own level as a linear gain.
            expect(vi.mocked(scheduleDrumKitNote).mock.calls[0]?.slice(5)).toEqual([110, 0.9, dbToGain(-6)]);
            expect(scheduleKitNote).not.toHaveBeenCalled();
            expect(scheduleNote).not.toHaveBeenCalled();
        });

        it.each([0.8, 0.6])(
            'plays a saved kit holding legacy gain %s and no level at unity, as it played before',
            async (gain) => {
                vi.mocked(getDrumKitDefByIndex).mockReturnValue({ id: 'kit-1', voices: [] } as never);
                const track = midiTrack({
                    clips: [midiClip()],
                    devices: [{ id: 'dk', type: 'builtin-drum-kit', parameterValues: { kit: 0, gain } }],
                });
                (trackStore as { value: unknown }).value = { tracks: [track] };
                (midiStore as { value: unknown }).value = {
                    notesByClipId: {
                        'clip-1': [{ id: 'n1', pitch: 36, startBeat: 0, duration: 0.25, velocity: 110 }],
                    },
                };

                await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

                expect(vi.mocked(scheduleDrumKitNote).mock.calls[0]?.slice(5)).toEqual([110, 1, 1]);
            }
        );

        it('routes a resolved-drum-kit track through scheduleKitNote with the note duration', async () => {
            // clearAllMocks() in beforeEach resets call counts but NOT the
            // mockReturnValue the drum-kit-def test set on getDrumKitDefByIndex;
            // that residual would make resolveDrumKitDef truthy and steal the
            // dispatch into the scheduleDrumKitNote arm. Reset both resolvers so
            // the kit-def arm is null and resolveDrumKit wins.
            vi.mocked(getDrumKitDefByIndex).mockReturnValue(null);
            vi.mocked(getDrumKitByIndex).mockReturnValue({
                id: 'kit-a',
                voices: [{ name: 'kick', pitchRange: [35, 42], params: {} as never }],
            } as never);
            const track = midiTrack({
                clips: [midiClip()],
                devices: [{ id: 'dk', type: 'builtin-drum-kit', parameterValues: { kit: 0, gain: 0.7 } }],
            });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: { 'clip-1': [{ id: 'n1', pitch: 38, startBeat: 0, duration: 0.5, velocity: 95 }] },
            };

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(scheduleKitNote).toHaveBeenCalledTimes(1);
            // The legacy gain is inert: no level, so the kit plays at unity.
            expect(vi.mocked(scheduleKitNote).mock.calls[0]?.slice(6)).toEqual([95, 1, 1]);
            // The resolved kit (not the kit-def) carries the note duration, so the
            // call reaches scheduleKitNote rather than the one-shot drumKitDef path.
            expect(scheduleDrumKitNote).not.toHaveBeenCalled();
            expect(scheduleNote).not.toHaveBeenCalled();
        });

        // The first instrument in chain order receives the notes, as the export,
        // live input and audition voice them: a kit behind Levain is not the
        // receiver, however the kit resolves.
        it('sends a levain ahead of an 808 to the levain, never the kit', async () => {
            expect(KIT_808_DEF).not.toBeNull();
            vi.mocked(getDrumKitDefByIndex).mockReturnValue(KIT_808_DEF);
            const noteOn = vi.fn();
            engineStub.nodesFor = () => [
                {
                    type: 'levain',
                    deviceId: 'levain-1',
                    levainControls: { noteOn, noteOff: vi.fn(), noteExpression: vi.fn() },
                },
            ];
            const track = midiTrack({
                clips: [midiClip()],
                devices: [
                    { id: 'levain-1', type: 'levain', parameterValues: {} },
                    { id: 'drum-1', type: 'builtin-drum-machine-808', parameterValues: { kit: 0 } },
                ],
            });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: { 'clip-1': [{ id: 'n1', pitch: 36, startBeat: 0, duration: 0.5, velocity: 110 }] },
                ccByClipId: {},
            };

            try {
                await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);
            } finally {
                vi.mocked(getDrumKitDefByIndex).mockReturnValue(null);
            }

            expect(noteOn).toHaveBeenCalledOnce();
            expect(noteOn.mock.calls[0]?.[0]).toBe(36);
            expect(scheduleDrumKitNote).not.toHaveBeenCalled();
            expect(scheduleKitNote).not.toHaveBeenCalled();
            expect(scheduleNote).not.toHaveBeenCalled();
        });

        it('sends a faust instrument ahead of a levain to the faust instrument, never the levain', async () => {
            const levainNoteOn = vi.fn();
            engineStub.nodesFor = () => [
                {
                    type: 'levain',
                    deviceId: 'levain-1',
                    levainControls: { noteOn: levainNoteOn, noteOff: vi.fn(), noteExpression: vi.fn() },
                },
            ];
            const track = midiTrack({
                clips: [midiClip()],
                devices: [
                    { id: 'f1', type: FAUST_INSTRUMENT_TYPE, parameterValues: {} },
                    { id: 'levain-1', type: 'levain', parameterValues: {} },
                ],
            });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: { 'clip-1': [{ id: 'n1', pitch: 60, startBeat: 0, duration: 0.5, velocity: 80 }] },
                ccByClipId: {},
            };

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(scheduleFaustNote).toHaveBeenCalledOnce();
            expect(vi.mocked(scheduleFaustNote).mock.calls[0]?.slice(0, 3)).toEqual(['track-1', 'f1', 60]);
            expect(levainNoteOn).not.toHaveBeenCalled();
            expect(scheduleNote).not.toHaveBeenCalled();
        });

        it('sends a levain ahead of a toaster to the levain, never the toaster', async () => {
            const levainNoteOn = vi.fn();
            const toasterNoteOn = vi.fn();
            engineStub.nodesFor = () => [
                {
                    type: 'levain',
                    deviceId: 'levain-1',
                    levainControls: { noteOn: levainNoteOn, noteOff: vi.fn(), noteExpression: vi.fn() },
                },
                { type: 'toaster', deviceId: 'toaster-1', toasterControls: { noteOn: toasterNoteOn } },
            ];
            const track = midiTrack({
                clips: [midiClip()],
                devices: [
                    { id: 'levain-1', type: 'levain', parameterValues: {} },
                    { id: 'toaster-1', type: 'toaster', parameterValues: {} },
                ],
            });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: { 'clip-1': [{ id: 'n1', pitch: 36, startBeat: 0, duration: 0.5, velocity: 100 }] },
                ccByClipId: {},
            };

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(levainNoteOn).toHaveBeenCalledOnce();
            expect(levainNoteOn.mock.calls[0]?.[0]).toBe(36);
            expect(toasterNoteOn).not.toHaveBeenCalled();
            expect(scheduleNote).not.toHaveBeenCalled();
        });

        // A bypassed instrument keeps the notes and plays none, as a deactivated
        // instrument does in a DAW and as the export renders it: neither the
        // instrument behind it nor the default synth takes them.
        it('plays nothing for a bypassed receiving instrument', async () => {
            const levainNoteOn = vi.fn();
            const fermenterNoteOn = vi.fn();
            engineStub.nodesFor = () => [
                {
                    type: 'levain',
                    deviceId: 'levain-1',
                    levainControls: { noteOn: levainNoteOn, noteOff: vi.fn(), noteExpression: vi.fn() },
                },
                {
                    type: 'fermenter',
                    deviceId: 'fermenter-1',
                    fermenterControls: { noteOn: fermenterNoteOn, noteOff: vi.fn(), noteExpression: vi.fn() },
                },
            ];
            const track = midiTrack({
                clips: [midiClip()],
                devices: [
                    { id: 'levain-1', type: 'levain', bypassed: true, parameterValues: {} },
                    { id: 'fermenter-1', type: 'fermenter', bypassed: false, parameterValues: {} },
                ],
            });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: { 'clip-1': [{ id: 'n1', pitch: 60, startBeat: 0, duration: 0.5, velocity: 90 }] },
                ccByClipId: {},
            };

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(levainNoteOn).not.toHaveBeenCalled();
            expect(fermenterNoteOn).not.toHaveBeenCalled();
            expect(scheduleNote).not.toHaveBeenCalled();
        });

        // A bypassed Toaster with live pads plays none of the notes routed to it,
        // whether the notes are its own track's or a child pad track's.
        it("plays no pad for a track's own bypassed Toaster", async () => {
            const toasterNoteOn = vi.fn();
            engineStub.nodesFor = () => [
                { type: 'toaster', deviceId: 'toaster-1', toasterControls: { noteOn: toasterNoteOn } },
            ];
            const track = midiTrack({
                clips: [midiClip()],
                devices: [{ id: 'toaster-1', type: 'toaster', bypassed: true, parameterValues: {} }],
            });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: { 'clip-1': [{ id: 'n1', pitch: 36, startBeat: 0, duration: 0.5, velocity: 100 }] },
                ccByClipId: {},
            };

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(toasterNoteOn).not.toHaveBeenCalled();
            expect(scheduleNote).not.toHaveBeenCalled();
        });

        it('plays no pad for a child track under a bypassed parent Toaster', async () => {
            const toasterNoteOn = vi.fn();
            engineStub.nodesFor = (trackId) =>
                trackId === 'toaster-parent'
                    ? [{ type: 'toaster', deviceId: 'toaster-1', toasterControls: { noteOn: toasterNoteOn } }]
                    : [];
            const parent = midiTrack({
                id: 'toaster-parent',
                kind: 'folder',
                devices: [{ id: 'toaster-1', type: 'toaster', bypassed: true, parameterValues: {} }],
            });
            const child = midiTrack({ id: 'pad-child', parentId: 'toaster-parent', clips: [midiClip()] });
            (trackStore as { value: unknown }).value = { tracks: [parent, child] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: { 'clip-1': [{ id: 'n1', pitch: 60, startBeat: 0, duration: 0.5, velocity: 100 }] },
                ccByClipId: {},
            };

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(toasterNoteOn).not.toHaveBeenCalled();
            expect(scheduleNote).not.toHaveBeenCalled();
        });

        it('routes a faust-device track through scheduleFaustNote', async () => {
            const track = midiTrack({
                clips: [midiClip()],
                devices: [{ id: 'f1', type: FAUST_INSTRUMENT_TYPE }],
            });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: { 'clip-1': [{ id: 'n1', pitch: 60, startBeat: 0, duration: 0.5, velocity: 80 }] },
            };

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(scheduleFaustNote).toHaveBeenCalledTimes(1);
            // (trackId, deviceId, pitch, time, duration, velocity, noteGain)
            expect(scheduleFaustNote).toHaveBeenCalledWith(
                'track-1',
                'f1',
                60,
                expect.any(Number),
                expect.any(Number),
                80,
                1
            );
            expect(scheduleNote).not.toHaveBeenCalled();
        });

        /**
         * A MIDI track whose only Faust device is an *effect* has no instrument.
         * Writing freq/gain/gate into a reverb voices nothing, and because the
         * Faust branch is an `else if`, taking it also skips the builtin-synth
         * fallback — the part is silent live while the export renders it.
         */
        it('falls back to the builtin synth when the track carries only a faust effect', async () => {
            const track = midiTrack({
                clips: [midiClip()],
                devices: [{ id: 'fx1', type: FAUST_EFFECT_TYPE }],
            });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: { 'clip-1': [{ id: 'n1', pitch: 60, startBeat: 0, duration: 0.5, velocity: 80 }] },
            };

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(scheduleFaustNote).not.toHaveBeenCalled();
            expect(scheduleNote).toHaveBeenCalledTimes(1);
            // The fallback voices the note the clip actually holds, not a
            // placeholder: pitch 60 at velocity 80.
            expect(vi.mocked(scheduleNote).mock.calls[0]?.[2]).toBe(60);
            expect(vi.mocked(scheduleNote).mock.calls[0]?.[5]).toBe(80);
        });

        /**
         * Convergence, not one-sided correctness. `isFaustInstrumentModule` is the
         * predicate the offline path bottoms out in: `buildDeviceChain` injects it
         * into `createFaustStrategy`, which stores it as `FaustDeviceStrategy.acceptsNotes`,
         * which is the only thing that gives a chain entry `instrumentControls` —
         * and `scheduleTrackClips` picks its offline note target by
         * `deviceEntries.find((entry) => entry.instrumentControls)`. `isOfflineInstrumentDevice`
         * returns the same flag for the dry-bounce insert filter.
         *
         * So asserting live's routing decision *equals* that predicate for both
         * kinds of Faust module is the same statement as "live and offline send
         * this track's notes to the same device". A test that only asserted live
         * no longer matches effects would go green again the next time the two
         * predicates drift apart.
         */
        it.each([
            { label: 'instrument', deviceType: FAUST_INSTRUMENT_TYPE },
            { label: 'effect', deviceType: FAUST_EFFECT_TYPE },
        ])(
            'routes a faust $label exactly as the offline instrument predicate classifies it',
            async ({ deviceType }) => {
                const track = midiTrack({
                    clips: [midiClip()],
                    devices: [{ id: 'faust-device', type: deviceType }],
                });
                (trackStore as { value: unknown }).value = { tracks: [track] };
                (midiStore as { value: unknown }).value = {
                    notesByClipId: {
                        'clip-1': [{ id: 'n1', pitch: 60, startBeat: 0, duration: 0.5, velocity: 80 }],
                    },
                };

                await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

                const offlineAcceptsNotes = isFaustInstrumentModule(deviceType);
                const liveSentNotesToTheFaustDevice = vi.mocked(scheduleFaustNote).mock.calls.length > 0;
                expect(liveSentNotesToTheFaustDevice).toBe(offlineAcceptsNotes);
                // And the note is voiced either way — exactly one of the two
                // targets takes it, so neither side can converge by both doing
                // nothing.
                const faustCalls = vi.mocked(scheduleFaustNote).mock.calls.length;
                const fallbackCalls = vi.mocked(scheduleNote).mock.calls.length;
                expect(faustCalls + fallbackCalls).toBe(1);
            }
        );

        it('passes a Levain note its canonical per-note articulation without changing pitch, velocity, or frame', async () => {
            const noteOn = vi.fn();
            const noteOff = vi.fn();
            vi.mocked(ensureTrackStrip).mockImplementation(
                () =>
                    ({
                        gainNode: {},
                        preFaderTap: { connect: vi.fn() },
                        deviceNodes: [
                            {
                                type: 'levain',
                                deviceId: 'levain-1',
                                levainControls: { noteOn, noteOff, noteExpression: vi.fn() },
                            },
                        ],
                    }) as never
            );
            const track = midiTrack({
                clips: [midiClip()],
                devices: [{ id: 'levain-1', type: 'levain' }],
            });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: {
                    'clip-1': [
                        {
                            id: 'n1',
                            pitch: 62,
                            startBeat: 0.25,
                            duration: 0.5,
                            velocity: 96,
                            channel: 4,
                            articulation: 'staccato',
                        },
                    ],
                },
                ccByClipId: {},
            };

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(noteOn).toHaveBeenCalledOnce();
            expect(noteOn).toHaveBeenCalledWith(62, 96, 6_000, 4, 8);
            expect(noteOff).toHaveBeenCalledWith(62, 18_000, 4);
        });

        it('routes a grand-boule worklet synth and normalises velocity by /127', async () => {
            const noteOn = vi.fn();
            const noteOff = vi.fn();
            vi.mocked(ensureTrackStrip).mockImplementation(
                () =>
                    ({
                        gainNode: {},
                        preFaderTap: { connect: vi.fn() },
                        deviceNodes: [
                            {
                                type: 'grand-boule',
                                deviceId: 'gb-1',
                                grandBouleControls: { noteOn, noteOff, noteExpression: vi.fn() },
                            },
                        ],
                    }) as never
            );
            const track = midiTrack({
                clips: [midiClip()],
                devices: [{ id: 'gb-1', type: 'grand-boule' }],
            });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: { 'clip-1': [{ id: 'n1', pitch: 60, startBeat: 0, duration: 0.5, velocity: 127 }] },
                ccByClipId: {},
            };

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            // grand-boule velocityTransform divides by 127 → 1.0.
            expect(noteOn).toHaveBeenCalledWith(60, 1, expect.any(Number), 0);
            // A note carrying no channel resolves to the base channel on the
            // release as well as the attack. `toHaveBeenCalled()` alone was
            // what let the slot the channel goes in stay wrong here.
            expect(noteOff).toHaveBeenCalledWith(60, expect.any(Number), undefined, 0);
        });

        it('releases a grand-boule note on its member channel, not through the release-velocity slot', async () => {
            // Grand Boule is the one worklet synth whose `noteOff` reads a
            // release velocity in slot 3 and its member channel in slot 4;
            // Fermenter, Levain and Crumbs take the channel in slot 3. Calling
            // the shared three-argument form put the channel index where the
            // release dynamic goes and left the release unaddressed, so it
            // silenced every voice at that pitch. All four control types accept
            // three numbers, so nothing but this assertion sees it.
            const noteOn = vi.fn();
            const noteOff = vi.fn();
            vi.mocked(ensureTrackStrip).mockImplementation(
                () =>
                    ({
                        gainNode: {},
                        preFaderTap: { connect: vi.fn() },
                        deviceNodes: [
                            {
                                type: 'grand-boule',
                                deviceId: 'gb-1',
                                grandBouleControls: { noteOn, noteOff, noteExpression: vi.fn() },
                            },
                        ],
                    }) as never
            );
            const track = midiTrack({
                clips: [midiClip()],
                devices: [{ id: 'gb-1', type: 'grand-boule' }],
            });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: {
                    'clip-1': [{ id: 'n1', pitch: 60, startBeat: 0, duration: 0.5, velocity: 127, channel: 3 }],
                },
                ccByClipId: {},
            };

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(noteOff).toHaveBeenCalledWith(60, expect.any(Number), undefined, 3);
        });

        it('routes through the default synth (scheduleNote) with MPE when a note carries expression', async () => {
            const track = midiTrack({ clips: [midiClip()] });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: {
                    'clip-1': [{ id: 'n1', pitch: 60, startBeat: 0, duration: 0.5, velocity: 90, pressure: 64 }],
                },
            };

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(scheduleNote).toHaveBeenCalledTimes(1);
            // 8th arg is the mpe object.
            expect(vi.mocked(scheduleNote).mock.calls[0]![7]).toEqual({
                pressure: 64,
                slide: undefined,
                pitchBend: undefined,
            });
        });

        it('passes undefined MPE to the default synth for an unexpressed note', async () => {
            const track = midiTrack({ clips: [midiClip()] });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: { 'clip-1': [{ id: 'n1', pitch: 60, startBeat: 0, duration: 0.5, velocity: 90 }] },
            };

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(vi.mocked(scheduleNote).mock.calls[0]![7]).toBeUndefined();
        });
    });

    describe('note-window filtering', () => {
        it('bounds projection work for a dense non-looping clip', async () => {
            const track = midiTrack({ clips: [midiClip({ endBeat: 128 })] });
            const notes = Array.from({ length: 1_280 }, (_, index) => ({
                id: `n${index}`,
                pitch: 60,
                startBeat: index / 10,
                duration: index === 0 ? 128 : 0.05,
                velocity: 100,
            })).reverse();
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = { notesByClipId: { 'clip-1': notes } };

            await scheduleMidiNotes(64, 65, 64, new Set<string>(), [], defaultTransportState, 120);

            expect(projectClipMidiEvents).toHaveBeenCalledTimes(30);
            expect(scheduleNote).toHaveBeenCalledTimes(10);
        });

        it('preserves persisted note order inside a bounded non-looping window', async () => {
            const track = midiTrack({ clips: [midiClip()] });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: {
                    'clip-1': [
                        { id: 'late', pitch: 62, startBeat: 2, duration: 0.25, velocity: 100 },
                        { id: 'early', pitch: 60, startBeat: 0, duration: 0.25, velocity: 100 },
                        { id: 'middle', pitch: 61, startBeat: 1, duration: 0.25, velocity: 100 },
                    ],
                },
            };

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            const projectedIds = vi.mocked(projectClipMidiEvents).mock.calls.map(([input]) => input.events[0]!.id);
            expect(projectedIds).toEqual(['late', 'early', 'middle']);
            expect(vi.mocked(scheduleNote).mock.calls.map((call) => call[2])).toEqual([62, 60, 61]);
        });

        it('projects only loop occurrences that intersect the scheduler window', async () => {
            const track = midiTrack({
                clips: [midiClip({ endBeat: 128, loopEnabled: true, loopLength: 4 })],
            });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: {
                    'clip-1': [{ id: 'loop-note', pitch: 60, startBeat: 0.25, duration: 0.25, velocity: 100 }],
                },
            };

            await scheduleMidiNotes(64, 65, 64, new Set<string>(), [], defaultTransportState, 120);

            expect(projectClipMidiEvents).toHaveBeenCalledTimes(1);
            expect(scheduleNote).toHaveBeenCalledTimes(1);
            expect(shouldPlayMidiEvent).toHaveBeenCalledWith(
                expect.objectContaining({ eventId: 'loop-note', absoluteOccurrenceIndex: 16 })
            );
        });

        it('keeps tiny-loop projection bounded to the live scheduler window', async () => {
            const track = midiTrack({
                clips: [midiClip({ endBeat: 10, loopEnabled: true, loopLength: 1 / 480 })],
            });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: {
                    'clip-1': [{ id: 'loop-note', pitch: 60, startBeat: 0, duration: 1 / 960, velocity: 100 }],
                },
            };

            await scheduleMidiNotes(4, 4.01, 4, new Set<string>(), [], defaultTransportState, 120);

            expect(projectClipMidiEvents).toHaveBeenCalledTimes(5);
            expect(scheduleNote).toHaveBeenCalledTimes(4);
        });

        it('bounds projection work for a dense looping clip', async () => {
            const track = midiTrack({
                clips: [midiClip({ endBeat: 256, loopEnabled: true, loopLength: 128 })],
            });
            const notes = Array.from({ length: 1_280 }, (_, index) => ({
                id: `n${index}`,
                pitch: 60,
                startBeat: index / 10,
                duration: index === 0 ? 128 : 0.05,
                velocity: 100,
            })).reverse();
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = { notesByClipId: { 'clip-1': notes } };

            await scheduleMidiNotes(64, 65, 64, new Set<string>(), [], defaultTransportState, 120);

            expect(projectClipMidiEvents).toHaveBeenCalledTimes(30);
            expect(scheduleNote).toHaveBeenCalledTimes(10);
        });

        it('bounds Yeast loop work while delivering the pass-head release in the window', async () => {
            const track = midiTrack({
                clips: [midiClip({ endBeat: 128, loopEnabled: true, loopLength: 4 })],
                devices: [{ id: 'yeast-1', type: 'yeast' }],
            });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: {
                    'clip-1': [{ id: 'long-note', pitch: 60, startBeat: 3, duration: 2, velocity: 100 }],
                },
            };

            await scheduleMidiNotes(4.5, 5.5, 4.5, new Set<string>(), [], defaultTransportState, 120);

            // The note at 3 runs a beat past each pass end; that beat is its own
            // note on the head of the same pass, released at 5 on the second
            // pass. Of the clip's 32 passes only that one and the one before it
            // (whose raw release at 5 the content query still offers; its note
            // ends at its own pass end and places nothing here) are evaluated.
            expect(vi.mocked(shouldPlayMidiEvent).mock.calls.map(([input]) => input.absoluteOccurrenceIndex)).toEqual([
                0, 1,
            ]);
            expect(processYeastMidi).toHaveBeenCalledTimes(1);
            expect(vi.mocked(processYeastMidi).mock.calls[0]![0].events).toEqual([
                expect.objectContaining({
                    noteInstanceId: 'live-yeast:track-1:clip-1:1:long-note:pass-head',
                    timePpq: 5,
                    kind: { type: 'noteOff', channel: 0, note: 60 },
                }),
            ]);
        });

        it('retains a leading interval when the clip starts at the scheduler high-water mark', async () => {
            const track = midiTrack({ clips: [midiClip({ startBeat: 4, endBeat: 8 })] });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: {
                    'clip-1': [{ id: 'leading', pitch: 60, startBeat: -2, duration: 7, velocity: 100 }],
                },
            };
            vi.mocked(projectClipMidiEvents).mockImplementationOnce((input) =>
                input.events.map((event) => ({ ...event, startBeat: 4, duration: 1 }))
            );

            await scheduleMidiNotes(4, 5, 4, new Set<string>(), [], defaultTransportState, 120);

            expect(projectClipMidiEvents).toHaveBeenCalledTimes(1);
            expect(scheduleNote).toHaveBeenCalledTimes(1);
        });

        it('skips a note that sits behind the scheduler high-water mark', async () => {
            const track = midiTrack({ clips: [midiClip()] });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: { 'clip-1': [{ id: 'n1', pitch: 60, startBeat: 1, duration: 0.25, velocity: 100 }] },
            };

            // fromBeat is the high-water mark the previous window ended on: the
            // note at beat 1 was already emitted then, so it must not fire again
            // even though its clip still overlaps this window.
            await scheduleMidiNotes(2, 4, 2, new Set<string>(), [], defaultTransportState, 120);

            expect(scheduleNote).not.toHaveBeenCalled();
        });

        it('skips a note whose start beat is outside the [fromBeat, toBeat) window', async () => {
            const track = midiTrack({ clips: [midiClip({ startBeat: 8, endBeat: 12 })] });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            // Note lands at beat 9; window is 0..4 ⇒ outside.
            (midiStore as { value: unknown }).value = {
                notesByClipId: { 'clip-1': [{ id: 'n1', pitch: 60, startBeat: 1, duration: 0.25, velocity: 100 }] },
            };

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(scheduleNote).not.toHaveBeenCalled();
            expect(projectClipMidiEvents).not.toHaveBeenCalled();
            expect(getSynthParamsForTrack).not.toHaveBeenCalled();
            expect(ensureTrackStrip).not.toHaveBeenCalled();
            expect(resolveClipsWithComping).not.toHaveBeenCalled();
        });

        it('reuses an active-clip index instead of rescanning project-wide geometry', async () => {
            let geometryReads = 0;
            const clips = Array.from({ length: 2_048 }, (_, index) => {
                const startBeat = index * 2;
                const clip = midiClip({ id: `clip-${index}` });
                Object.defineProperties(clip, {
                    startBeat: {
                        enumerable: true,
                        get: () => {
                            geometryReads++;
                            return startBeat;
                        },
                    },
                    endBeat: {
                        enumerable: true,
                        get: () => {
                            geometryReads++;
                            return startBeat + 1;
                        },
                    },
                });
                return clip;
            });
            const track = midiTrack({ clips });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = { notesByClipId: {} };

            await scheduleMidiNotes(2_048, 2_049, 2_048, new Set<string>(), [], defaultTransportState, 120);
            geometryReads = 0;
            await scheduleMidiNotes(2_048, 2_049, 2_048, new Set<string>(), [], defaultTransportState, 120);

            expect(geometryReads).toBeLessThan(100);
            expect(resolveClipsWithComping).toHaveBeenLastCalledWith('track-1', [clips[1_024]]);
        });

        it('skips a clip whose loopLen collapses to <= 0 (startBeat === endBeat)', async () => {
            const track = midiTrack({ clips: [midiClip({ startBeat: 4, endBeat: 4 })] });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: { 'clip-1': [{ id: 'n1', pitch: 60, startBeat: 0, duration: 0.25, velocity: 100 }] },
            };

            await scheduleMidiNotes(0, 8, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(scheduleNote).not.toHaveBeenCalled();
        });

        it('skips a clip with no notes in the midi store', async () => {
            const track = midiTrack({ clips: [midiClip()] });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = { notesByClipId: {} };

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(scheduleNote).not.toHaveBeenCalled();
        });

        it('skips a non-midi clip and a muted clip', async () => {
            const track = midiTrack({
                clips: [
                    midiClip({ id: 'audio-clip', type: 'audio', muted: false }),
                    midiClip({ id: 'muted-clip', muted: true }),
                ],
            });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: {
                    'audio-clip': [{ id: 'n1', pitch: 60, startBeat: 0, duration: 0.25, velocity: 100 }],
                    'muted-clip': [{ id: 'n2', pitch: 61, startBeat: 0, duration: 0.25, velocity: 100 }],
                },
                ccByClipId: {},
                pitchBendByClipId: {},
            };

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(scheduleNote).not.toHaveBeenCalled();
        });

        it('skips a non-midi track kind and a muted track', async () => {
            (trackStore as { value: unknown }).value = {
                tracks: [midiTrack({ id: 'audio-trk', kind: 'audio' }), midiTrack({ id: 'muted-trk', muted: true })],
            };
            (midiStore as { value: unknown }).value = {
                notesByClipId: {},
            };

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(scheduleNote).not.toHaveBeenCalled();
        });

        it('drops a note beyond the loop length on a non-looping iteration', async () => {
            const track = midiTrack({ clips: [midiClip({ startBeat: 0, endBeat: 2 })] });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            // Note authored at startBeat 3 but loopLen=2 → 3 - 0 >= 2 ⇒ dropped.
            (midiStore as { value: unknown }).value = {
                notesByClipId: { 'clip-1': [{ id: 'n1', pitch: 60, startBeat: 3, duration: 0.25, velocity: 100 }] },
            };

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(scheduleNote).not.toHaveBeenCalled();
        });
    });

    describe('toaster child pad fallback (no canonical route)', () => {
        it('derives the pad from pitch when the child has no canonical pad index', async () => {
            const toasterNoteOn = vi.fn();
            // Parent has the toaster device + controls, but the child is NOT found
            // in the parentId scan (pad stays -1) → pitch-derived pad branch.
            const parent = midiTrack({
                id: 'toaster-parent',
                kind: 'folder',
                devices: [{ id: 'toaster', type: 'toaster' }],
            });
            const child = midiTrack({
                id: 'orphan-child',
                parentId: 'toaster-parent',
                clips: [midiClip()],
            });
            (trackStore as { value: unknown }).value = { tracks: [parent, child] };
            // pitch 60 → pad = 60-36 = 24 → 24>=24 && <=39 → pad=0 (fallback fold).
            (midiStore as { value: unknown }).value = {
                notesByClipId: { 'clip-1': [{ id: 'n1', pitch: 60, startBeat: 1, duration: 0.25, velocity: 100 }] },
            };
            vi.mocked(ensureTrackStrip).mockImplementation(
                (trackId) =>
                    ({
                        gainNode: {},
                        preFaderTap: { connect: vi.fn() },
                        deviceNodes:
                            trackId === 'toaster-parent'
                                ? [{ deviceId: 'toaster', type: 'toaster', toasterControls: { noteOn: toasterNoteOn } }]
                                : [],
                    }) as never
            );

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            // The note reaches the toaster; pitch 60 yields pad 0 via the fold.
            expect(toasterNoteOn).toHaveBeenCalledWith(0, 100, 60, expect.any(Number));
        });
    });

    describe('early-exit and store-null branches', () => {
        it('treats a null tempo map as an empty changes list (?? [])', async () => {
            (tempoMapStore as { value: unknown }).value = null;
            const track = midiTrack({ clips: [midiClip()] });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: { 'clip-1': [{ id: 'n1', pitch: 60, startBeat: 0.5, duration: 0.25, velocity: 100 }] },
            };

            // No throw — the nullish coalesce keeps beatToSamples on [] changes.
            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(vi.mocked(scheduleNote)).toHaveBeenCalledTimes(1);
        });

        it('halts the per-track loop when the cancellation token flips stale before a track', async () => {
            const trackA = midiTrack({ id: 'a', clips: [midiClip({ id: 'clip-a' })] });
            const trackB = midiTrack({ id: 'b', clips: [midiClip({ id: 'clip-b' })] });
            (trackStore as { value: unknown }).value = { tracks: [trackA, trackB] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: {
                    'clip-a': [{ id: 'n1', pitch: 60, startBeat: 0.5, duration: 0.25, velocity: 100 }],
                    'clip-b': [{ id: 'n2', pitch: 62, startBeat: 0.5, duration: 0.25, velocity: 100 }],
                },
            };
            // isCurrent returns true for track A's guard, bounded iteration,
            // note-loop guard, and note dispatch, then false at track B's guard.
            let calls = 0;
            const cancellation: SchedulerCancellation = {
                generation: 0,
                discontinuityEpoch: 0,
                isCurrent: () => ++calls <= 4,
                yeastRouteLineage: new Map(),
            };

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120, cancellation);

            // Track A passes the guard (scheduled); the loop returns before B.
            expect(vi.mocked(scheduleNote)).toHaveBeenCalledTimes(1);
        });

        it('halts the per-note loop when the cancellation token flips stale mid-clip', async () => {
            const track = midiTrack({ clips: [midiClip()] });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: {
                    'clip-1': [
                        { id: 'n1', pitch: 60, startBeat: 0.5, duration: 0.25, velocity: 100 },
                        { id: 'n2', pitch: 62, startBeat: 1.5, duration: 0.25, velocity: 100 },
                    ],
                },
            };
            // isCurrent is true for the track and bounded-iteration guards, then
            // false at the first note-loop check.
            let calls = 0;
            const cancellation: SchedulerCancellation = {
                generation: 0,
                discontinuityEpoch: 0,
                isCurrent: () => ++calls <= 2,
                yeastRouteLineage: new Map(),
            };

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120, cancellation);

            expect(vi.mocked(scheduleNote)).not.toHaveBeenCalled();
        });

        it('does not project loop notes after cancellation turns stale at the occurrence boundary', async () => {
            const track = midiTrack({
                clips: [midiClip({ endBeat: 128, loopEnabled: true, loopLength: 4 })],
            });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: {
                    'clip-1': Array.from({ length: 100 }, (_, index) => ({
                        id: `off-window-${index}`,
                        pitch: 60,
                        startBeat: 2,
                        duration: 0.25,
                        velocity: 100,
                    })),
                },
            };
            let calls = 0;
            const cancellation: SchedulerCancellation = {
                generation: 0,
                discontinuityEpoch: 0,
                isCurrent: () => ++calls <= 2,
                yeastRouteLineage: new Map(),
            };

            await scheduleMidiNotes(64, 65, 64, new Set<string>(), [], defaultTransportState, 120, cancellation);

            expect(projectClipMidiEvents).not.toHaveBeenCalled();
        });

        it('skips a yeast track clip whose visual length collapses to zero (loopLength <= 0)', async () => {
            const track = midiTrack({
                devices: [{ id: 'yeast', type: 'yeast' }],
                clips: [midiClip({ startBeat: 2, endBeat: 2 })],
            });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: { 'clip-1': [{ id: 'n1', pitch: 60, startBeat: 0, duration: 0.25, velocity: 100 }] },
            };

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            // The collapsed clip yields no live-yeast iteration and no default synth call.
            expect(processYeastMidi).not.toHaveBeenCalled();
            expect(vi.mocked(scheduleNote)).not.toHaveBeenCalled();
        });

        it('skips a frozen track whose status is frozen but no buffer id is set', async () => {
            const track = midiTrack({
                clips: [midiClip()],
                freezeState: { status: 'frozen' },
            });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: { 'clip-1': [{ id: 'n1', pitch: 60, startBeat: 0.5, duration: 0.25, velocity: 100 }] },
            };

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            // No buffer id → not a real freeze; the frozen-schedule arm is skipped
            // and the clip flows through the normal synth path.
            expect(vi.mocked(scheduleFrozenTrack)).not.toHaveBeenCalled();
            expect(vi.mocked(scheduleNote)).toHaveBeenCalledTimes(1);
        });

        it('resolves toaster swing to 0 when every fallback in the chain is absent', async () => {
            const toasterNoteOn = vi.fn();
            const parent = midiTrack({
                id: 'toaster-parent',
                kind: 'folder',
                // automationMode absent; toasterStore null; parameterValues has no swing.
                devices: [{ id: 'toaster', type: 'toaster', parameterValues: {} }],
            });
            const child = midiTrack({ parentId: 'toaster-parent', clips: [midiClip()] });
            (trackStore as { value: unknown }).value = { tracks: [parent, child] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: { 'clip-1': [{ id: 'n1', pitch: 36, startBeat: 1, duration: 0.25, velocity: 100 }] },
            };
            vi.mocked(ensureTrackStrip).mockImplementation(
                (trackId) =>
                    ({
                        gainNode: {},
                        preFaderTap: { connect: vi.fn() },
                        deviceNodes:
                            trackId === 'toaster-parent'
                                ? [{ deviceId: 'toaster', type: 'toaster', toasterControls: { noteOn: toasterNoteOn } }]
                                : [],
                    }) as never
            );

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            // swingOffsetBeats falls through to 0; sampleFrame = round(time*sr) with no swing delta.
            expect(toasterNoteOn).toHaveBeenCalledTimes(1);
        });

        it('skips chord transposition when a drum kit owns the track', async () => {
            vi.mocked(getDrumKitDefByIndex).mockReturnValue(null);
            vi.mocked(getDrumKitByIndex).mockReturnValue({ id: 'kit-a', voices: [] } as never);
            const track = midiTrack({
                followChordTrack: true,
                clips: [midiClip()],
                devices: [{ id: 'dk', type: 'builtin-drum-kit', parameterValues: { kit: 0 } }],
            });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: { 'clip-1': [{ id: 'n1', pitch: 38, startBeat: 0.5, duration: 0.25, velocity: 90 }] },
            };

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            // Drum kits keep raw pitch; the chord-transpose arm is short-circuited.
            expect(transposeForChordTrack).not.toHaveBeenCalled();
            expect(scheduleKitNote).toHaveBeenCalledTimes(1);
        });
    });

    // At 120 BPM and 48 kHz a beat is 24 000 frames, and the clock stands at
    // zero, so a stored move at beat N is posted at frame N * 24 000.
    describe('stored clip controllers', () => {
        const BEAT_FRAMES = 24_000;

        function storedController(id: string, controller: number, value: number, beat: number, channel = 0) {
            return { id, controller, value, beat, channel };
        }

        function stripWith(deviceNode: Record<string, unknown>) {
            engineStub.nodesFor = () => [deviceNode];
        }

        /** Route the projections to the real ones the composition root injects (loaded once, at the top of the file). */
        function useRealProjections() {
            vi.mocked(projectClipMidiEvents).mockImplementation(realMidiUseCases.projectClipMidiEvents);
            vi.mocked(projectClipControllerEvents).mockImplementation(realMidiUseCases.projectClipControllerEvents);
            vi.mocked(projectClipControllerRestore).mockImplementation(realMidiUseCases.projectClipControllerRestore);
        }

        function loadTrack(deviceType: string, deviceId: string, midi: Record<string, unknown>) {
            const track = midiTrack({ clips: [midiClip()], devices: [{ id: deviceId, type: deviceType }] });
            (trackStore as { value: unknown }).value = { tracks: [track] };
            (midiStore as { value: unknown }).value = midi;
        }

        it('keeps a selected completed pass pedal held across its inner repeat and lifts at the true end', async () => {
            useRealProjections();
            const setSustain = vi.fn();
            stripWith({
                type: 'grand-boule',
                deviceId: 'gb-1',
                grandBouleControls: {
                    noteOn: vi.fn(),
                    noteOff: vi.fn(),
                    noteExpression: vi.fn(),
                    setSustain,
                    setSostenuto: vi.fn(),
                    setUnaCorda: vi.fn(),
                },
            });
            const clip = midiClip({ endBeat: 8, loopEnabled: true, loopLength: 4 });
            const rows = {
                notes: { present: true as const, value: [] },
                controlChanges: {
                    present: true as const,
                    value: [storedController('press', 64, 127, 4), storedController('next-pass-lift', 64, 0, 8)],
                },
                pitchBends: { present: true as const, value: [] },
            };
            const source = {
                sourceClipId: 'clip-1',
                rows,
                sourceEntryBeat: 4,
                sourceEndBeat: 8,
                phaseHeadBeat: 0,
                passLengthBeats: 4,
            };
            const take = {
                id: 'take-1',
                clipId: 'clip-1',
                name: 'Second pass',
                startBeat: 0,
                endBeat: 4,
                selected: false,
                sourceOffsetBeats: 4,
                recordingPassIndex: 1,
                midiSource: source,
            };
            const previousLanes = takeLaneStore.value;
            takeLaneStore.set({
                lanes: [
                    {
                        id: 'lane',
                        trackId: 'track-1',
                        takes: [take],
                        activeCompRegions: [{ startBeat: 0, endBeat: 8, takeId: take.id }],
                    },
                ],
            });
            const actualArrangement = await vi.importActual<typeof import('#/modules/Arrangement/useCases')>(
                '#/modules/Arrangement/useCases'
            );
            const resolved = actualArrangement.resolveClipsWithComping('track-1', [clip]);
            takeLaneStore.set(previousLanes);
            expect(resolved[0]).toMatchObject({ startBeat: 0, endBeat: 8, midiTakeSource: source });
            vi.mocked(resolveClipsWithComping).mockReturnValue(resolved);
            (trackStore as { value: unknown }).value = {
                tracks: [midiTrack({ clips: [clip], devices: [{ id: 'gb-1', type: 'grand-boule' }] })],
            };
            (midiStore as { value: unknown }).value = { notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} };

            await scheduleMidiNotes(0, 8, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(setSustain.mock.calls).toEqual([
                [1, 0, true],
                [1, 4 * BEAT_FRAMES, true],
                [0, 8 * BEAT_FRAMES, true],
            ]);
        });

        it('posts a Grand Boule sustain press and lift at their own frames, ahead of a note on the same frame', async () => {
            const posted: string[] = [];
            const setSustain = vi.fn((position: number, frame?: number) =>
                posted.push(`sustain ${position} @${frame}`)
            );
            const noteOn = vi.fn((_note: number, _velocity: number, frame?: number) => posted.push(`noteOn @${frame}`));
            stripWith({
                type: 'grand-boule',
                deviceId: 'gb-1',
                grandBouleControls: {
                    noteOn,
                    noteOff: vi.fn(),
                    noteExpression: vi.fn(),
                    setSustain,
                    setSostenuto: vi.fn(),
                    setUnaCorda: vi.fn(),
                },
            });
            loadTrack('grand-boule', 'gb-1', {
                notesByClipId: { 'clip-1': [{ id: 'n1', pitch: 60, startBeat: 1, duration: 0.5, velocity: 100 }] },
                ccByClipId: {
                    'clip-1': [storedController('down', 64, 127, 1), storedController('up', 64, 0, 2)],
                },
            });

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(setSustain).toHaveBeenCalledWith(1, BEAT_FRAMES, true);
            expect(setSustain).toHaveBeenCalledWith(0, 2 * BEAT_FRAMES, true);
            expect(posted.indexOf(`sustain 1 @${BEAT_FRAMES}`)).toBeGreaterThanOrEqual(0);
            expect(posted.indexOf(`sustain 1 @${BEAT_FRAMES}`)).toBeLessThan(posted.indexOf(`noteOn @${BEAT_FRAMES}`));
        });

        it('posts the stored sustain of a clip that has no note list, as a controller-only take stores it', async () => {
            const setSustain = vi.fn();
            const noteOn = vi.fn();
            stripWith({
                type: 'grand-boule',
                deviceId: 'gb-1',
                grandBouleControls: {
                    noteOn,
                    noteOff: vi.fn(),
                    noteExpression: vi.fn(),
                    setSustain,
                    setSostenuto: vi.fn(),
                    setUnaCorda: vi.fn(),
                },
            });
            loadTrack('grand-boule', 'gb-1', {
                notesByClipId: {},
                ccByClipId: {
                    'clip-1': [storedController('down', 64, 127, 1), storedController('up', 64, 0, 2)],
                },
            });

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(setSustain).toHaveBeenCalledWith(1, BEAT_FRAMES, true);
            expect(setSustain).toHaveBeenCalledWith(0, 2 * BEAT_FRAMES, true);
            expect(noteOn).not.toHaveBeenCalled();
        });

        it('maps sostenuto and una corda to latches at the 64 threshold', async () => {
            const setSostenuto = vi.fn();
            const setUnaCorda = vi.fn();
            stripWith({
                type: 'grand-boule',
                deviceId: 'gb-1',
                grandBouleControls: {
                    noteOn: vi.fn(),
                    noteOff: vi.fn(),
                    noteExpression: vi.fn(),
                    setSustain: vi.fn(),
                    setSostenuto,
                    setUnaCorda,
                },
            });
            loadTrack('grand-boule', 'gb-1', {
                notesByClipId: { 'clip-1': [] },
                ccByClipId: {
                    'clip-1': [
                        storedController('s-on', 66, 64, 1),
                        storedController('s-off', 66, 63, 2),
                        storedController('u-on', 67, 64, 1),
                        storedController('u-off', 67, 63, 2),
                    ],
                },
            });

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(setSostenuto).toHaveBeenNthCalledWith(1, true, BEAT_FRAMES, true);
            expect(setSostenuto).toHaveBeenNthCalledWith(2, false, 2 * BEAT_FRAMES, true);
            expect(setUnaCorda).toHaveBeenNthCalledWith(1, true, BEAT_FRAMES, true);
            expect(setUnaCorda).toHaveBeenNthCalledWith(2, false, 2 * BEAT_FRAMES, true);
        });

        it('posts every Levain controller as the raw wire byte at its frame', async () => {
            const handleCc = vi.fn();
            stripWith({
                type: 'levain',
                deviceId: 'levain-1',
                levainControls: { noteOn: vi.fn(), noteOff: vi.fn(), noteExpression: vi.fn(), handleCc },
            });
            loadTrack('levain', 'levain-1', {
                notesByClipId: { 'clip-1': [] },
                ccByClipId: { 'clip-1': [storedController('wheel', 1, 64, 1)] },
            });

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(handleCc).toHaveBeenCalledExactlyOnceWith(1, 64, BEAT_FRAMES, true);
        });

        it('emits a move once across two consecutive scheduler windows', async () => {
            const setSustain = vi.fn();
            stripWith({
                type: 'grand-boule',
                deviceId: 'gb-1',
                grandBouleControls: {
                    noteOn: vi.fn(),
                    noteOff: vi.fn(),
                    noteExpression: vi.fn(),
                    setSustain,
                    setSostenuto: vi.fn(),
                    setUnaCorda: vi.fn(),
                },
            });
            loadTrack('grand-boule', 'gb-1', {
                notesByClipId: { 'clip-1': [] },
                ccByClipId: { 'clip-1': [storedController('down', 64, 127, 1)] },
            });

            await scheduleMidiNotes(0, 1, 0, new Set<string>(), [], defaultTransportState, 120);
            expect(setSustain).not.toHaveBeenCalled();
            await scheduleMidiNotes(1, 2, 1, new Set<string>(), [], defaultTransportState, 120);
            await scheduleMidiNotes(2, 3, 2, new Set<string>(), [], defaultTransportState, 120);

            expect(setSustain).toHaveBeenCalledExactlyOnceWith(1, expect.any(Number), true);
        });

        it('records a pedal left down for the stop to release, and none once it is lifted', async () => {
            stripWith({
                type: 'grand-boule',
                deviceId: 'gb-1',
                grandBouleControls: {
                    noteOn: vi.fn(),
                    noteOff: vi.fn(),
                    noteExpression: vi.fn(),
                    setSustain: vi.fn(),
                    setSostenuto: vi.fn(),
                    setUnaCorda: vi.fn(),
                },
            });
            loadTrack('grand-boule', 'gb-1', {
                notesByClipId: { 'clip-1': [] },
                ccByClipId: { 'clip-1': [storedController('down', 64, 127, 1)] },
            });

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(takeStoredControllerEngagements()).toEqual([
                { trackId: 'track-1', deviceId: 'gb-1', deviceType: 'grand-boule', controllers: new Set([64]) },
            ]);

            loadTrack('grand-boule', 'gb-1', {
                notesByClipId: { 'clip-1': [] },
                ccByClipId: { 'clip-1': [storedController('down', 64, 127, 1), storedController('up', 64, 0, 2)] },
            });

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(takeStoredControllerEngagements()).toEqual([]);
        });

        it('sends no controller to an instrument that does not honour one', async () => {
            const noteOn = vi.fn();
            stripWith({
                type: 'fermenter',
                deviceId: 'fer-1',
                fermenterControls: { noteOn, noteOff: vi.fn(), noteExpression: vi.fn(), setSustain: vi.fn() },
            });
            loadTrack('fermenter', 'fer-1', {
                notesByClipId: { 'clip-1': [] },
                ccByClipId: { 'clip-1': [storedController('down', 64, 127, 1)] },
            });

            await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

            expect(takeStoredControllerEngagements()).toEqual([]);
        });

        // One law, whichever window a note started in: at a frame the instrument
        // receives releases, then controllers, then note-ons. Every case below
        // reads the order of the posts as the instrument saw them.
        describe('order of events sharing a frame', () => {
            function postedAt(posted: string[], frame: number): string[] {
                return posted.filter((entry) => entry.endsWith(`@${frame}`));
            }

            function recordingGrandBoule(posted: string[]) {
                return {
                    noteOn: vi.fn((note: number, _velocity: number, frame?: number) => {
                        posted.push(`on ${note} @${frame}`);
                    }),
                    noteOff: vi.fn((note: number, frame?: number) => {
                        posted.push(`off ${note} @${frame}`);
                    }),
                    noteExpression: vi.fn(),
                    setSustain: vi.fn((position: number, frame?: number) => {
                        posted.push(`sustain ${position} @${frame}`);
                    }),
                    setSostenuto: vi.fn(),
                    setUnaCorda: vi.fn(),
                };
            }

            function recordingLevain(posted: string[]) {
                return {
                    noteOn: vi.fn((note: number, _velocity: number, frame?: number) => {
                        posted.push(`on ${note} @${frame}`);
                    }),
                    noteOff: vi.fn((note: number, frame?: number) => {
                        posted.push(`off ${note} @${frame}`);
                    }),
                    noteExpression: vi.fn(),
                    handleCc: vi.fn((cc: number, value: number, frame?: number) => {
                        posted.push(`cc ${cc} ${value} @${frame}`);
                    }),
                };
            }

            function note(id: string, startBeat: number, duration: number) {
                return { id, pitch: 60, startBeat, duration, velocity: 100 };
            }

            it('releases a Grand Boule note before the pedal pressed on the frame it ends, in one window', async () => {
                const posted: string[] = [];
                stripWith({ type: 'grand-boule', deviceId: 'gb-1', grandBouleControls: recordingGrandBoule(posted) });
                loadTrack('grand-boule', 'gb-1', {
                    notesByClipId: { 'clip-1': [note('n1', 1, 1)] },
                    ccByClipId: { 'clip-1': [storedController('down', 64, 127, 2)] },
                });

                await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

                expect(postedAt(posted, 2 * BEAT_FRAMES)).toEqual([
                    `off 60 @${2 * BEAT_FRAMES}`,
                    `sustain 1 @${2 * BEAT_FRAMES}`,
                ]);
            });

            it('posts the same order when the note started in an earlier window than the pedal', async () => {
                const posted: string[] = [];
                stripWith({ type: 'grand-boule', deviceId: 'gb-1', grandBouleControls: recordingGrandBoule(posted) });
                loadTrack('grand-boule', 'gb-1', {
                    notesByClipId: { 'clip-1': [note('n1', 1, 1)] },
                    ccByClipId: { 'clip-1': [storedController('down', 64, 127, 2)] },
                });

                // The audio clock stands where the second window's position does,
                // so the frame a beat maps to is the same in both windows.
                vi.mocked(getCurrentTime).mockReturnValue(0);
                await scheduleMidiNotes(0, 1.5, 0, new Set<string>(), [], defaultTransportState, 120);
                vi.mocked(getCurrentTime).mockReturnValue(0.75);
                await scheduleMidiNotes(1.5, 4, 1.5, new Set<string>(), [], defaultTransportState, 120);

                expect(postedAt(posted, 2 * BEAT_FRAMES)).toEqual([
                    `off 60 @${2 * BEAT_FRAMES}`,
                    `sustain 1 @${2 * BEAT_FRAMES}`,
                ]);
            });

            it('posts a pedal pressed with a chord before the chord, so the chord is caught', async () => {
                const posted: string[] = [];
                stripWith({ type: 'grand-boule', deviceId: 'gb-1', grandBouleControls: recordingGrandBoule(posted) });
                loadTrack('grand-boule', 'gb-1', {
                    notesByClipId: { 'clip-1': [note('n1', 1, 0.5)] },
                    ccByClipId: { 'clip-1': [storedController('down', 64, 127, 1)] },
                });

                await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

                expect(postedAt(posted, BEAT_FRAMES)).toEqual([`sustain 1 @${BEAT_FRAMES}`, `on 60 @${BEAT_FRAMES}`]);
            });

            it('orders Levain the same way: release, then controller, then note-on', async () => {
                const posted: string[] = [];
                stripWith({ type: 'levain', deviceId: 'levain-1', levainControls: recordingLevain(posted) });
                loadTrack('levain', 'levain-1', {
                    notesByClipId: { 'clip-1': [note('n1', 1, 1), { ...note('n2', 2, 1), pitch: 64 }] },
                    ccByClipId: {
                        'clip-1': [storedController('mid', 64, 100, 1), storedController('down', 64, 127, 2)],
                    },
                });

                await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

                expect(postedAt(posted, BEAT_FRAMES)).toEqual([`cc 64 100 @${BEAT_FRAMES}`, `on 60 @${BEAT_FRAMES}`]);
                expect(postedAt(posted, 2 * BEAT_FRAMES)).toEqual([
                    `off 60 @${2 * BEAT_FRAMES}`,
                    `cc 64 127 @${2 * BEAT_FRAMES}`,
                    `on 64 @${2 * BEAT_FRAMES}`,
                ]);
            });

            it('does not play a note of no length, as the export does not', async () => {
                const posted: string[] = [];
                stripWith({ type: 'grand-boule', deviceId: 'gb-1', grandBouleControls: recordingGrandBoule(posted) });
                loadTrack('grand-boule', 'gb-1', {
                    notesByClipId: { 'clip-1': [note('n1', 1, 0)] },
                    ccByClipId: { 'clip-1': [storedController('down', 64, 127, 1)] },
                });

                await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

                expect(posted).toEqual([`sustain 1 @${BEAT_FRAMES}`]);
            });

            it.each([
                ['zero-length note first', [note('empty', 1, 0), note('held', 1, 1)]],
                ['zero-length note last', [note('held', 1, 1), note('empty', 1, 0)]],
            ])('holds a same-pitch note struck on the frame a zero-length one sits on (%s)', async (_order, notes) => {
                const posted: string[] = [];
                stripWith({
                    type: 'grand-boule',
                    deviceId: 'gb-1',
                    grandBouleControls: recordingGrandBoule(posted),
                });
                loadTrack('grand-boule', 'gb-1', { notesByClipId: { 'clip-1': notes }, ccByClipId: {} });

                await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

                // The held note is struck and released once, a beat apart: no release
                // at the strike frame cuts it.
                expect(posted).toEqual([`on 60 @${BEAT_FRAMES}`, `off 60 @${2 * BEAT_FRAMES}`]);
            });

            it('sounds every pass-head note of a looped clip for its full length, whatever sliver the pass wrap leaves', async () => {
                // Loop length 1 with a note that ends exactly at the pass end and one that
                // starts exactly at the head: the head note must not be cut by a release
                // the pass wrap re-anchors onto its own start frame.
                const posted: string[] = [];
                useRealProjections();
                stripWith({ type: 'grand-boule', deviceId: 'gb-1', grandBouleControls: recordingGrandBoule(posted) });
                const track = midiTrack({
                    clips: [midiClip({ endBeat: 4, loopEnabled: true, loopLength: 1 })],
                    devices: [{ id: 'gb-1', type: 'grand-boule' }],
                });
                (trackStore as { value: unknown }).value = { tracks: [track] };
                (midiStore as { value: unknown }).value = {
                    notesByClipId: { 'clip-1': [note('tail', 2 / 3, 1 / 3), note('head', 0, 1 / 3)] },
                    ccByClipId: {},
                };

                await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

                const third = BEAT_FRAMES / 3;
                for (const head of [0, 1, 2, 3].map((beat) => beat * BEAT_FRAMES)) {
                    expect(postedAt(posted, head + third)).toContain(`off 60 @${head + third}`);
                    expect(postedAt(posted, head)).toContain(`on 60 @${head}`);
                    expect(postedAt(posted, head).indexOf(`on 60 @${head}`)).toBe(postedAt(posted, head).length - 1);
                }
            });

            it('releases the last note of a looped pass before the pedal its next pass opens with', async () => {
                // The clip loops every 2 beats and its lane presses sustain at each
                // pass head; the note started in the first pass is clipped to end
                // exactly where the second pass, and its pedal, begin.
                const posted: string[] = [];
                useRealProjections();
                stripWith({ type: 'grand-boule', deviceId: 'gb-1', grandBouleControls: recordingGrandBoule(posted) });
                const track = midiTrack({
                    clips: [midiClip({ endBeat: 4, loopEnabled: true, loopLength: 2 })],
                    devices: [{ id: 'gb-1', type: 'grand-boule' }],
                });
                (trackStore as { value: unknown }).value = { tracks: [track] };
                (midiStore as { value: unknown }).value = {
                    notesByClipId: { 'clip-1': [note('n1', 1, 1.5)] },
                    ccByClipId: { 'clip-1': [storedController('down', 64, 127, 0)] },
                };

                await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

                // The projection re-anchors the clipped tail to the pass head, so
                // the head holds the release, the pedal, then the tail's note-on.
                expect(postedAt(posted, 2 * BEAT_FRAMES)).toEqual([
                    `off 60 @${2 * BEAT_FRAMES}`,
                    `sustain 1 @${2 * BEAT_FRAMES}`,
                    `on 60 @${2 * BEAT_FRAMES}`,
                ]);
            });

            it('releases the last note of one clip before the carry its successor on the track opens with', async () => {
                // The successor sits first in the track's clip list: the order
                // must come from the frame, not from which clip is scheduled first.
                const posted: string[] = [];
                stripWith({ type: 'grand-boule', deviceId: 'gb-1', grandBouleControls: recordingGrandBoule(posted) });
                const track = midiTrack({
                    clips: [
                        midiClip({ id: 'clip-b', startBeat: 2, endBeat: 4 }),
                        midiClip({ id: 'clip-a', endBeat: 2 }),
                    ],
                    devices: [{ id: 'gb-1', type: 'grand-boule' }],
                });
                (trackStore as { value: unknown }).value = { tracks: [track] };
                (midiStore as { value: unknown }).value = {
                    notesByClipId: { 'clip-a': [note('n1', 1, 1)], 'clip-b': [] },
                    ccByClipId: { 'clip-b': [storedController('down', 64, 127, 0)] },
                };

                await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

                expect(postedAt(posted, 2 * BEAT_FRAMES)).toEqual([
                    `off 60 @${2 * BEAT_FRAMES}`,
                    `sustain 1 @${2 * BEAT_FRAMES}`,
                ]);
            });

            describe('with a sustain lift stored on the closing line of a clip', () => {
                // Clip A sounds a note under the pedal and lifts it on its own end; clip B follows it.
                function loadAbuttingClips(
                    trackClips: ReturnType<typeof midiClip>[],
                    clipBRows: unknown[],
                    clipARows: unknown[] = [storedController('down', 64, 127, 0), storedController('lift', 64, 0, 2)]
                ) {
                    const track = midiTrack({ clips: trackClips, devices: [{ id: 'gb-1', type: 'grand-boule' }] });
                    (trackStore as { value: unknown }).value = { tracks: [track] };
                    (midiStore as { value: unknown }).value = {
                        notesByClipId: { 'clip-a': [note('a', 1, 1)], 'clip-b': [note('b', 0, 1)] },
                        ccByClipId: { 'clip-a': clipARows, 'clip-b': clipBRows },
                    };
                }
                const clipA = () => midiClip({ id: 'clip-a', endBeat: 2 });
                const clipB = () => midiClip({ id: 'clip-b', startBeat: 2, endBeat: 4 });

                it('lifts the pedal on the clip end, after the release there and before the next clip strikes', async () => {
                    const posted: string[] = [];
                    useRealProjections();
                    stripWith({
                        type: 'grand-boule',
                        deviceId: 'gb-1',
                        grandBouleControls: recordingGrandBoule(posted),
                    });
                    loadAbuttingClips([clipA(), clipB()], []);

                    await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

                    expect(postedAt(posted, 2 * BEAT_FRAMES)).toEqual([
                        `off 60 @${2 * BEAT_FRAMES}`,
                        `sustain 0 @${2 * BEAT_FRAMES}`,
                        `on 60 @${2 * BEAT_FRAMES}`,
                    ]);
                });

                it('posts the lift once, from the window that closes on the clip end', async () => {
                    const posted: string[] = [];
                    useRealProjections();
                    stripWith({
                        type: 'grand-boule',
                        deviceId: 'gb-1',
                        grandBouleControls: recordingGrandBoule(posted),
                    });
                    loadAbuttingClips([clipA(), clipB()], []);

                    vi.mocked(getCurrentTime).mockReturnValue(0);
                    await scheduleMidiNotes(0, 2, 0, new Set<string>(), [], defaultTransportState, 120);
                    const fromClosingWindow = posted.filter((entry) => entry.startsWith('sustain 0'));
                    vi.mocked(getCurrentTime).mockReturnValue(1);
                    await scheduleMidiNotes(2, 4, 2, new Set<string>(), [], defaultTransportState, 120);

                    expect(fromClosingWindow).toEqual([`sustain 0 @${2 * BEAT_FRAMES}`]);
                    expect(posted.filter((entry) => entry.startsWith('sustain 0'))).toEqual([
                        `sustain 0 @${2 * BEAT_FRAMES}`,
                    ]);
                });

                it.each([
                    ['the ending clip listed first', true],
                    ['the starting clip listed first', false],
                ])('lets the next clip pedal press on that frame have the last word (%s)', async (_order, aFirst) => {
                    const posted: string[] = [];
                    useRealProjections();
                    stripWith({
                        type: 'grand-boule',
                        deviceId: 'gb-1',
                        grandBouleControls: recordingGrandBoule(posted),
                    });
                    loadAbuttingClips(aFirst ? [clipA(), clipB()] : [clipB(), clipA()], [
                        storedController('press', 64, 127, 0),
                    ]);

                    await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

                    expect(postedAt(posted, 2 * BEAT_FRAMES)).toEqual([
                        `off 60 @${2 * BEAT_FRAMES}`,
                        `sustain 0 @${2 * BEAT_FRAMES}`,
                        `sustain 1 @${2 * BEAT_FRAMES}`,
                        `on 60 @${2 * BEAT_FRAMES}`,
                    ]);
                });

                // Clip A presses a rounding step before its end and lifts on its closing line: both
                // land on one frame, and the export writes them in beat order, so the pedal ends up.
                const pressThenClosingLift = [
                    storedController('press', 64, 127, 2 - 1e-6),
                    storedController('lift', 64, 0, 2),
                ];

                it('keeps the clip own press a step before its closing-line lift ahead of it, so the pedal ends up', async () => {
                    const posted: string[] = [];
                    useRealProjections();
                    stripWith({
                        type: 'grand-boule',
                        deviceId: 'gb-1',
                        grandBouleControls: recordingGrandBoule(posted),
                    });
                    loadAbuttingClips([clipA(), clipB()], [], pressThenClosingLift);

                    await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

                    expect(postedAt(posted, 2 * BEAT_FRAMES).filter((entry) => entry.startsWith('sustain'))).toEqual([
                        `sustain 1 @${2 * BEAT_FRAMES}`,
                        `sustain 0 @${2 * BEAT_FRAMES}`,
                    ]);
                });

                it.each([
                    ['the ending clip listed first', true],
                    ['the starting clip listed first', false],
                ])(
                    'still lets the next clip press on that frame have the last word over both (%s)',
                    async (_order, aFirst) => {
                        const posted: string[] = [];
                        useRealProjections();
                        stripWith({
                            type: 'grand-boule',
                            deviceId: 'gb-1',
                            grandBouleControls: recordingGrandBoule(posted),
                        });
                        loadAbuttingClips(
                            aFirst ? [clipA(), clipB()] : [clipB(), clipA()],
                            [storedController('head-press', 64, 127, 0)],
                            pressThenClosingLift
                        );

                        await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

                        expect(
                            postedAt(posted, 2 * BEAT_FRAMES).filter((entry) => entry.startsWith('sustain'))
                        ).toEqual([
                            `sustain 1 @${2 * BEAT_FRAMES}`,
                            `sustain 0 @${2 * BEAT_FRAMES}`,
                            `sustain 1 @${2 * BEAT_FRAMES}`,
                        ]);
                    }
                );

                it('plays no press stored on the closing line of a comp-cut take with no pedal rows after it', async () => {
                    const posted: string[] = [];
                    useRealProjections();
                    stripWith({
                        type: 'grand-boule',
                        deviceId: 'gb-1',
                        grandBouleControls: recordingGrandBoule(posted),
                    });
                    loadAbuttingClips(
                        [clipA(), clipB()],
                        [],
                        [
                            storedController('down', 64, 127, 0),
                            storedController('lift', 64, 0, 1.5),
                            storedController('re-press', 64, 127, 2),
                        ]
                    );

                    await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

                    expect(posted.filter((entry) => entry.startsWith('sustain'))).toEqual([
                        'sustain 1 @0',
                        `sustain 0 @${1.5 * BEAT_FRAMES}`,
                    ]);
                });

                it('drops a partial sustain stored on the closing line, leaving the pedal at the boundary to the next clip', async () => {
                    const posted: string[] = [];
                    useRealProjections();
                    stripWith({
                        type: 'grand-boule',
                        deviceId: 'gb-1',
                        grandBouleControls: recordingGrandBoule(posted),
                    });
                    // Sustain is a continuous position, so a half-pedal row on the closing line is
                    // no lift: the boundary posts nothing for it, and clip B's own press decides.
                    loadAbuttingClips(
                        [clipA(), clipB()],
                        [storedController('press', 64, 127, 0)],
                        [storedController('down', 64, 127, 0), storedController('half', 64, 63, 2)]
                    );

                    await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

                    expect(postedAt(posted, 2 * BEAT_FRAMES)).toEqual([
                        `off 60 @${2 * BEAT_FRAMES}`,
                        `sustain 1 @${2 * BEAT_FRAMES}`,
                        `on 60 @${2 * BEAT_FRAMES}`,
                    ]);
                    expect(posted.filter((entry) => entry.startsWith('sustain'))).toEqual([
                        'sustain 1 @0',
                        `sustain 1 @${2 * BEAT_FRAMES}`,
                    ]);
                });
            });

            it('lands a release and a controller on one beat on one frame at a fractional samples-per-beat tempo', async () => {
                // 113 BPM at 44.1 kHz is 23 415.9 samples per beat. With the clock
                // standing half a sample off the grid, placing the release as the
                // start frame plus a length rounds one frame away from placing the
                // controller at its beat.
                const posted: string[] = [];
                engineStub.sampleRate = 44_100;
                vi.mocked(getCurrentTime).mockReturnValue(26.5 / 44_100);
                stripWith({ type: 'grand-boule', deviceId: 'gb-1', grandBouleControls: recordingGrandBoule(posted) });
                loadTrack('grand-boule', 'gb-1', {
                    notesByClipId: { 'clip-1': [note('n1', 1, 1)] },
                    ccByClipId: { 'clip-1': [storedController('down', 64, 127, 2)] },
                });

                await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], { ...defaultTransportState, tempo: 113 }, 113);

                const releaseFrame = posted.find((entry) => entry.startsWith('off'))?.split('@')[1];
                const pedalFrame = posted.find((entry) => entry.startsWith('sustain'))?.split('@')[1];
                expect(releaseFrame).toBeDefined();
                expect(releaseFrame).toBe(pedalFrame);
                expect(posted.map((entry) => entry.split(' @')[0])).toEqual(['on 60', 'off 60', 'sustain 1']);
            });
        });

        describe('stored controllers through the real projection and release', () => {
            it('posts selected frozen pedal rows on first and rolling pass windows instead of ordinary rows', async () => {
                useRealProjections();
                const handleCc = vi.fn();
                stripWith({
                    type: 'levain',
                    deviceId: 'lv-1',
                    levainControls: { noteOn: vi.fn(), noteOff: vi.fn(), noteExpression: vi.fn(), handleCc },
                });
                const sourceClip = midiClip({ startBeat: 0, endBeat: 8, loopEnabled: true, loopLength: 4 });
                const track = midiTrack({ clips: [sourceClip], devices: [{ id: 'lv-1', type: 'levain' }] });
                (trackStore as { value: unknown }).value = { tracks: [track] };
                (midiStore as { value: unknown }).value = {
                    notesByClipId: { 'clip-1': [] },
                    ccByClipId: { 'clip-1': [storedController('ordinary', 64, 0, 1)] },
                    pitchBendByClipId: {},
                };
                vi.mocked(resolveClipsWithComping).mockReturnValue([
                    {
                        ...sourceClip,
                        regionStartBeat: 0,
                        regionEndBeat: 8,
                        sourceStartBeat: 0,
                        midiTakeId: 'selected',
                        midiTakeSource: {
                            sourceClipId: 'clip-1',
                            sourceEntryBeat: 5,
                            sourceEndBeat: 9,
                            phaseHeadBeat: 0,
                            passLengthBeats: 4,
                            rows: {
                                notes: { present: true, value: [] },
                                controlChanges: {
                                    present: true,
                                    value: [storedController('selected', 64, 127, 5.25)],
                                },
                                pitchBends: { present: true, value: [] },
                            },
                        },
                    },
                ]);

                await scheduleMidiNotes(0, 1, 0, new Set<string>(), [], defaultTransportState, 120);
                await scheduleMidiNotes(4, 5, 4, new Set<string>(), [], defaultTransportState, 120);

                expect(handleCc.mock.calls).toEqual([
                    [64, 127, BEAT_FRAMES / 4, true],
                    [64, 127, BEAT_FRAMES / 4, true],
                ]);
            });
            it('releases every pedal and controller a real schedule left engaged, on stop', async () => {
                const levain = { noteOn: vi.fn(), noteOff: vi.fn(), noteExpression: vi.fn(), handleCc: vi.fn() };
                const grandBoule = {
                    noteOn: vi.fn(),
                    noteOff: vi.fn(),
                    noteExpression: vi.fn(),
                    setSustain: vi.fn(),
                    setSostenuto: vi.fn(),
                    setUnaCorda: vi.fn(),
                };
                const nodes: Record<string, Record<string, unknown>> = {
                    'levain-track': { type: 'levain', deviceId: 'levain-1', levainControls: levain },
                    'gb-track': { type: 'grand-boule', deviceId: 'gb-1', grandBouleControls: grandBoule },
                };
                engineStub.nodesFor = (trackId) => [nodes[trackId]];
                (trackStore as { value: unknown }).value = {
                    tracks: [
                        midiTrack({
                            id: 'levain-track',
                            clips: [midiClip({ id: 'levain-clip' })],
                            devices: [{ id: 'levain-1', type: 'levain' }],
                        }),
                        midiTrack({
                            id: 'gb-track',
                            clips: [midiClip({ id: 'gb-clip' })],
                            devices: [{ id: 'gb-1', type: 'grand-boule' }],
                        }),
                    ],
                };
                (midiStore as { value: unknown }).value = {
                    notesByClipId: { 'levain-clip': [], 'gb-clip': [] },
                    ccByClipId: {
                        'levain-clip': [storedController('sustain', 64, 127, 1)],
                        'gb-clip': [
                            storedController('sostenuto', 66, 127, 1),
                            storedController('unaCorda', 67, 127, 1),
                        ],
                    },
                };

                await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);
                expect(levain.handleCc).toHaveBeenCalledExactlyOnceWith(64, 127, BEAT_FRAMES, true);
                expect(grandBoule.setSostenuto).toHaveBeenCalledExactlyOnceWith(true, BEAT_FRAMES, true);
                expect(grandBoule.setUnaCorda).toHaveBeenCalledExactlyOnceWith(true, BEAT_FRAMES, true);

                releaseStoredControllers();

                expect(levain.handleCc).toHaveBeenLastCalledWith(64, 0, undefined, true);
                expect(grandBoule.setSostenuto).toHaveBeenLastCalledWith(false, undefined, true);
                expect(grandBoule.setUnaCorda).toHaveBeenLastCalledWith(false, undefined, true);
                expect(grandBoule.setSustain).not.toHaveBeenCalled();
            });

            it('opens each loop pass with the value carried into it, through the real projection', async () => {
                // 4 beats of a clip looping every 2 over content that starts 1 beat
                // in: the row before the offset is the value in force at each head.
                useRealProjections();
                const setSustain = vi.fn();
                stripWith({
                    type: 'grand-boule',
                    deviceId: 'gb-1',
                    grandBouleControls: {
                        noteOn: vi.fn(),
                        noteOff: vi.fn(),
                        noteExpression: vi.fn(),
                        setSustain,
                        setSostenuto: vi.fn(),
                        setUnaCorda: vi.fn(),
                    },
                });
                const track = midiTrack({
                    clips: [midiClip({ endBeat: 4, loopEnabled: true, loopLength: 2, midiOffsetBeats: 1 })],
                    devices: [{ id: 'gb-1', type: 'grand-boule' }],
                });
                (trackStore as { value: unknown }).value = { tracks: [track] };
                (midiStore as { value: unknown }).value = {
                    notesByClipId: { 'clip-1': [] },
                    ccByClipId: { 'clip-1': [storedController('held', 64, 127, 0.5)] },
                };

                await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

                expect(setSustain.mock.calls).toEqual([
                    [1, 0, true],
                    [1, 2 * BEAT_FRAMES, true],
                ]);
            });

            it('moves a grooved note but keeps its controller at the ungrooved frame', async () => {
                const posted: string[] = [];
                stripWith({
                    type: 'grand-boule',
                    deviceId: 'gb-1',
                    grandBouleControls: {
                        noteOn: vi.fn((note: number, _velocity: number, frame?: number) => {
                            posted.push(`on ${note} @${frame}`);
                        }),
                        noteOff: vi.fn(),
                        noteExpression: vi.fn(),
                        setSustain: vi.fn((position: number, frame?: number) => {
                            posted.push(`sustain ${position} @${frame}`);
                        }),
                        setSostenuto: vi.fn(),
                        setUnaCorda: vi.fn(),
                    },
                });
                vi.mocked(projectClipMidiEvents).mockImplementation((input) =>
                    input.events.map((event) => ({
                        ...event,
                        startBeat: input.iterationStartBeat + event.startBeat - input.midiOffsetBeats + 0.25,
                    }))
                );
                loadTrack('grand-boule', 'gb-1', {
                    notesByClipId: { 'clip-1': [{ id: 'n1', pitch: 60, startBeat: 1, duration: 0.5, velocity: 100 }] },
                    ccByClipId: { 'clip-1': [storedController('down', 64, 127, 1)] },
                });

                await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

                expect(posted).toEqual([`sustain 1 @${BEAT_FRAMES}`, `on 60 @${BEAT_FRAMES + BEAT_FRAMES / 4}`]);
            });
        });

        // A relocation opens its window at the destination and clock, so the destination is frame 0.
        // The restore reads the same projection the window emits through, so the sustain moves the
        // instrument is told at that frame are exactly the value in force there, once.
        describe('a relocation through the real projections', () => {
            async function relocateTo(
                destination: number,
                lane: ReturnType<typeof storedController>[],
                clip: Record<string, unknown>
            ): Promise<string[]> {
                return relocateTrackTo(destination, [{ lane, clip }]);
            }

            type RelocationOptions = {
                /** The instrument the track routes stored controllers to: the Grand Boule's sustain, or a Levain's raw controller. */
                instrument?: 'grand-boule' | 'levain';
                /** Devices after the instrument in the rack. */
                rackAfterInstrument?: { id: string; type: string }[];
                /** What stored playback already moved on the device, as a relocation finds it. */
                alreadyMoved?: 'sustain' | 'cc11' | 'nothing';
                /** The clips (by index) that have a stored lane but no note list. */
                withoutNoteList?: readonly number[];
            };

            /** A relocation of a track whose clips (each with its stored controller lane) are listed in track order. */
            async function relocateTrackTo(
                destination: number,
                clips: { lane: ReturnType<typeof storedController>[]; clip: Record<string, unknown> }[],
                {
                    instrument = 'grand-boule',
                    rackAfterInstrument = [],
                    alreadyMoved = 'sustain',
                    withoutNoteList = [],
                }: RelocationOptions = {}
            ): Promise<string[]> {
                const posted: string[] = [];
                const deviceId = instrument === 'levain' ? 'lv-1' : 'gb-1';
                vi.mocked(projectClipControllerEvents).mockImplementation(realMidiUseCases.projectClipControllerEvents);
                vi.mocked(projectClipControllerRestore).mockImplementation(
                    realMidiUseCases.projectClipControllerRestore
                );
                if (instrument === 'levain') {
                    stripWith({
                        type: 'levain',
                        deviceId,
                        levainControls: {
                            handleCc: vi.fn((cc: number, value: number, frame?: number) => {
                                posted.push(`cc${cc} ${value} @${frame}`);
                            }),
                        },
                    });
                } else {
                    stripWith({
                        type: 'grand-boule',
                        deviceId,
                        grandBouleControls: {
                            noteOn: vi.fn(),
                            noteOff: vi.fn(),
                            noteExpression: vi.fn(),
                            setSustain: vi.fn((position: number, frame?: number) => {
                                posted.push(`sustain ${position} @${frame}`);
                            }),
                            setSostenuto: vi.fn(),
                            setUnaCorda: vi.fn(),
                        },
                    });
                }
                if (alreadyMoved === 'sustain') {
                    noteStoredControllerPost({ trackId: 'track-1', deviceId, deviceType: instrument, pedal: 64 });
                } else if (alreadyMoved === 'cc11') {
                    noteStoredControllerPost({ trackId: 'track-1', deviceId, deviceType: instrument, controller: 11 });
                }
                (trackStore as { value: unknown }).value = {
                    tracks: [
                        midiTrack({
                            clips: clips.map(({ clip }, index) => midiClip({ id: `clip-${index + 1}`, ...clip })),
                            devices: [{ id: deviceId, type: instrument }, ...rackAfterInstrument],
                        }),
                    ],
                };
                (midiStore as { value: unknown }).value = {
                    notesByClipId: Object.fromEntries(
                        clips.flatMap((_, index) =>
                            withoutNoteList.includes(index) ? [] : [[`clip-${index + 1}`, []]]
                        )
                    ),
                    ccByClipId: Object.fromEntries(clips.map(({ lane }, index) => [`clip-${index + 1}`, lane])),
                };

                await scheduleMidiNotes(
                    destination,
                    destination + 1,
                    destination,
                    new Set<string>(),
                    [],
                    defaultTransportState,
                    120,
                    undefined,
                    true
                );
                return posted;
            }

            const oneBeatLoopFromThird = { startBeat: 1 / 3, endBeat: 1 / 3 + 8, loopEnabled: true, loopLength: 1 };

            it('sends only the head carry at a pass head of a one-beat loop that starts at 1/3', async () => {
                const posted = await relocateTo(
                    13 / 3,
                    [storedController('down', 64, 127, 0), storedController('up', 64, 0, 0.75)],
                    oneBeatLoopFromThird
                );

                expect(posted.filter((entry) => entry.endsWith('@0'))).toEqual(['sustain 1 @0']);
            });

            it('keeps the pedal the previous pass left down at the head of a pass that carries none', async () => {
                const posted = await relocateTo(13 / 3, [storedController('late', 64, 127, 0.5)], oneBeatLoopFromThird);

                // No row precedes the pass's visible span, so its head carries nothing and the press from
                // the pass before is still in force there, as in continuous playback: no lift; the lane's
                // own press comes half a beat in.
                expect(posted).toEqual(['sustain 1 @0', 'sustain 1 @12000']);
            });

            it('ends on the row at the destination, not the press carried from before it, with a content offset of 1/3', async () => {
                const posted = await relocateTo(
                    8 / 3,
                    [storedController('down', 64, 127, 1), storedController('up', 64, 0, 2)],
                    { startBeat: 1, endBeat: 9, midiOffsetBeats: 1 / 3 }
                );

                expect(posted.filter((entry) => entry.endsWith('@0'))).toEqual(['sustain 0 @0']);
            });

            it('carries the value in force when the next row is a fraction of a beat after the destination', async () => {
                const posted = await relocateTo(
                    2,
                    [storedController('down', 64, 127, 1), storedController('up', 64, 0, 2.0001)],
                    { startBeat: 0, endBeat: 8 }
                );

                expect(posted).toEqual(['sustain 1 @0', 'sustain 0 @2']);
            });

            describe('where a controller is one value across the channels', () => {
                it('leaves the pedal to the row another channel puts on the destination frame', async () => {
                    const posted = await relocateTo(
                        2,
                        [storedController('down', 64, 127, 1), storedController('up', 64, 0, 2, 1)],
                        { startBeat: 0, endBeat: 8 }
                    );

                    expect(posted.at(-1)).toBe('sustain 0 @0');
                    expect(posted).toEqual(['sustain 0 @0']);
                });

                it('ends on the last row of the pedal across the channels', async () => {
                    const posted = await relocateTo(
                        2,
                        [
                            storedController('early', 64, 0, 0.25),
                            storedController('other-channel', 64, 0, 0.5, 1),
                            storedController('down', 64, 127, 1),
                        ],
                        { startBeat: 0, endBeat: 8 }
                    );

                    expect(posted).toEqual(['sustain 1 @0']);
                });
            });

            describe('across the clips of a track', () => {
                const clipA = { startBeat: 0, endBeat: 4 };
                const clipB = { startBeat: 4, endBeat: 8 };

                it('keeps a pedal the earlier clip left down in a later clip that has no row for it', async () => {
                    const posted = await relocateTrackTo(5, [
                        { clip: clipA, lane: [storedController('down', 64, 127, 1)] },
                        { clip: clipB, lane: [storedController('other', 11, 90, 0.5)] },
                    ]);

                    expect(posted).toEqual(['sustain 1 @0']);
                });

                it('takes the later clip row between the earlier clip row and the destination', async () => {
                    const posted = await relocateTrackTo(5, [
                        { clip: clipA, lane: [storedController('down', 64, 127, 1)] },
                        { clip: clipB, lane: [storedController('up', 64, 0, 0.5)] },
                    ]);

                    expect(posted).toEqual(['sustain 0 @0']);
                });

                it('takes the row that is later on the timeline when the clips are listed the other way round', async () => {
                    const posted = await relocateTrackTo(5, [
                        { clip: clipB, lane: [storedController('up', 64, 0, 0.5)] },
                        { clip: clipA, lane: [storedController('down', 64, 127, 1)] },
                    ]);

                    expect(posted).toEqual(['sustain 0 @0']);
                });

                it('plays only the fragment of a clip the comp resolution leaves, as the window does', async () => {
                    // A comp region replaces the clip from 1.5 on, so its lift at 2 is never played.
                    vi.mocked(resolveClipsWithComping).mockImplementation((_trackId, trackClips) =>
                        trackClips.map((clip) => {
                            const endBeat = clip.id === 'clip-1' ? 1.5 : clip.endBeat;
                            return {
                                ...clip,
                                endBeat,
                                regionStartBeat: clip.startBeat,
                                regionEndBeat: endBeat,
                                sourceStartBeat: clip.startBeat,
                            };
                        })
                    );

                    const posted = await relocateTrackTo(5, [
                        { clip: clipA, lane: [storedController('down', 64, 127, 1), storedController('up', 64, 0, 2)] },
                        { clip: clipB, lane: [] },
                    ]);

                    expect(posted).toEqual(['sustain 1 @0']);
                });

                describe('where no clip of the track plays at the destination', () => {
                    it('keeps down a pedal the clip before the gap left down', async () => {
                        const posted = await relocateTrackTo(6, [
                            { clip: clipA, lane: [storedController('down', 64, 127, 1)] },
                        ]);

                        expect(posted).toEqual(['sustain 1 @0']);
                    });

                    it('carries up a pedal the clip before the gap lifted', async () => {
                        const posted = await relocateTrackTo(6, [
                            {
                                clip: clipA,
                                lane: [storedController('down', 64, 127, 1), storedController('up', 64, 0, 2)],
                            },
                        ]);

                        expect(posted).toEqual(['sustain 0 @0']);
                    });

                    it('lifts a touched pedal that no clip before the destination left a value for', async () => {
                        const posted = await relocateTrackTo(6, [
                            { clip: { startBeat: 8, endBeat: 12 }, lane: [storedController('down', 64, 127, 0.5)] },
                        ]);

                        expect(posted).toEqual(['sustain 0 @0']);
                    });
                });

                describe('on the device the window routes stored controllers to', () => {
                    const laterEmptyClip = { clip: { startBeat: 8, endBeat: 12 }, lane: [] };

                    it('carries across a gap on a device stored playback has not posted to, as inside a later clip', async () => {
                        const clips = [{ clip: clipA, lane: [storedController('down', 64, 127, 1)] }, laterEmptyClip];

                        expect(await relocateTrackTo(6, clips, { alreadyMoved: 'nothing' })).toEqual(['sustain 1 @0']);
                        expect(await relocateTrackTo(9, clips, { alreadyMoved: 'nothing' })).toEqual(['sustain 1 @0']);
                    });

                    it('posts the same for a gap and for a clip on a track the window routes no stored controllers on', async () => {
                        const clips = [{ clip: clipA, lane: [storedController('down', 64, 127, 1)] }, laterEmptyClip];
                        const rackAfterInstrument = [{ id: 'yeast-1', type: 'yeast' }];

                        const inGap = await relocateTrackTo(6, clips, { rackAfterInstrument });
                        const inClip = await relocateTrackTo(9, clips, { rackAfterInstrument });

                        // The window never presses a pedal on a Yeast track, so a pedal stored playback moved
                        // there is lifted by the sweep in both, never carried down.
                        expect(inClip).toEqual(['sustain 0 @0']);
                        expect(inGap).toEqual(inClip);
                    });
                });

                describe('on a Levain', () => {
                    const levainClip = { startBeat: 0, endBeat: 8 };
                    const expressionLane = [storedController('mid', 11, 64, 6), storedController('low', 11, 0, 7.5)];

                    it('returns a controller no row is in force for to the instrument default at the destination frame', async () => {
                        const posted = await relocateTrackTo(0, [{ clip: levainClip, lane: expressionLane }], {
                            instrument: 'levain',
                            alreadyMoved: 'cc11',
                        });

                        expect(posted).toEqual(['cc11 127 @0']);
                    });

                    it('keeps the value of a controller a row is in force for', async () => {
                        const posted = await relocateTrackTo(7, [{ clip: levainClip, lane: expressionLane }], {
                            instrument: 'levain',
                            alreadyMoved: 'cc11',
                        });

                        // The value in force at 7, then the lane's own row half a beat in.
                        expect(posted).toEqual(['cc11 64 @0', 'cc11 0 @12000']);
                    });

                    it('leaves a controller stored playback never moved alone', async () => {
                        const posted = await relocateTrackTo(0, [{ clip: levainClip, lane: expressionLane }], {
                            instrument: 'levain',
                            alreadyMoved: 'nothing',
                        });

                        expect(posted).toEqual([]);
                    });
                });

                describe('in the order the window posts the moves', () => {
                    const firstClip = { startBeat: 0, endBeat: 4 };
                    const offsetClip = { startBeat: 0.3, endBeat: 4, midiOffsetBeats: 0.6 };

                    it('ends on the later clip for two moves a rounding step apart in beat', async () => {
                        // The second clip's row is placed at timeline beat 1.9999999999999998, a step before the
                        // first clip's at 2: one sample frame, where the later clip is the last word.
                        const posted = await relocateTrackTo(3, [
                            { clip: firstClip, lane: [storedController('first', 64, 127, 2)] },
                            { clip: offsetClip, lane: [storedController('second', 64, 0, 2.3)] },
                        ]);

                        expect(posted).toEqual(['sustain 0 @0']);
                    });

                    it('ends where the window does when both rows sit on the destination', async () => {
                        const clips = [
                            { clip: firstClip, lane: [storedController('first', 64, 127, 2)] },
                            { clip: firstClip, lane: [storedController('second', 64, 0, 2)] },
                        ];

                        const window = await relocateTrackTo(2, clips);
                        const restore = await relocateTrackTo(3, clips);

                        expect(window).toEqual(['sustain 1 @0', 'sustain 0 @0']);
                        expect(restore).toEqual(['sustain 0 @0']);
                    });

                    it('ends on the clip listed first when the clips are listed the other way round', async () => {
                        const posted = await relocateTrackTo(3, [
                            { clip: firstClip, lane: [storedController('second', 64, 0, 2)] },
                            { clip: firstClip, lane: [storedController('first', 64, 127, 2)] },
                        ]);

                        expect(posted).toEqual(['sustain 1 @0']);
                    });
                });

                it('carries the controllers of a clip that has no note list, as the window plays them', async () => {
                    const posted = await relocateTrackTo(
                        5,
                        [
                            { clip: clipA, lane: [storedController('down', 64, 127, 1)] },
                            { clip: clipB, lane: [] },
                        ],
                        { withoutNoteList: [0] }
                    );

                    expect(posted).toEqual(['sustain 1 @0']);
                });

                it('does not play the controllers of a muted clip', async () => {
                    const posted = await relocateTrackTo(5, [
                        { clip: clipA, lane: [storedController('down', 64, 127, 1)] },
                        { clip: { ...clipA, muted: true }, lane: [storedController('up', 64, 0, 2)] },
                        { clip: clipB, lane: [] },
                    ]);

                    expect(posted).toEqual(['sustain 1 @0']);
                });
            });
        });

        // A mute withholds a track's stored moves without releasing anything, so the window the track
        // schedules again in restores the value in force at its start, as a relocation does. Each window is
        // one beat on an absolute clock, so a beat's frame is its beat times BEAT_FRAMES.
        describe('a track that schedules again after a mute', () => {
            const sustainLane = [storedController('down', 64, 127, 1), storedController('up', 64, 0, 3)];
            const notesOnEveryBeat = Array.from({ length: 8 }, (_, beat) => ({
                id: `n${beat}`,
                pitch: 60,
                startBeat: beat,
                duration: 0.5,
                velocity: 100,
            }));

            function recordGrandBoule(): string[] {
                const posted: string[] = [];
                stripWith({
                    type: 'grand-boule',
                    deviceId: 'gb-1',
                    grandBouleControls: {
                        noteOn: vi.fn((note: number, _velocity: number, frame?: number) => {
                            posted.push(`on ${note} @${frame}`);
                        }),
                        noteOff: vi.fn(),
                        noteExpression: vi.fn(),
                        setSustain: vi.fn((position: number, frame?: number) => {
                            posted.push(`sustain ${position} @${frame}`);
                        }),
                        setSostenuto: vi.fn(),
                        setUnaCorda: vi.fn(),
                    },
                });
                return posted;
            }

            /** Replace the track the way the store does, with a fresh clip list, so every per-list cache sees the edit. */
            function loadMutedState(
                { trackMuted = false, clipMuted = false }: { trackMuted?: boolean; clipMuted?: boolean },
                clip: Record<string, unknown> = { startBeat: 0, endBeat: 8 }
            ) {
                (trackStore as { value: unknown }).value = {
                    tracks: [
                        midiTrack({
                            muted: trackMuted,
                            clips: [midiClip({ ...clip, muted: clipMuted })],
                            devices: [{ id: 'gb-1', type: 'grand-boule' }],
                        }),
                    ],
                };
            }

            async function playBeats(fromBeat: number, toBeat: number) {
                for (let beat = fromBeat; beat < toBeat; beat++) {
                    await scheduleMidiNotes(beat, beat + 1, 0, new Set<string>(), [], defaultTransportState, 120);
                }
            }

            beforeEach(() => {
                useRealProjections();
                (midiStore as { value: unknown }).value = {
                    notesByClipId: { 'clip-1': notesOnEveryBeat },
                    ccByClipId: { 'clip-1': sustainLane },
                };
            });

            it('lifts the sustain a track mute kept it from lifting, at the resume frame before its notes', async () => {
                const posted = recordGrandBoule();
                loadMutedState({});
                await playBeats(0, 2);
                loadMutedState({ trackMuted: true });
                await playBeats(2, 4);
                loadMutedState({});
                await playBeats(4, 6);

                expect(posted).toEqual([
                    'on 60 @0',
                    `sustain 1 @${BEAT_FRAMES}`,
                    `on 60 @${BEAT_FRAMES}`,
                    `sustain 0 @${4 * BEAT_FRAMES}`,
                    `on 60 @${4 * BEAT_FRAMES}`,
                    `on 60 @${5 * BEAT_FRAMES}`,
                ]);
            });

            it('chases the sustain a disabled track kept it from lifting when enabled mid-roll', async () => {
                const posted = recordGrandBoule();
                const loadDisabledState = (disabled: boolean) => {
                    (trackStore as { value: unknown }).value = {
                        tracks: [
                            midiTrack({
                                disabled,
                                clips: [midiClip({ startBeat: 0, endBeat: 8 })],
                                devices: [{ id: 'gb-1', type: 'grand-boule' }],
                            }),
                        ],
                    };
                };
                loadDisabledState(false);
                await playBeats(0, 2);
                loadDisabledState(true);
                await playBeats(2, 4);
                expect(hasStoredControllersTrackMuteWithheld('track-1')).toBe(true);
                loadDisabledState(false);
                await playBeats(4, 6);

                expect(posted).toEqual([
                    'on 60 @0',
                    `sustain 1 @${BEAT_FRAMES}`,
                    `on 60 @${BEAT_FRAMES}`,
                    `sustain 0 @${4 * BEAT_FRAMES}`,
                    `on 60 @${4 * BEAT_FRAMES}`,
                    `on 60 @${5 * BEAT_FRAMES}`,
                ]);
            });

            it('presses at the resume frame the sustain a track mute kept it from pressing, with no lift first', async () => {
                (midiStore as { value: unknown }).value = {
                    notesByClipId: { 'clip-1': notesOnEveryBeat },
                    ccByClipId: { 'clip-1': [storedController('down', 64, 127, 1), storedController('up', 64, 0, 6)] },
                };
                const posted = recordGrandBoule();
                loadMutedState({});
                await playBeats(0, 1);
                loadMutedState({ trackMuted: true });
                await playBeats(1, 3);
                loadMutedState({});
                await playBeats(3, 5);

                expect(posted).toEqual([
                    'on 60 @0',
                    `sustain 1 @${3 * BEAT_FRAMES}`,
                    `on 60 @${3 * BEAT_FRAMES}`,
                    `on 60 @${4 * BEAT_FRAMES}`,
                ]);
            });

            it('lifts the sustain a clip mute kept it from lifting, at the resume frame before its notes', async () => {
                const posted = recordGrandBoule();
                loadMutedState({});
                await playBeats(0, 2);
                loadMutedState({ clipMuted: true });
                await playBeats(2, 4);
                loadMutedState({});
                await playBeats(4, 6);

                expect(posted).toEqual([
                    'on 60 @0',
                    `sustain 1 @${BEAT_FRAMES}`,
                    `on 60 @${BEAT_FRAMES}`,
                    `sustain 0 @${4 * BEAT_FRAMES}`,
                    `on 60 @${4 * BEAT_FRAMES}`,
                    `on 60 @${5 * BEAT_FRAMES}`,
                ]);
            });

            it('restores the value in force when the track resumes past the end of its clip', async () => {
                const posted = recordGrandBoule();
                const clipEndingAtFour = { startBeat: 0, endBeat: 4 };
                loadMutedState({}, clipEndingAtFour);
                await playBeats(0, 2);
                loadMutedState({ trackMuted: true }, clipEndingAtFour);
                await playBeats(2, 5);
                loadMutedState({}, clipEndingAtFour);
                await playBeats(5, 7);

                expect(posted).toEqual([
                    'on 60 @0',
                    `sustain 1 @${BEAT_FRAMES}`,
                    `on 60 @${BEAT_FRAMES}`,
                    `sustain 0 @${5 * BEAT_FRAMES}`,
                ]);
            });

            it('posts only the windows own moves when nothing was muted', async () => {
                const posted = recordGrandBoule();
                loadMutedState({});
                await playBeats(0, 6);

                expect(posted).toEqual([
                    'on 60 @0',
                    `sustain 1 @${BEAT_FRAMES}`,
                    `on 60 @${BEAT_FRAMES}`,
                    `on 60 @${2 * BEAT_FRAMES}`,
                    `sustain 0 @${3 * BEAT_FRAMES}`,
                    `on 60 @${3 * BEAT_FRAMES}`,
                    `on 60 @${4 * BEAT_FRAMES}`,
                    `on 60 @${5 * BEAT_FRAMES}`,
                ]);
            });

            describe('beside a sibling clip that stays muted', () => {
                const siblingNotes = notesOnEveryBeat.map((note) => ({ ...note, id: `sibling-${note.id}`, pitch: 72 }));

                /** Track `track-1` with `clip-1` (the sustain lane) and `clip-2` over the same span, each list fresh. */
                function loadWithSibling({ trackMuted, siblingMuted }: { trackMuted: boolean; siblingMuted: boolean }) {
                    (trackStore as { value: unknown }).value = {
                        tracks: [
                            midiTrack({
                                muted: trackMuted,
                                clips: [
                                    midiClip({ id: 'clip-1', startBeat: 0, endBeat: 8 }),
                                    midiClip({ id: 'clip-2', startBeat: 0, endBeat: 8, muted: siblingMuted }),
                                ],
                                devices: [{ id: 'gb-1', type: 'grand-boule' }],
                            }),
                        ],
                    };
                }

                it('lifts at the track-mute resume though a muted sibling with a lane overlaps it', async () => {
                    (midiStore as { value: unknown }).value = {
                        notesByClipId: { 'clip-1': notesOnEveryBeat, 'clip-2': siblingNotes },
                        ccByClipId: { 'clip-1': sustainLane, 'clip-2': [storedController('wheel', 1, 64, 0)] },
                    };
                    const posted = recordGrandBoule();
                    loadWithSibling({ trackMuted: false, siblingMuted: true });
                    await playBeats(0, 2);
                    loadWithSibling({ trackMuted: true, siblingMuted: true });
                    await playBeats(2, 4);
                    loadWithSibling({ trackMuted: false, siblingMuted: true });
                    await playBeats(4, 6);

                    expect(posted).toEqual([
                        'on 60 @0',
                        `sustain 1 @${BEAT_FRAMES}`,
                        `on 60 @${BEAT_FRAMES}`,
                        `sustain 0 @${4 * BEAT_FRAMES}`,
                        `on 60 @${4 * BEAT_FRAMES}`,
                        `on 60 @${5 * BEAT_FRAMES}`,
                    ]);
                });

                it('still chases the sibling when it is unmuted after the track-mute resume', async () => {
                    // The track-mute restore at 4 leaves the muted sibling out; its press at 5 is never played,
                    // so its unmute at 6 owes the press still in force there.
                    (midiStore as { value: unknown }).value = {
                        notesByClipId: { 'clip-1': notesOnEveryBeat, 'clip-2': [] },
                        ccByClipId: { 'clip-1': sustainLane, 'clip-2': [storedController('late', 64, 127, 5)] },
                    };
                    const posted = recordGrandBoule();
                    loadWithSibling({ trackMuted: false, siblingMuted: true });
                    await playBeats(0, 2);
                    loadWithSibling({ trackMuted: true, siblingMuted: true });
                    await playBeats(2, 4);
                    loadWithSibling({ trackMuted: false, siblingMuted: true });
                    await playBeats(4, 6);
                    loadWithSibling({ trackMuted: false, siblingMuted: false });
                    await playBeats(6, 8);

                    expect(posted).toEqual([
                        'on 60 @0',
                        `sustain 1 @${BEAT_FRAMES}`,
                        `on 60 @${BEAT_FRAMES}`,
                        `sustain 0 @${4 * BEAT_FRAMES}`,
                        `on 60 @${4 * BEAT_FRAMES}`,
                        `on 60 @${5 * BEAT_FRAMES}`,
                        `sustain 1 @${6 * BEAT_FRAMES}`,
                        `on 60 @${6 * BEAT_FRAMES}`,
                        `on 60 @${7 * BEAT_FRAMES}`,
                    ]);
                });
            });

            // A clip mute is owed per clip: each recorded clip resumes on its own, whatever other clips stay muted,
            // and only a muted clip whose lane has a row and overlaps the half-open window withholds anything.
            describe('one clip at a time', () => {
                /** Track `track-1` with these clips, `clip-1` first, as a fresh list the way the store replaces it. */
                function loadClips(clips: Record<string, unknown>[]) {
                    (trackStore as { value: unknown }).value = {
                        tracks: [
                            midiTrack({
                                clips: clips.map((clip) => midiClip(clip)),
                                devices: [{ id: 'gb-1', type: 'grand-boule' }],
                            }),
                        ],
                    };
                }

                const laneClip = (muted: boolean) => ({ id: 'clip-1', startBeat: 0, endBeat: 8, muted });
                const ordinaryRun = [
                    'on 60 @0',
                    `sustain 1 @${BEAT_FRAMES}`,
                    `on 60 @${BEAT_FRAMES}`,
                    `on 60 @${2 * BEAT_FRAMES}`,
                    `sustain 0 @${3 * BEAT_FRAMES}`,
                    `on 60 @${3 * BEAT_FRAMES}`,
                    `on 60 @${4 * BEAT_FRAMES}`,
                    `on 60 @${5 * BEAT_FRAMES}`,
                ];

                it('lifts at the unmute of one clip while another clip with a lane stays muted', async () => {
                    (midiStore as { value: unknown }).value = {
                        notesByClipId: { 'clip-1': notesOnEveryBeat, 'clip-2': [] },
                        ccByClipId: { 'clip-1': sustainLane, 'clip-2': [storedController('wheel', 1, 64, 0)] },
                    };
                    const mutedSibling = { id: 'clip-2', startBeat: 0, endBeat: 8, muted: true };
                    const posted = recordGrandBoule();
                    loadClips([laneClip(false), mutedSibling]);
                    await playBeats(0, 2);
                    loadClips([laneClip(true), mutedSibling]);
                    await playBeats(2, 4);
                    loadClips([laneClip(false), mutedSibling]);
                    await playBeats(4, 9);

                    expect(posted).toEqual([
                        'on 60 @0',
                        `sustain 1 @${BEAT_FRAMES}`,
                        `on 60 @${BEAT_FRAMES}`,
                        `sustain 0 @${4 * BEAT_FRAMES}`,
                        `on 60 @${4 * BEAT_FRAMES}`,
                        `on 60 @${5 * BEAT_FRAMES}`,
                        `on 60 @${6 * BEAT_FRAMES}`,
                        `on 60 @${7 * BEAT_FRAMES}`,
                        // The sibling's own mute ends with the clip at 8, and is chased there.
                        `sustain 0 @${8 * BEAT_FRAMES}`,
                    ]);
                });

                it('chases a clip that stays muted until it ends in the first window after its end', async () => {
                    // The muted clip's lift at 2 never plays, so the press clip-1 left is in force at 3.
                    (midiStore as { value: unknown }).value = {
                        notesByClipId: { 'clip-1': notesOnEveryBeat, 'clip-2': [] },
                        ccByClipId: {
                            'clip-1': [storedController('down', 64, 127, 1)],
                            'clip-2': [storedController('up', 64, 0, 2)],
                        },
                    };
                    const posted = recordGrandBoule();
                    loadClips([laneClip(false), { id: 'clip-2', startBeat: 0, endBeat: 3, muted: true }]);
                    await playBeats(0, 5);

                    expect(posted).toEqual([
                        'on 60 @0',
                        `sustain 1 @${BEAT_FRAMES}`,
                        `on 60 @${BEAT_FRAMES}`,
                        `on 60 @${2 * BEAT_FRAMES}`,
                        `sustain 1 @${3 * BEAT_FRAMES}`,
                        `on 60 @${3 * BEAT_FRAMES}`,
                        `on 60 @${4 * BEAT_FRAMES}`,
                    ]);
                });

                it('owes no chase for a muted clip that has notes but no stored lane', async () => {
                    (midiStore as { value: unknown }).value = {
                        notesByClipId: {
                            'clip-1': notesOnEveryBeat,
                            'clip-3': notesOnEveryBeat.map((note) => ({ ...note, id: `muted-${note.id}`, pitch: 72 })),
                        },
                        ccByClipId: { 'clip-1': sustainLane },
                        pitchBendByClipId: {},
                    };
                    const posted = recordGrandBoule();
                    loadClips([laneClip(false), { id: 'clip-3', startBeat: 0, endBeat: 4, muted: true }]);
                    await playBeats(0, 6);

                    expect(posted).toEqual(ordinaryRun);
                });

                it('owes no chase for a muted clip that only abuts the windows it was muted in', async () => {
                    // clip-4 starts at 4 and is unmuted there, so its mute never overlapped the window [3, 4).
                    (midiStore as { value: unknown }).value = {
                        notesByClipId: { 'clip-1': notesOnEveryBeat, 'clip-4': [] },
                        ccByClipId: { 'clip-1': sustainLane, 'clip-4': [storedController('wheel', 1, 64, 0)] },
                    };
                    const laterClip = (muted: boolean) => ({ id: 'clip-4', startBeat: 4, endBeat: 8, muted });
                    const posted = recordGrandBoule();
                    loadClips([laneClip(false), laterClip(true)]);
                    await playBeats(0, 4);
                    loadClips([laneClip(false), laterClip(false)]);
                    await playBeats(4, 6);

                    expect(posted).toEqual(ordinaryRun);
                });
            });

            // Playback restarts at 2 under the held press: a start does not chase, so the new playback posts
            // only its own windows, never a stale resume restore of the press at 2.
            const restartedAtTwo = [
                `on 60 @${2 * BEAT_FRAMES}`,
                `sustain 0 @${3 * BEAT_FRAMES}`,
                `on 60 @${3 * BEAT_FRAMES}`,
            ];

            it.each([
                { mute: 'track', muted: { trackMuted: true } },
                { mute: 'clip', muted: { clipMuted: true } },
            ])('owes nothing to the next playback once a stop ends a $mute mute', async ({ muted }) => {
                const posted = recordGrandBoule();
                loadMutedState({});
                await playBeats(0, 2);
                loadMutedState(muted);
                await playBeats(2, 3);

                releaseStoredControllers();
                loadMutedState({});
                posted.length = 0;
                await playBeats(2, 4);

                expect(posted).toEqual(restartedAtTwo);
            });

            it.each([
                { mute: 'track', muted: { trackMuted: true } },
                { mute: 'clip', muted: { clipMuted: true } },
            ])(
                'owes nothing to the next session once the scheduler is disposed during a $mute mute',
                async ({ muted }) => {
                    const posted = recordGrandBoule();
                    loadMutedState({});
                    await playBeats(0, 2);
                    loadMutedState(muted);
                    await playBeats(2, 3);

                    disposePlayheadScheduler();
                    loadMutedState({});
                    posted.length = 0;
                    await playBeats(2, 4);

                    expect(posted).toEqual(restartedAtTwo);
                }
            );
        });
    });
});

/**
 * The loop anchor's pass-through into the live scheduler (#5198). The selector,
 * the per-note admission, and the projection each read `clip.loopOriginBeat`,
 * and all three must read the SAME anchor. What each case observes: the
 * positive-advance clip pins the conjunction only — its past-region row is one
 * every anchorless gate admits and only the three anchored sites together
 * drop, so a single-site detachment there leaves it silent all the same. The
 * negative-advance clip is the per-site oracle — its high row sits in
 * `[loopLength, loopLength - advance)`, which the anchored window admits and
 * every anchorless gate drops, so reverting the selector, the admission, or
 * the projection alone to the anchorless form silences audible material. The
 * Yeast case pins the same anchor on the rack path, whose candidates and
 * rack-owned notes never run the three per-note gates. The synth cases run
 * the real projection — the plain placement stand-in above never reads the
 * anchor.
 */
describe('scheduleMidiNotes carries the loop anchor through selection, admission, and projection', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        forgetStoredControllerEngagements();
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
        // The real projection, as production dispatches it through the barrel.
        vi.mocked(projectClipMidiEvents).mockImplementation((input) => realMidiUseCases.projectClipMidiEvents(input));
        vi.mocked(processYeastMidi).mockImplementation((input) => Promise.resolve([...input.events]));
        vi.mocked(projectCommittedGroove).mockImplementation(({ events }) => events);
        engineStub.sampleRate = 48_000;
        vi.mocked(ensureTrackStrip).mockImplementation(
            (trackId) =>
                ({
                    gainNode: {},
                    preFaderTap: { connect: vi.fn() },
                    deviceNodes: engineStub.nodesFor(trackId),
                }) as never
        );
        shouldPlayProbability.mockImplementation(() => true);
        vi.mocked(getCurrentTime).mockReturnValue(0);
    });

    /**
     * The state a born-looped clip (start 0, anchor 0, loop 4) carries after a
     * start trim to 4: the head advanced to 4, the anchor kept at 0 (advance
     * 4), the offset wrapped to its phase 0, and the stored rows ridden by the
     * wrap's −4 so every relative keeps the raw advance's figure — the loop
     * head at −4, one row of source material a beat past the region end at
     * 0.5.
     */
    function anchoredTrimmedClip(): Clip {
        return {
            id: 'clip-1',
            type: 'midi',
            muted: false,
            startBeat: 4,
            endBeat: 12,
            gain: 1,
            loopEnabled: true,
            loopLength: 4,
            loopOriginBeat: 0,
            midiOffsetBeats: 0,
        } as Clip;
    }

    const anchoredTrimmedNotes = () => [
        { id: 'n-loop-head', pitch: 60, startBeat: -4, duration: 1, velocity: 100 },
        { id: 'n-past-region', pitch: 72, startBeat: 0.5, duration: 0.25, velocity: 100 },
    ];

    it('sounds the trimmed-in loop head at its pass placement and stays silent past the region', async () => {
        // The anchored window [−4, 0) admits the head and the projection wraps
        // it onto the pass opening at beat 4 — the accumulated position, so the
        // note-on lands on the clock's now (0 s) and sounds a half-second beat.
        // The row at 0.5 reads outside that window — it is the source material
        // past the trimmed region. Every anchorless gate admits that row, so
        // this case holds only while all three sites stay anchored: a
        // single-site detachment leaves the row silent all the same, which is
        // exactly the redundancy the negative-advance case below breaks apart.
        const track = midiTrack({ clips: [anchoredTrimmedClip()] });
        (trackStore as { value: unknown }).value = { tracks: [track] };
        (midiStore as { value: unknown }).value = { notesByClipId: { 'clip-1': anchoredTrimmedNotes() } };

        await scheduleMidiNotes(4, 8, 4, new Set<string>(), [], defaultTransportState, 120);
        expect(vi.mocked(scheduleNote)).toHaveBeenCalledTimes(1);
        expect(vi.mocked(scheduleNote).mock.calls[0]?.[2]).toBe(60);
        // The pass opening sits on the accumulated position, so the wrapped
        // head sounds immediately; a whole loop of silence here is the
        // pass-through lost.
        expect(vi.mocked(scheduleNote).mock.calls[0]?.[3]).toBe(0);
        expect(vi.mocked(scheduleNote).mock.calls[0]?.[4]).toBe(0.5);
    });

    it('sounds the row a negative advance lifts above the loop length, which every anchorless gate drops', async () => {
        // startBeat 2 under anchor 4 is a trim across the anchor: the advance
        // is −2 and the anchored window reads [2, 6). The row at relative 5
        // lives in `[loopLength, loopLength − advance)` — admitted by the
        // anchored window, dropped by the anchorless `relative < loopLength`
        // bound the selector's index, the per-note admission, and the
        // projection each fall back to. It must sound at its phase-1 slot in
        // both passes (beats 3 and 7, 0.5 s and 2.5 s on the clock anchored at
        // beat 2) beside the control row at relative 3 (beats 5 and 9), so
        // reverting any one of the three sites alone swaps the audible
        // material.
        const track = midiTrack({
            clips: [
                {
                    id: 'clip-1',
                    type: 'midi',
                    muted: false,
                    startBeat: 2,
                    endBeat: 10,
                    gain: 1,
                    loopEnabled: true,
                    loopLength: 4,
                    loopOriginBeat: 4,
                    midiOffsetBeats: 0,
                } as Clip,
            ],
        });
        (trackStore as { value: unknown }).value = { tracks: [track] };
        (midiStore as { value: unknown }).value = {
            notesByClipId: {
                'clip-1': [
                    { id: 'n-in-window', pitch: 61, startBeat: 3, duration: 0.25, velocity: 100 },
                    { id: 'n-lifted', pitch: 72, startBeat: 5, duration: 0.25, velocity: 100 },
                ],
            },
        };

        await scheduleMidiNotes(2, 10, 2, new Set<string>(), [], defaultTransportState, 120);
        const voices = vi
            .mocked(scheduleNote)
            .mock.calls.map((call) => ({ pitch: call[2], time: call[3] }))
            .sort((left, right) => left.time - right.time || left.pitch - right.pitch);
        expect(voices).toEqual([
            { pitch: 72, time: 0.5 },
            { pitch: 61, time: 1.5 },
            { pitch: 72, time: 2.5 },
            { pitch: 61, time: 3.5 },
        ]);
    });

    it('keeps the past-region row silent on the Yeast rack path while the wrapped head sounds every pass', async () => {
        // The same anchored trim routed to a Yeast rack. Its notes never run
        // the three per-note gates — the selector preselects by scheduler
        // window and a rack-owned note is admitted on its owned beat — so
        // without the Yeast chains' own anchored membership the row at 0.5
        // voiced a noteOn at 4.5 and 8.5 that the synth twin above never
        // schedules. Both passes' windows sweep the clip: the wrapped head
        // sounds once per pass on the accumulated position, the past-region
        // row never does.
        const track = midiTrack({
            clips: [anchoredTrimmedClip()],
            devices: [{ id: 'yeast-rack', type: 'yeast' }],
        });
        (trackStore as { value: unknown }).value = { tracks: [track] };
        (midiStore as { value: unknown }).value = { notesByClipId: { 'clip-1': anchoredTrimmedNotes() } };

        await scheduleMidiNotes(4, 8, 4, new Set<string>(), [], defaultTransportState, 120);
        await scheduleMidiNotes(8, 12, 8, new Set<string>(), [], defaultTransportState, 120);
        const voices = vi
            .mocked(scheduleNote)
            .mock.calls.map((call) => ({ pitch: call[2], time: call[3], duration: call[4] }))
            .sort((left, right) => left.time - right.time || left.pitch - right.pitch);
        expect(voices).toEqual([
            { pitch: 60, time: 0, duration: 0.5 },
            { pitch: 60, time: 0, duration: 0.5 },
        ]);
    });
});

/**
 * A looping clip cut off its loop grid — the right fragment of a split, or the
 * clip itself start-trimmed to the same beat — must play every pass the
 * uncut clip plays there: each note struck and held exactly as the source
 * strikes and holds it, and each chance note rolled on the occurrence the
 * source rolls it on. Both cut states carry the source's anchor (0) under a
 * head at 6, half a loop off the grid, so the source's pass seams fall at the
 * fragment's 8 and 12, not at its own head plus whole loops. The synth path
 * runs the real projection and the real probability roll; the comping double
 * stamps the anchored source start production's resolver stamps.
 */
describe('scheduleMidiNotes plays a looping clip cut off its loop grid on the source passes', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        forgetStoredControllerEngagements();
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
                sourceStartBeat: resolveLoopAnchoredStartBeat({
                    startBeat: clip.startBeat,
                    loopOriginBeat: clip.loopOriginBeat,
                    loopEnabled: clip.loopEnabled ?? false,
                }),
            }))
        );
        vi.mocked(projectClipMidiEvents).mockImplementation((input) => realMidiUseCases.projectClipMidiEvents(input));
        vi.mocked(processYeastMidi).mockImplementation((input) => Promise.resolve([...input.events]));
        vi.mocked(projectCommittedGroove).mockImplementation(({ events }) => events);
        engineStub.sampleRate = 48_000;
        vi.mocked(ensureTrackStrip).mockImplementation(
            (trackId) =>
                ({
                    gainNode: {},
                    preFaderTap: { connect: vi.fn() },
                    deviceNodes: engineStub.nodesFor(trackId),
                }) as never
        );
        shouldPlayProbability.mockImplementation(realMidiUseCases.shouldPlayMidiEvent);
        vi.mocked(getCurrentTime).mockReturnValue(0);
    });

    const PROBABILITY_SEED = 6;

    /**
     * The source's rows: one held inside the loop (1.5–2.5), one crossing the
     * loop seam (3.5–4.5, which the loop wraps onto the pass head), and a
     * 50% chance note at 1 whose rolls under seed 6 sound occurrences 1 and 2
     * and drop occurrence 3.
     */
    function sourceRows(): MidiNote[] {
        return [
            { id: 'n-held', pitch: 60, startBeat: 1.5, duration: 1, velocity: 100 },
            { id: 'n-seam', pitch: 64, startBeat: 3.5, duration: 1, velocity: 100 },
            { id: 'n-chance', pitch: 67, startBeat: 1, duration: 0.25, velocity: 100, probability: 50 },
        ] as MidiNote[];
    }

    function uncutClip(): Clip {
        return midiClip({ startBeat: 0, endBeat: 16, loopEnabled: true, loopLength: 4, loopOriginBeat: 0 });
    }

    /** What the split writer stores for the right fragment of a cut at 6: the source trimmed to 6, rows untouched. */
    function splitFragment(): Clip {
        return midiClip({
            startBeat: 6,
            endBeat: 16,
            loopEnabled: true,
            loopLength: 4,
            loopOriginBeat: 0,
            midiOffsetBeats: 6,
        });
    }

    /** What a start trim to 6 stores: the offset wrapped to its phase 2, every row ridden by the wrap's −4. */
    function startTrimmedClip(): Clip {
        return midiClip({
            startBeat: 6,
            endBeat: 16,
            loopEnabled: true,
            loopLength: 4,
            loopOriginBeat: 0,
            midiOffsetBeats: 2,
        });
    }

    function startTrimmedRows(): MidiNote[] {
        return sourceRows().map((row) => ({ ...row, startBeat: row.startBeat - 4 }));
    }

    /** The source with its head and anchor one loop later, over [4,20): its passes from 8 roll occurrences 1 and 2. */
    function sourceFromBeat4(): Clip {
        return midiClip({ startBeat: 4, endBeat: 20, loopEnabled: true, loopLength: 4, loopOriginBeat: 4 });
    }

    /**
     * That source with its head drawn back a loop to 0 while the anchor stays
     * at 4: the head's pass lies one pass ahead of the anchor's. Its rows sit
     * a loop later, so each row's phase in the anchored loop is the source's.
     */
    function headAheadOfAnchorClip(): Clip {
        return midiClip({ startBeat: 0, endBeat: 20, loopEnabled: true, loopLength: 4, loopOriginBeat: 4 });
    }

    function headAheadOfAnchorRows(): MidiNote[] {
        return sourceRows().map((row) => ({ ...row, startBeat: row.startBeat + 4 }));
    }

    type Voice = { pitch: number; beat: number; duration: number };

    /** Scheduler window edges cutting [8, 16) into widths repeating `widths`, the last cut at 16. */
    function windowEdges(widths: readonly number[]): number[] {
        const edges = [8];
        for (let index = 0; edges.at(-1)! < 16; index++) {
            edges.push(Math.min(16, edges.at(-1)! + widths[index % widths.length]!));
        }
        return edges;
    }

    const HALF_BEAT_WINDOWS = windowEdges([0.5]);

    /**
     * Every note-on the span [8, 16) strikes, in beats (the clock reads beat 0
     * at 0 s, 120 BPM), swept window by window between `edges`. Half-beat
     * windows sweep it as playback does: a window that narrow reads the loop
     * selectors' phase indexes rather than taking every row as a candidate.
     */
    async function voicesFor(
        clip: Clip,
        rows: MidiNote[],
        route: 'synth' | 'yeast' = 'synth',
        edges: readonly number[] = HALF_BEAT_WINDOWS
    ): Promise<Voice[]> {
        vi.mocked(scheduleNote).mockClear();
        shouldPlayProbability.mockClear();
        const devices = route === 'yeast' ? [{ id: 'yeast-rack', type: 'yeast' }] : [];
        (trackStore as { value: unknown }).value = { tracks: [midiTrack({ clips: [clip], devices })] };
        (midiStore as { value: unknown }).value = {
            probabilitySeed: PROBABILITY_SEED,
            notesByClipId: { [clip.id]: rows },
            ccByClipId: {},
            pitchBendByClipId: {},
        };
        for (let index = 1; index < edges.length; index++) {
            await scheduleMidiNotes(
                edges[index - 1]!,
                edges[index]!,
                0,
                new Set<string>(),
                [],
                defaultTransportState,
                120
            );
        }
        return vi
            .mocked(scheduleNote)
            .mock.calls.map((call) => ({ pitch: call[2], beat: call[3] * 2, duration: call[4] * 2 }))
            .sort((left, right) => left.beat - right.beat || left.pitch - right.pitch);
    }

    /** The occurrence each roll of the chance note was handed, in roll order. */
    function chanceOccurrences(): number[] {
        const chanceRolls = shouldPlayProbability.mock.calls.filter(([input]) => input.eventId === 'n-chance');
        return chanceRolls.map(([input]) => input.absoluteOccurrenceIndex);
    }

    const SOURCE_VOICES: Voice[] = [
        { pitch: 64, beat: 8, duration: 0.5 },
        { pitch: 67, beat: 9, duration: 0.25 },
        { pitch: 60, beat: 9.5, duration: 1 },
        { pitch: 64, beat: 11.5, duration: 0.5 },
        { pitch: 64, beat: 12, duration: 0.5 },
        { pitch: 60, beat: 13.5, duration: 1 },
        { pitch: 64, beat: 15.5, duration: 0.5 },
    ];

    it('pins the uncut source: the seam note re-strikes on each pass head, the held note never does', async () => {
        expect(await voicesFor(uncutClip(), sourceRows())).toEqual(SOURCE_VOICES);
        expect(chanceOccurrences()).toEqual([2, 3]);
    });

    it('strikes and holds every note of the split right fragment where the uncut source does', async () => {
        // The fragment's own head-plus-loop boundaries fall at 10 and 14: the
        // held note at 9.5 must not be cut and re-struck at 10, and the seam
        // note must re-strike at the source seams 8 and 12, not sustain over them.
        expect(await voicesFor(splitFragment(), sourceRows())).toEqual(SOURCE_VOICES);
    });

    it('rolls the split fragment chance note on the occurrence the uncut source rolls it on', async () => {
        await voicesFor(splitFragment(), sourceRows());
        expect(chanceOccurrences()).toEqual([2, 3]);
    });

    it('strikes and holds every note of the start-trimmed clip where the untrimmed source does', async () => {
        expect(await voicesFor(startTrimmedClip(), startTrimmedRows())).toEqual(SOURCE_VOICES);
    });

    it('rolls the start-trimmed chance note on the occurrence the untrimmed source rolls it on', async () => {
        await voicesFor(startTrimmedClip(), startTrimmedRows());
        expect(chanceOccurrences()).toEqual([2, 3]);
    });

    // The rack's output re-enters the same pass projection, so the Yeast route
    // strikes, cuts and rolls the source exactly as the synth route does; its
    // chance roll happens earlier, once per pass, as the rack's input is prepared.
    it('pins the uncut source on the Yeast rack route', async () => {
        expect(await voicesFor(uncutClip(), sourceRows(), 'yeast')).toEqual(SOURCE_VOICES);
    });

    // Live playback cuts the timeline into look-ahead windows of whatever
    // width the clock delivers; the notes a loop sounds cannot depend on where
    // those cuts fall, on either side of the seam or the pass head.
    it.each([
        { partition: 'one-loop windows', widths: [4] },
        { partition: 'irregular windows straddling the seams', widths: [0.3, 0.7, 0.13] },
    ])('sounds the uncut source on both routes alike under $partition', async ({ widths }) => {
        const edges = windowEdges(widths);
        expect(await voicesFor(uncutClip(), sourceRows(), 'synth', edges)).toEqual(SOURCE_VOICES);
        expect(await voicesFor(uncutClip(), sourceRows(), 'yeast', edges)).toEqual(SOURCE_VOICES);
    });

    it('sounds the split fragment on the Yeast rack route exactly as the uncut source', async () => {
        expect(await voicesFor(splitFragment(), sourceRows(), 'yeast')).toEqual(SOURCE_VOICES);
    });

    it('sounds the start-trimmed clip on the Yeast rack route exactly as the untrimmed source', async () => {
        expect(await voicesFor(startTrimmedClip(), startTrimmedRows(), 'yeast')).toEqual(SOURCE_VOICES);
    });

    // A head one pass ahead of the anchor counts that pass before the anchor's
    // occurrence 0, so the pass at 8 is the head's third but the anchor's second.
    const SOURCE_FROM_BEAT_4_VOICES: Voice[] = [
        ...SOURCE_VOICES.slice(0, 5),
        { pitch: 67, beat: 13, duration: 0.25 },
        ...SOURCE_VOICES.slice(5),
    ];

    it('pins the source anchored at 4: the chance note sounds on both passes from 8', async () => {
        expect(await voicesFor(sourceFromBeat4(), sourceRows())).toEqual(SOURCE_FROM_BEAT_4_VOICES);
        expect(chanceOccurrences()).toEqual([1, 2]);
    });

    it('rolls a clip whose head lies a pass ahead of its anchor on the anchored source occurrences', async () => {
        expect(await voicesFor(headAheadOfAnchorClip(), headAheadOfAnchorRows())).toEqual(SOURCE_FROM_BEAT_4_VOICES);
        expect(chanceOccurrences()).toEqual([1, 2]);
    });

    it('sounds a clip whose head lies a pass ahead of its anchor on the Yeast rack route as the anchored source', async () => {
        expect(await voicesFor(sourceFromBeat4(), sourceRows(), 'yeast')).toEqual(SOURCE_FROM_BEAT_4_VOICES);
        expect(await voicesFor(headAheadOfAnchorClip(), headAheadOfAnchorRows(), 'yeast')).toEqual(
            SOURCE_FROM_BEAT_4_VOICES
        );
    });
});

describe('scheduleMidiNotes MIDI output routing', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        forgetStoredControllerEngagements();
        forgetHeldNoteExpression();
        (trackStore as { value: unknown }).value = { tracks: [] };
        (midiStore as { value: unknown }).value = null;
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
            input.events.map((event) => {
                let startBeat = input.iterationStartBeat + event.startBeat - input.midiOffsetBeats;
                if (input.eventsAreAbsolute) {
                    startBeat = event.startBeat;
                }
                return { ...event, startBeat };
            })
        );
        vi.mocked(projectClipControllerEvents).mockImplementation(({ controlChanges, clip, fromBeat, toBeat }) =>
            controlChanges
                .map((row) => ({
                    ...row,
                    beat: clip.startBeat + row.beat - (clip.midiOffsetBeats ?? 0),
                    closesClip: false,
                }))
                .filter((row) => row.beat >= fromBeat && row.beat < toBeat)
        );
        vi.mocked(projectClipControllerRestore).mockImplementation(() => ({ moves: [], held: new Set() }));
        vi.mocked(projectCommittedGroove).mockImplementation(({ events }) => events);
        engineStub.sampleRate = 48_000;
        engineStub.nodesFor = () => [];
        vi.mocked(ensureTrackStrip).mockImplementation(
            (trackId) =>
                ({
                    gainNode: { trackId },
                    preFaderTap: { connect: vi.fn() },
                    deviceNodes: engineStub.nodesFor(trackId),
                }) as never
        );
        shouldPlayProbability.mockImplementation(() => true);
        vi.mocked(getCurrentTime).mockReturnValue(0);
        vi.mocked(getCompensationDelay).mockReturnValue(0);
    });

    it('voices a routed MIDI track clip, stored controllers, and expression on the destination track', async () => {
        const levainNoteOn = vi.fn();
        const levainNoteOff = vi.fn();
        const levainHandleCc = vi.fn();
        engineStub.nodesFor = (trackId: string) => {
            if (trackId !== 'dest-track') {
                return [];
            }
            return [
                {
                    deviceId: 'lev-1',
                    type: 'levain',
                    levainControls: {
                        ready: true,
                        noteOn: levainNoteOn,
                        noteOff: levainNoteOff,
                        handleCc: levainHandleCc,
                    },
                },
            ];
        };
        const source = midiTrack({
            id: 'src-track',
            midiOutputTrackId: 'dest-track',
            clips: [midiClip({ id: 'c1', trackId: 'src-track', startBeat: 0, endBeat: 4 })],
        });
        const dest = midiTrack({
            id: 'dest-track',
            midiOutputTrackId: null,
            devices: [{ id: 'lev-1', type: 'levain', bypassed: false, parameterValues: {} }],
        });
        (trackStore as { value: unknown }).value = { tracks: [source, dest] };
        (midiStore as { value: unknown }).value = {
            notesByClipId: {
                c1: [{ id: 'n1', pitch: 60, startBeat: 0, duration: 2, velocity: 100, pressure: 70 }],
            },
            ccByClipId: {
                c1: [{ id: 'cc1', controller: 1, value: 64, beat: 0 }],
            },
            pitchBendByClipId: {},
        };
        vi.mocked(getCompensationDelay).mockImplementation((trackId) => (trackId === 'dest-track' ? 0.1 : 0));

        await scheduleMidiNotes(0, 4, 0, new Set(), [], defaultTransportState, 120);

        expect(ensureTrackStrip).toHaveBeenCalledWith('dest-track');
        expect(levainHandleCc).toHaveBeenCalledWith(1, 64, 4800, true);
        expect(levainNoteOn).toHaveBeenCalledWith(60, 100, 4800, 0, undefined);
        expect(vi.mocked(applyNoteExpression)).toHaveBeenCalledWith(
            expect.objectContaining({
                trackId: 'dest-track',
                note: 60,
                sampleFrame: 4800,
            })
        );
    });

    it('routes builtin synth params and followChordTrack from source to destination track', async () => {
        const destGainNode = { id: 'dest-gain' };
        vi.mocked(ensureTrackStrip).mockImplementation((trackId: string) => {
            if (trackId === 'dest-track') {
                return { gainNode: destGainNode, deviceNodes: [] } as never;
            }
            return { gainNode: { id: 'src-gain' }, deviceNodes: [] } as never;
        });
        vi.mocked(getSynthParamsForTrack).mockReturnValue({ detune: 25 } as never);
        vi.mocked(getChordAtBeat).mockImplementation((beat: number) => {
            if (beat === 0) {
                return { root: 0 } as never;
            }
            return { root: 7 } as never;
        });
        vi.mocked(transposeForChordTrack).mockImplementation((pitch: number) => pitch + 7);
        const source = midiTrack({
            id: 'src-track',
            midiOutputTrackId: 'dest-track',
            followChordTrack: true,
            clips: [midiClip({ id: 'c1', trackId: 'src-track', startBeat: 0, endBeat: 4 })],
        });
        const dest = midiTrack({
            id: 'dest-track',
            midiOutputTrackId: null,
            followChordTrack: false,
        });
        (trackStore as { value: unknown }).value = { tracks: [source, dest] };
        (midiStore as { value: unknown }).value = {
            notesByClipId: { c1: [{ id: 'n1', pitch: 60, startBeat: 1, duration: 1, velocity: 90 }] },
            ccByClipId: {},
            pitchBendByClipId: {},
        };

        await scheduleMidiNotes(0, 4, 0, new Set(), [], defaultTransportState, 120);

        expect(getSynthParamsForTrack).toHaveBeenCalledWith('dest-track');
        expect(scheduleNote).toHaveBeenCalledWith(
            expect.anything(),
            destGainNode,
            67,
            0.5,
            0.5,
            90,
            { detune: 25 },
            undefined,
            1
        );
    });

    it('plays nothing when midiOutputTrackId points to a missing, disabled, frozen, or cyclic destination', async () => {
        const brokenSource = midiTrack({
            id: 'src-broken',
            midiOutputTrackId: 'missing',
            clips: [midiClip({ id: 'c1', trackId: 'src-broken', startBeat: 0, endBeat: 4 })],
        });
        const disabledSource = midiTrack({
            id: 'src-disabled',
            midiOutputTrackId: 'dest-disabled',
            clips: [midiClip({ id: 'c2', trackId: 'src-disabled', startBeat: 0, endBeat: 4 })],
        });
        const destDisabled = midiTrack({ id: 'dest-disabled', disabled: true });
        const frozenSource = midiTrack({
            id: 'src-frozen',
            midiOutputTrackId: 'dest-frozen',
            clips: [midiClip({ id: 'c3', trackId: 'src-frozen', startBeat: 0, endBeat: 4 })],
        });
        const destFrozen = midiTrack({
            id: 'dest-frozen',
            freezeState: { status: 'frozen', frozenBufferId: 'buf-dest' },
        });
        const cycleA = midiTrack({
            id: 'cycle-a',
            midiOutputTrackId: 'cycle-b',
            clips: [midiClip({ id: 'c4', trackId: 'cycle-a', startBeat: 0, endBeat: 4 })],
        });
        const cycleB = midiTrack({
            id: 'cycle-b',
            midiOutputTrackId: 'cycle-a',
        });
        (trackStore as { value: unknown }).value = {
            tracks: [brokenSource, disabledSource, destDisabled, frozenSource, destFrozen, cycleA, cycleB],
        };
        (midiStore as { value: unknown }).value = {
            notesByClipId: {
                c1: [{ id: 'n1', pitch: 60, startBeat: 0, duration: 1, velocity: 100 }],
                c2: [{ id: 'n2', pitch: 62, startBeat: 0, duration: 1, velocity: 100 }],
                c3: [{ id: 'n3', pitch: 64, startBeat: 0, duration: 1, velocity: 100 }],
                c4: [{ id: 'n4', pitch: 65, startBeat: 0, duration: 1, velocity: 100 }],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        };

        await scheduleMidiNotes(0, 4, 0, new Set(), [], defaultTransportState, 120);

        expect(scheduleNote).not.toHaveBeenCalled();
        expect(scheduleFrozenTrack).toHaveBeenCalledTimes(1);
        expect(vi.mocked(scheduleFrozenTrack).mock.calls[0]?.[0]?.id).toBe('dest-frozen');
    });

    it('withholds routed MIDI into a muted destination and chases stored CCs when unmuted', async () => {
        vi.mocked(projectClipControllerRestore).mockImplementation(realMidiUseCases.projectClipControllerRestore);
        const levainNoteOn = vi.fn();
        const levainNoteOff = vi.fn();
        const levainHandleCc = vi.fn();
        engineStub.nodesFor = (trackId: string) => {
            if (trackId !== 'dest-track') {
                return [];
            }
            return [
                {
                    deviceId: 'lev-1',
                    type: 'levain',
                    levainControls: {
                        ready: true,
                        noteOn: levainNoteOn,
                        noteOff: levainNoteOff,
                        handleCc: levainHandleCc,
                    },
                },
            ];
        };
        const source = midiTrack({
            id: 'src-track',
            midiOutputTrackId: 'dest-track',
            clips: [midiClip({ id: 'c1', trackId: 'src-track', startBeat: 0, endBeat: 4 })],
        });
        let destMuted = true;
        const setTracks = () => {
            (trackStore as { value: unknown }).value = {
                tracks: [
                    source,
                    midiTrack({
                        id: 'dest-track',
                        muted: destMuted,
                        devices: [{ id: 'lev-1', type: 'levain', bypassed: false, parameterValues: {} }],
                    }),
                ],
            };
        };
        setTracks();
        (midiStore as { value: unknown }).value = {
            notesByClipId: { c1: [{ id: 'n1', pitch: 60, startBeat: 0.5, duration: 0.5, velocity: 100 }] },
            ccByClipId: { c1: [{ id: 'cc1', controller: 64, value: 127, beat: 0.5, channel: 0 }] },
            pitchBendByClipId: {},
        };

        await scheduleMidiNotes(0, 1, 0, new Set(), [], defaultTransportState, 120);
        expect(levainNoteOn).not.toHaveBeenCalled();
        expect(levainHandleCc).not.toHaveBeenCalled();

        destMuted = false;
        setTracks();
        await scheduleMidiNotes(1, 2, 0, new Set(), [], defaultTransportState, 120);
        expect(levainHandleCc).toHaveBeenCalledWith(64, 127, 24_000, true);
        expect(levainNoteOn).not.toHaveBeenCalled();
    });

    it('withholds routed MIDI into a disabled destination and chases stored CCs when enabled', async () => {
        vi.mocked(projectClipControllerRestore).mockImplementation(realMidiUseCases.projectClipControllerRestore);
        const levainNoteOn = vi.fn();
        const levainNoteOff = vi.fn();
        const levainHandleCc = vi.fn();
        engineStub.nodesFor = (trackId: string) => {
            if (trackId !== 'dest-track') {
                return [];
            }
            return [
                {
                    deviceId: 'lev-1',
                    type: 'levain',
                    levainControls: {
                        ready: true,
                        noteOn: levainNoteOn,
                        noteOff: levainNoteOff,
                        handleCc: levainHandleCc,
                    },
                },
            ];
        };
        const source = midiTrack({
            id: 'src-track',
            midiOutputTrackId: 'dest-track',
            clips: [midiClip({ id: 'c1', trackId: 'src-track', startBeat: 0, endBeat: 4 })],
        });
        let destDisabled = true;
        const setTracks = () => {
            (trackStore as { value: unknown }).value = {
                tracks: [
                    source,
                    midiTrack({
                        id: 'dest-track',
                        disabled: destDisabled,
                        devices: [{ id: 'lev-1', type: 'levain', bypassed: false, parameterValues: {} }],
                    }),
                ],
            };
        };
        setTracks();
        (midiStore as { value: unknown }).value = {
            notesByClipId: { c1: [{ id: 'n1', pitch: 60, startBeat: 0.5, duration: 0.5, velocity: 100 }] },
            ccByClipId: { c1: [{ id: 'cc1', controller: 64, value: 127, beat: 0.5, channel: 0 }] },
            pitchBendByClipId: {},
        };

        await scheduleMidiNotes(0, 1, 0, new Set(), [], defaultTransportState, 120);
        expect(levainNoteOn).not.toHaveBeenCalled();
        expect(levainHandleCc).not.toHaveBeenCalled();
        expect(hasStoredControllersTrackMuteWithheld('src-track')).toBe(true);
        expect(hasStoredControllersTrackMuteWithheld('dest-track')).toBe(true);

        destDisabled = false;
        setTracks();
        await scheduleMidiNotes(1, 2, 0, new Set(), [], defaultTransportState, 120);
        expect(levainHandleCc).toHaveBeenCalledWith(64, 127, 24_000, true);
        expect(levainNoteOn).not.toHaveBeenCalled();
    });

    it('withholds routed MIDI into a muted Toaster child pad and ignores pre-fader cue sends on a muted routed source', async () => {
        const toasterNoteOn = vi.fn();
        engineStub.nodesFor = (trackId: string) => {
            if (trackId !== 'toaster-parent') {
                return [];
            }
            return [{ deviceId: 'toaster', type: 'toaster', toasterControls: { noteOn: toasterNoteOn } }];
        };
        const parent = midiTrack({
            id: 'toaster-parent',
            kind: 'folder',
            devices: [{ id: 'toaster', type: 'toaster', bypassed: false, parameterValues: {} }],
        });
        let childMuted = true;
        const srcToToaster = midiTrack({
            id: 'src-toaster',
            midiOutputTrackId: 'toaster-child',
            clips: [midiClip({ id: 'c-toast', trackId: 'src-toaster', startBeat: 0, endBeat: 4 })],
        });
        const enabledBus = midiTrack({ id: 'bus-1', kind: 'bus', disabled: false });
        const mutedCueSource = midiTrack({
            id: 'src-muted-cue',
            muted: true,
            sends: [{ busId: 'bus-1', level: 1, preFader: true }],
            midiOutputTrackId: 'dest-unmuted',
            clips: [midiClip({ id: 'c-cue', trackId: 'src-muted-cue', startBeat: 0, endBeat: 4 })],
        });
        const unmutedDest = midiTrack({ id: 'dest-unmuted', muted: false });

        const syncTracks = () => {
            (trackStore as { value: unknown }).value = {
                tracks: [
                    parent,
                    midiTrack({ id: 'toaster-child', parentId: 'toaster-parent', muted: childMuted }),
                    srcToToaster,
                    enabledBus,
                    mutedCueSource,
                    unmutedDest,
                ],
            };
        };
        syncTracks();
        (midiStore as { value: unknown }).value = {
            notesByClipId: {
                'c-toast': [{ id: 'n-toast', pitch: 36, startBeat: 0.5, duration: 0.5, velocity: 100 }],
                'c-cue': [{ id: 'n-cue', pitch: 60, startBeat: 0.5, duration: 0.5, velocity: 100 }],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        };

        await scheduleMidiNotes(0, 4, 0, new Set(), [], defaultTransportState, 120);

        expect(toasterNoteOn).not.toHaveBeenCalled();
        expect(scheduleNote).not.toHaveBeenCalled();

        childMuted = false;
        syncTracks();
        await scheduleMidiNotes(0, 4, 0, new Set(), [], defaultTransportState, 120);

        expect(toasterNoteOn).toHaveBeenCalledTimes(1);
        expect(toasterNoteOn).toHaveBeenCalledWith(0, 100, 60, 12_000);
        expect(scheduleNote).not.toHaveBeenCalled();
    });

    it('keeps a frozen routed track playing across broken or withheld destinations and pre-fader cue sends', async () => {
        const frozenBroken = midiTrack({
            id: 'frozen-broken',
            midiOutputTrackId: 'missing',
            freezeState: { status: 'frozen', frozenBufferId: 'buf-broken' },
        });
        const enabledBus = midiTrack({ id: 'bus-1', kind: 'bus', disabled: false });
        const frozenCueMuted = midiTrack({
            id: 'frozen-cue-muted',
            muted: true,
            sends: [{ busId: 'bus-1', level: 1, preFader: true }],
            midiOutputTrackId: 'dest-muted',
            freezeState: { status: 'frozen', frozenBufferId: 'buf-cue' },
        });
        const mutedDest = midiTrack({ id: 'dest-muted', muted: true });
        (trackStore as { value: unknown }).value = {
            tracks: [frozenBroken, enabledBus, frozenCueMuted, mutedDest],
        };
        (midiStore as { value: unknown }).value = {
            notesByClipId: {},
            ccByClipId: {},
            pitchBendByClipId: {},
        };

        await scheduleMidiNotes(0, 4, 0, new Set(), [], defaultTransportState, 120);

        const scheduledIds = vi.mocked(scheduleFrozenTrack).mock.calls.map((call) => call[0].id);
        expect(scheduledIds).toEqual(['frozen-broken', 'frozen-cue-muted']);
    });

    it('processes a routed source without Yeast through destination Yeast and suppresses raw direct CCs', async () => {
        const levainNoteOn = vi.fn();
        const levainNoteOff = vi.fn();
        const levainHandleCc = vi.fn();
        engineStub.nodesFor = (trackId: string) => {
            if (trackId !== 'dest-track') {
                return [];
            }
            return [
                {
                    deviceId: 'lev-1',
                    type: 'levain',
                    levainControls: {
                        ready: true,
                        noteOn: levainNoteOn,
                        noteOff: levainNoteOff,
                        handleCc: levainHandleCc,
                    },
                },
            ];
        };
        const processBlock = vi.fn(async (_block: { rackId: string }) => [
            { timeSamples: 0, kind: { type: 'noteOn' as const, channel: 0, note: 67, velocity: 110 } },
            { timeSamples: 24_000, kind: { type: 'noteOff' as const, channel: 0, note: 67 } },
        ]);
        const readSpy = vi.spyOn(liveMidiProcessor, 'read').mockReturnValue({
            processBlock,
            readRackProcessors: () => [],
        });

        try {
            const source = midiTrack({
                id: 'src-track',
                midiOutputTrackId: 'dest-track',
                clips: [midiClip({ id: 'c1', trackId: 'src-track', startBeat: 0, endBeat: 4 })],
            });
            const dest = midiTrack({
                id: 'dest-track',
                devices: [
                    { id: 'yeast-dest', type: 'yeast', bypassed: false, parameterValues: {} },
                    { id: 'lev-1', type: 'levain', bypassed: false, parameterValues: {} },
                ],
            });
            (trackStore as { value: unknown }).value = { tracks: [source, dest] };
            (midiStore as { value: unknown }).value = {
                notesByClipId: { c1: [{ id: 'n1', pitch: 60, startBeat: 0, duration: 1, velocity: 100 }] },
                ccByClipId: { c1: [{ id: 'cc1', controller: 1, value: 64, beat: 0, channel: 0 }] },
                pitchBendByClipId: {},
            };

            await scheduleMidiNotes(0, 4, 0, new Set(), [], defaultTransportState, 120);

            expect(processBlock).toHaveBeenCalledWith(expect.objectContaining({ rackId: 'yeast-dest' }));
            expect(levainNoteOn).toHaveBeenCalledWith(67, 110, 0, 0, undefined);
            expect(levainHandleCc).not.toHaveBeenCalled();
        } finally {
            readSpy.mockRestore();
        }
    });
});
