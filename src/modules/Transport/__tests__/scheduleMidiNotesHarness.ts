import { vi } from 'vitest';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { type Clip, trackStore } from '#/modules/Arrangement/stores';
import { resolveClipsWithComping } from '#/modules/Arrangement/useCases';
import { ensureTrackStrip, getCompensationDelay, getCurrentTime } from '#/modules/AudioEngine/useCases';
import { automationStore } from '#/modules/Automation/stores';
import { midiStore, type MidiStoreState } from '#/modules/MIDI/stores';
import { projectClipControllerEvents, projectClipMidiEvents, projectCommittedGroove } from '#/modules/MIDI/useCases';
import { registerFaustDSP } from '#/modules/PluginHost/useCases';
import { processYeastMidi } from '#/modules/Yeast/useCases';
import { forgetStoredControllerEngagements } from '../services/storedControllerEngagement';
import { tempoMapStore } from '../stores/tempoMapStore';
import { timeSignatureMapStore } from '../stores/timeSignatureMapStore';
import { forgetHeldNoteExpression } from '../useCases/scheduling/forgetHeldNoteExpression';

export type MidiNote = MidiStoreState['notesByClipId'][string][number];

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
vi.mock('../stores/tempoMapStore', () => ({
    tempoMapStore: { value: { changes: [] } },
}));
vi.mock('../stores/timeSignatureMapStore', () => ({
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
    scheduleDrumKitNote: vi.fn(() => true),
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
vi.mock('../useCases/scheduling/scheduleFrozenTrack', () => ({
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

export function resetScheduleMidiNotesMocks(): void {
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
            if (input.eventsAreAbsolute) {
                return { ...event, startBeat: event.startBeat };
            }
            return { ...event, startBeat: input.iterationStartBeat + event.startBeat - input.midiOffsetBeats };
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
}

export {
    engineStub,
    FAUST_EFFECT_TYPE,
    FAUST_INSTRUMENT_TYPE,
    injectedWithheldDeviceTypes,
    KIT_808_DEF,
    midiClip,
    midiTrack,
    realMidiUseCases,
    registerScheduledSourceMock,
    shouldPlayProbability,
};
