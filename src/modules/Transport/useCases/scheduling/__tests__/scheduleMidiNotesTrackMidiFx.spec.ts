import { describe, it, expect, vi, beforeEach } from 'vitest';

import { type Clip, trackStore } from '#/modules/Arrangement/stores';
import { resolveClipsWithComping } from '#/modules/Arrangement/useCases';
import { ensureTrackStrip } from '#/modules/AudioEngine/useCases';
import { automationStore } from '#/modules/Automation/stores';
import { midiStore } from '#/modules/MIDI/stores';
import { projectClipMidiEvents, projectCommittedGroove } from '#/modules/MIDI/useCases';

import { defaultTransportState } from '../../../models/TransportState';
import { tempoMapStore } from '../../../stores/tempoMapStore';
import { timeSignatureMapStore } from '../../../stores/timeSignatureMapStore';
import { scheduleMidiNotes } from '../scheduleMidiNotes';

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

const shouldPlayProbability = vi.hoisted(() => vi.fn((_input: { probabilityPercent: number }) => true));
const registerScheduledSourceMock = vi.hoisted(() => vi.fn<(node: AudioScheduledSourceNode) => void>());

vi.mock('#/modules/Arrangement/stores', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Arrangement/stores')>();
    return {
        sanitizeTrackSnapshot: actual.sanitizeTrackSnapshot,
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
        getVcaGroupsState: actual.getVcaGroupsState,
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
        findPadOutputHost: actual.findPadOutputHost,
        hostsStoredControllers: actual.hostsStoredControllers,
        readStoredControllerDefault: actual.readStoredControllerDefault,
        resolveStoredControllerHosting: actual.resolveStoredControllerHosting,
        hostsPadOutputs: actual.hostsPadOutputs,
        findMidiTransformDevice: actual.findMidiTransformDevice,
        isMidiTransformDevice: actual.isMidiTransformDevice,
        isBypassedNoteReceiver: actual.isBypassedNoteReceiver,
        resolveDrumKitBy: actual.resolveDrumKitBy,
        resolveDrumKitOutputGain: actual.resolveDrumKitOutputGain,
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
        getCompensationDelay: vi.fn(() => 0),
        ensureTrackStrip: vi.fn(() => ({ gainNode: {}, preFaderTap: { connect: vi.fn() } })),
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

type FxCase = { name: string; midiFx: Record<string, unknown>[]; expected: number[][] };

const CHORD = [
    { id: 'c4', pitch: 60, startBeat: 1, duration: 1, velocity: 100 },
    { id: 'e4', pitch: 64, startBeat: 1, duration: 1, velocity: 100 },
];

function fx(type: string, parameterValues: Record<string, number>, overrides: Record<string, unknown> = {}) {
    return { id: `fx-${type}`, name: type, type, bypassed: false, parameterValues, ...overrides };
}

/**
 * The notes each device must produce from CHORD, as [pitch, startBeat, durationBeats, velocity]. The offline route
 * spec (`scheduleTrackClipsTrackMidiFx.spec.ts`) pins the same table, so equal tables are live/offline parity.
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
        vi.mocked(ensureTrackStrip).mockImplementation(
            () => ({ gainNode: {}, preFaderTap: { connect: vi.fn() }, deviceNodes: [] }) as never
        );
        shouldPlayProbability.mockImplementation(({ probabilityPercent }) => probabilityPercent > 0);
    });

    async function scheduledNotes(midiFx: Record<string, unknown>[]): Promise<number[][]> {
        (trackStore as { value: unknown }).value = { tracks: [midiTrack({ clips: [midiClip()], midiFx })] };
        (midiStore as { value: unknown }).value = { probabilitySeed: 7, notesByClipId: { 'clip-1': CHORD } };

        await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

        // 120 bpm: one beat is half a second.
        return vi
            .mocked(scheduleNote)
            .mock.calls.map((call) => [call[2], call[3] * 2, call[4] * 2, call[5]])
            .sort((left, right) => left[1]! - right[1]! || left[0]! - right[0]!);
    }

    it.each(FX_CASES)('plays $name as the law says', async ({ midiFx, expected }) => {
        expect(await scheduledNotes(midiFx)).toEqual(expected);
    });
});
