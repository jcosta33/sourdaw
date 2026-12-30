import { vi } from 'vitest';

import { type Clip } from '#/modules/Arrangement/stores';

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

export {
    engineStub,
    injectedWithheldDeviceTypes,
    realMidiUseCases,
    registerScheduledSourceMock,
    shouldPlayProbability,
};
