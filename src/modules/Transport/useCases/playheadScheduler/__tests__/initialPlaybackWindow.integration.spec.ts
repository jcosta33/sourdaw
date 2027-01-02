import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { startRecording } from '#/modules/Arrangement/useCases';
import { startAudioRecording } from '#/modules/AudioEngine/useCases';
import { panicCrumbs } from '#/modules/Crumbs/useCases';
import { toasterStore } from '#/modules/Toaster/stores';
import { readYeastRack } from '#/modules/Yeast/stores';
import { processYeastMidi, yeastPanic } from '#/modules/Yeast/useCases';

import { defaultTransportState } from '../../../models/TransportState';
import { captureGestureBeat } from '../../../stores/captureGestureBeat';
import { setGestureClockSource } from '../../../stores/gestureClockSource';
import { playheadClockRef } from '../../../stores/playheadClockRef';
import { kitSwing } from '../../scheduling/kitSwing';
import { liveMidiProcessor } from '../../scheduling/liveMidiProcessor';
import { metronomeSchedulingState } from '../../scheduling/metronomeSchedulingState';
import { prepareInitialMidiWindow } from '../../scheduling/prepareInitialMidiWindow';
import { notePanicParticipants } from '../../transportControls/notePanicParticipants';
import { startPlayback } from '../../transportControls/startPlayback';
import { stopPlayback } from '../../transportControls/stopPlayback';
import { toggleRecording } from '../../transportControls/toggleRecording';
import { disposePlayheadScheduler } from '../disposePlayheadScheduler';
import { schedulerSession } from '../schedulerSession';

// The engine and Arrangement barrels are mocked whole here, so the composition
// root's registrar cannot load; the device ports it registers are filled
// directly, from the Yeast and Toaster barrels this spec doubles.
liveMidiProcessor.configure({
    processBlock: processYeastMidi,
    readRackProcessors: (rackId) => readYeastRack(rackId).processors,
    acceptPreparedOutputNotes: () => {},
});
notePanicParticipants.configure({ settleGeneratedNotes: yeastPanic, voiceReleases: [panicCrumbs] });
kitSwing.configure({ currentSwing: (deviceId) => toasterStore.value?.[deviceId]?.kit.swing });

/** The actual browser start, MIDI/audio producers and tempo law run together.
 * Only engine calls, external Yeast work and foreign stores are controlled. */

const transportStoreState: { value: typeof defaultTransportState | null } = { value: null };
const tempoMapStoreState: { value: { changes: unknown[] } | null } = { value: { changes: [] } };
const trackStoreState: { value: { tracks: unknown[] } | null } = { value: { tracks: [] } };
const takeStoreState: { value: { lanes: unknown[] } } = { value: { lanes: [] } };
const midiStoreState: {
    value: { notesByClipId: Record<string, unknown[]>; probabilitySeed: number } | null;
} = { value: null };
const ctxTime = { now: 0 };
const initialBuffer = vi.hoisted(() => ({ sampleRate: 48_000, length: 48_000, duration: 1 }));

const audioContextStub = {
    sampleRate: 48000,
    get currentTime() {
        return ctxTime.now;
    },
    createGain: () => ({
        gain: {
            value: 1,
            cancelScheduledValues: vi.fn(),
            cancelAndHoldAtTime: vi.fn(),
            setValueAtTime: vi.fn(),
            linearRampToValueAtTime: vi.fn(),
        },
        connect: vi.fn(),
        disconnect: vi.fn(),
    }),
};

const trackStripStub = {
    gainNode: {},
    deviceNodes: [] as unknown[],
    preFaderTap: { connect: () => {} },
};

const projectRoot = { current: 'startup-root' };
vi.mock('#/modules/CrdtDocument/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/CrdtDocument/useCases')>();
    return {
        ...actual,
        subscribeToProjectStoreProjections: vi.fn(() => () => undefined),
        getCrdtDoc: actual.getCrdtDoc,
        captureProjectRootIdentity: () => projectRoot.current,
        whenProjectLoadsSettled: actual.whenProjectLoadsSettled,
    };
});

vi.mock('#/infra/logger/appLogger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));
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
        getStoredWarpState: actual.getStoredWarpState,
        getWarpState: actual.getWarpState,
        setWarpState: actual.setWarpState,
        shouldCreateLiveTrackStrip: actual.shouldCreateLiveTrackStrip,
        soloModeStore: actual.soloModeStore,
        vcaGroupStore: actual.vcaGroupStore,
        gainEnvelopeStore: { value: null },
        appendClipToTrack: vi.fn(),
        clipSelectionStore: { value: null },
        resolveEligibleClipWriteTarget: vi.fn(),
        updateClipInStore: vi.fn(() => false),

        trackStore: {
            get value() {
                return trackStoreState.value;
            },
        },
        takeLaneStore: {
            get value() {
                return takeStoreState.value;
            },
        },
        // The Record case opens a mocked take but does not stop or wrap it, so this
        // renderer/scheduler ref stays empty in this fixture.
        activeRecordingRef: { current: [] },
        getGainEnvelopeSeries: () => undefined,
        getTrackEligibility: () => ({ acceptsRecording: true }),
        // Pulled in transitively: the scheduler reaches Levain's param bridge, whose
        // dependency bundle destructures these off this barrel at module scope. A
        // factory that omits them fails the whole file at import, not at a test.
        persistDeviceParam: vi.fn(),
        resolveEligibleDeviceWriteTarget: vi.fn(),
    };
});
vi.mock('#/modules/MIDI/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/MIDI/stores')>()),
    midiStore: {
        get value() {
            return midiStoreState.value;
        },
    },
}));
vi.mock('#/modules/MIDI/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/MIDI/useCases')>()),
    resetMidiState: vi.fn(),
}));
vi.mock('../../../stores/transportStore', () => ({
    transportStore: {
        get value() {
            return transportStoreState.value;
        },
        set(next: typeof defaultTransportState | null) {
            transportStoreState.value = next;
        },
    },
}));
vi.mock('../../../stores/tempoMapStore', () => ({
    tempoMapStore: {
        get value() {
            return tempoMapStoreState.value;
        },
    },
}));
vi.mock('../../../stores/timeSignatureMapStore', () => ({
    timeSignatureMapStore: { value: { changes: [] } },
}));
vi.mock('#/modules/Toaster/stores', () => ({ toasterStore: { value: null } }));
vi.mock('#/modules/Automation/stores', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Automation/stores')>();
    return { modulationStore: actual.modulationStore, automationStore: { value: null } };
});
vi.mock('#/modules/Automation/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Automation/useCases')>();
    return {
        buildOfflineModulatorPlans: actual.buildOfflineModulatorPlans,
        clearAppliedModulationValues: actual.clearAppliedModulationValues,
        getAutomationLaneCeiling: actual.getAutomationLaneCeiling,
        startAutomationRecording: vi.fn(),
        stopAutomationRecording: vi.fn(),
        applyModulation: vi.fn(),
        applyModulationToEngine: vi.fn(),
        getAutomationValueAtBeat: vi.fn(() => null),
        isRecordingAutomation: vi.fn(() => false),
    };
});
vi.mock('#/modules/Arrangement/useCases', () => ({
    acceptsExternalPluginAutomationParameter: vi.fn(),
    clampDeviceParameterValue: vi.fn(),
    clampExternalPluginAutomationValue: vi.fn(),
    getAutomationDeviceDescriptor: vi.fn(),
    isDeviceParameterAutomatable: vi.fn(),
    collaborationAssetTransfer: {
        read: () => ({ isSessionActive: () => false, current: () => null }),
    },
    getTrackStoreState: () => trackStoreState.value,
    takeOwnsRecordingRoot: vi.fn(() => true),
    admitRecordingCaptureClock: vi.fn(),
    observeRecordingPassEntry: vi.fn(),
    prepareRecoveredRecording: vi.fn(),
    discardRecording: vi.fn(),
    placeRecordingClipStart: vi.fn((_clipId: string, openingBeat: number) => openingBeat),
    startRecording: vi.fn(() => []),
    // Provisional rows are modeled without an Arrangement commit group or MIDI admission owner.
    captureRecordingCommitRetirement: () => () => undefined,
    hasAutomaticRecordingMidiCapture: () => false,
    stopRecording: vi.fn(),
    addTakeLane: vi.fn(),
    addTake: vi.fn(),
    stageRecordingTake: vi.fn(),
    commitRecording: vi.fn(),
    updateClip: vi.fn(),
    resolveClipsWithComping: (_trackId: string, clips: { startBeat: number; endBeat: number }[]) =>
        clips.map((clip) => ({
            ...clip,
            regionStartBeat: clip.startBeat,
            regionEndBeat: clip.endBeat,
            sourceStartBeat: clip.startBeat,
        })),
    getSynthParamsForTrack: () => ({}),
}));
/**
 * Second observation point: the metronome shares `lastScheduledBeat` as its
 * `fromBeat`, so moving the loop-wrap anchor moves the click window too.
 */
const scheduleClickSpy = vi.hoisted(() => vi.fn<(time: number, isAccent: boolean, volume: number) => void>());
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
        ensureCachedAudioBuffersDurable: vi.fn(),
        startFaustNote: vi.fn(),
        takesCarriedNativeNotes: vi.fn(() => false),
        writeNativeBuiltinParameters: vi.fn(),
        getAudioContext: () => audioContextStub,
        createNativeRecordingCaptureClock: () => ({
            admission: null,
            last: null,
            read: () => ({ carrier: 'browser' as const }),
        }),
        getCurrentTime: () => ctxTime.now,
        scheduleClick: scheduleClickSpy,
        getCompensationDelay: () => 0,
        getMixLatencySeconds: () => 0,
        prepareAudioRecording: vi.fn(() => Promise.resolve(true)),
        armPreparedAudioRecordingStart: vi.fn(() => true),
        releasePreparedAudioRecording: vi.fn(),
        getDefaultBendRangeSemitones: () => 48,
        getNoteExpressionDimensions: () => [],
        getDrumKitByIndex: () => null,
        ensureTrackStrip: () => trackStripStub,
        getTrackStrip: () => trackStripStub,
        applyNoteExpression: vi.fn(),
        startNoteExpression: vi.fn(),
        advanceNoteExpression: vi.fn(),
        relocateNoteExpression: vi.fn(),
        registerScheduledSource: vi.fn(),
        scheduleFaustNote: vi.fn(),
        AudioEngineToken: {
            beginAudioPreviewIntent: () => ({
                signal: new AbortController().signal,
                isCurrent: () => true,
                release: vi.fn(),
            }),
            setTransportInfo: (...args: unknown[]) => transportPublications.push(args),
        },
        readAudioEngine: () => ({
            beginAudioPreviewIntent: () => ({
                signal: new AbortController().signal,
                isCurrent: () => true,
                release: vi.fn(),
            }),
            setTransportInfo: (...args: unknown[]) => transportPublications.push(args),
        }),
        stopAllScheduled: vi.fn(),
        cancelTrackAutomationRamps: vi.fn(),
        startAudioRecording: vi.fn(),
        stopAudioRecording: vi.fn(),
        cacheAudioBuffer: vi.fn(),
        openCachedAudioBufferHold: () => ({ retain: vi.fn(), release: vi.fn() }),
        refreshSidechainAlignment: vi.fn(),
        scheduleAdjustmentLayers: vi.fn(),
        createBufferSource: () => {
            const source = {
                buffer: null,
                playbackRate: { value: 1 },
                connect: vi.fn(),
                disconnect: vi.fn(),
                stop: vi.fn(),
                start: vi.fn<(when: number, offset: number, duration: number) => void>(),
            };
            sources.push(source);
            return source;
        },
        getCachedAudioBuffer: () => initialBuffer,
        resumeEngine: () => Promise.resolve(),
        nativeLiveGraphSessionOffered: () => false,
        startNativeLiveGraphSession: vi.fn(),
        stopNativeLiveGraphSession: () => Promise.resolve(),
        getFactoryDrumKitByIndex: vi.fn(),
        // No native engine here: the cursor these seams are about follows the
        // scheduler's own integration.
        readNativeEnginePlayheadSeconds: (): number | null => null,
        isDeviceCarriedByNativeSession: () => false,
        sendNativeLiveMidiChannel: () => Promise.resolve(true),
        releaseNativeLiveHolds: () => Promise.resolve(),
        discardNativeLiveHoldReleases: () => Promise.resolve(),
        sendNativeLiveMidiControl: () => Promise.resolve(true),
        sendNativeLiveMidiNote: () => Promise.resolve(true),
    };
});
/**
 * The observation point. Typed to the four arguments the assertions read, so
 * the recorded pitch/time come from the production call rather than a cast.
 */
const scheduleNoteSpy = vi.hoisted(() =>
    vi.fn<(ctx: unknown, destination: unknown, pitch: number, startTime: number, ...rest: unknown[]) => unknown>()
);
// The built-in synth voice this spec's notes sound through, read through the AudioEngine port.
const synthVoices = vi.hoisted(() => ({
    getDrumKitDefByIndex: () => null,
    scheduleDrumKitNote: vi.fn(),
    scheduleKitNote: vi.fn(),
    scheduleNote: scheduleNoteSpy,
    getSynthParamsFromDevices: vi.fn(),
}));
vi.mock('#/modules/PluginHost/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/PluginHost/useCases')>();
    return {
        captureExternalPluginAttachment: () => null,
        compileFaustDSP: actual.compileFaustDSP,
        createFaustNode: actual.createFaustNode,
        forgetRetiredPluginInstances: actual.forgetRetiredPluginInstances,
        getFaustModuleLatencyMs: actual.getFaustModuleLatencyMs,
        isFaustModule: actual.isFaustModule,
        findScannedPluginForDevice: actual.findScannedPluginForDevice,
        markExternalPluginEngineAttached: actual.markExternalPluginEngineAttached,
        readExternalPluginStatesBeforeEngineRetire: actual.readExternalPluginStatesBeforeEngineRetire,
        registerBuiltinFaustDSP: actual.registerBuiltinFaustDSP,
        setPluginBypass: actual.setPluginBypass,
        setPluginParameter: actual.setPluginParameter,
        isFaustInstrumentModule: () => false,
    };
});
vi.mock('../../scheduling/prepareInitialMidiWindow', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../scheduling/prepareInitialMidiWindow')>();
    return { prepareInitialMidiWindow: vi.fn(actual.prepareInitialMidiWindow) };
});
vi.mock('#/modules/Yeast/useCases', () => ({
    processYeastMidi: vi.fn(),
    yeastPanic: vi.fn(() => Promise.resolve()),
    getYeastSchedulingLookahead: () => ({ earlyBeats: 0, lateBeats: 0 }),
}));
vi.mock('#/modules/Yeast/stores', () => ({ readYeastRack: () => ({ processors: [] }) }));
vi.mock('../../ensureTrackStrips', () => ({
    ensureTrackStrips: vi.fn(() => ({ status: 'ready', externalPluginActivations: [], hostedEffectActivations: [] })),
}));
vi.mock('../../transportControls/stopActiveRecording', () => ({ stopActiveRecording: () => Promise.resolve() }));
// scheduleMetronome and resetMetronomeBeat run for real: the seam anchor is
// their window boundary too, and the click dedup they rely on is exactly the
// thing a wider window can defeat.
vi.mock('../../scheduling/applyAutomation/applyAutomation', () => ({
    applyAutomation: vi.fn(() => new Set<string>()),
}));
vi.mock('../../scheduling/applyAutomation/applyVcaGains', () => ({ applyVcaGains: vi.fn() }));

const evaluateFollowActionsMock = vi.fn<
    (tracks: unknown[], from: number, to: number) => { jumpToPosition: number | null; shouldStop: boolean }
>(() => ({ jumpToPosition: null, shouldStop: false }));
vi.mock('../../evaluateFollowActions', () => ({
    evaluateFollowActions: (...args: unknown[]) => (evaluateFollowActionsMock as (...a: unknown[]) => unknown)(...args),
}));

type SourceStart = {
    buffer: AudioBuffer | null;
    playbackRate: { value: number };
    connect: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
    stop: ReturnType<typeof vi.fn>;
    start: ReturnType<typeof vi.fn<(when: number, offset: number, duration: number) => void>>;
};
const sources: SourceStart[] = [];
const transportPublications: unknown[][] = [];
const notes: { pitch: number; time: number }[] = [];
type FixtureWorker = { onmessage: ((event: { data: unknown }) => void) | null; generation: number };
const workers: FixtureWorker[] = [];
let sequence = 0;

function deliverWorkerTick(): void {
    const received = performance.timeOrigin + performance.now();
    for (const worker of workers) {
        worker.onmessage?.({
            data: {
                type: 'tick',
                generation: worker.generation,
                sequence: ++sequence,
                scheduledAtMs: received - 2,
                sentAtMs: received,
            },
        });
    }
}

function midiClip(id: string, startBeat = 1.5) {
    return {
        id,
        type: 'midi',
        muted: false,
        startBeat,
        endBeat: startBeat + 0.5,
        loopEnabled: false,
        midiOffsetBeats: 0,
    };
}

function midiTrack(id: string, clipId: string, yeast: boolean, startBeat = 1.5) {
    return {
        id,
        kind: 'midi',
        muted: false,
        sends: [],
        parentId: null,
        followChordTrack: false,
        automationMode: 'read',
        devices: yeast ? [{ id: 'yeast-rack', type: 'yeast' }] : [],
        clips: [midiClip(clipId, startBeat)],
        freezeState: { status: 'unfrozen' },
    };
}

function programmeTracks(
    recordingClip?: ReturnType<typeof startRecording>[number],
    audioStartBeat = 1.5,
    midiStartBeat = 1.5
) {
    const audio = {
        id: 'audio',
        type: 'audio',
        muted: false,
        audioBufferId: 'pcm',
        startBeat: audioStartBeat,
        endBeat: 2,
        audioOffsetBeats: 0.2,
        stretchMode: 'off',
        stretchRatio: 1,
        loopEnabled: false,
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
    };
    const plainClips: Array<ReturnType<typeof midiClip> | NonNullable<typeof recordingClip>> = [
        midiClip('plain-midi', midiStartBeat),
    ];
    const audioClips: Array<typeof audio | NonNullable<typeof recordingClip>> = [audio];
    if (recordingClip?.trackId === 'plain-track') {
        plainClips.push(recordingClip);
    }
    if (recordingClip?.trackId === 'audio-track') {
        audioClips.push(recordingClip);
    }
    return [
        {
            ...midiTrack('plain-track', 'plain-midi', false),
            armed: recordingClip?.trackId === 'plain-track',
            clips: plainClips,
        },
        midiTrack('yeast-track', 'yeast-midi', true, midiStartBeat),
        {
            id: 'audio-track',
            kind: 'audio',
            armed: recordingClip?.trackId === 'audio-track',
            devices: [],
            muted: false,
            sends: [],
            clips: audioClips,
            freezeState: { status: 'unfrozen' },
        },
    ];
}

function seedProject(position = 1.5): void {
    trackStoreState.value = { tracks: programmeTracks(undefined, position, position) };
    const note = (id: string, pitch: number, startBeat: number) => ({
        id,
        pitch,
        startBeat,
        duration: 0.05,
        velocity: 100,
        probability: 100,
    });
    midiStoreState.value = {
        notesByClipId: {
            'plain-midi': [note('head', 60, 0), note('later', 62, 0.15)],
            'yeast-midi': [note('yeast-head', 67, 0)],
        },
        probabilitySeed: 1,
    };
    transportStoreState.value = {
        ...defaultTransportState,
        tempo: 120,
        playheadPosition: position,
        isPlaying: false,
        preRollEnabled: false,
    };
}

describe('initial browser playback window', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.mocked(yeastPanic).mockResolvedValue(undefined);
        vi.mocked(startRecording).mockReset();
        vi.mocked(startRecording).mockReturnValue([]);
        vi.mocked(processYeastMidi).mockImplementation(async (input) => [...input.events]);
        vi.mocked(startAudioRecording).mockResolvedValue(true);
        disposePlayheadScheduler();
        sources.length = 0;
        notes.length = 0;
        transportPublications.length = 0;
        workers.length = 0;
        sequence = 0;
        projectRoot.current = 'startup-root';
        ctxTime.now = 8;
        // The loop refill budgets itself on this clock, so a slow machine cannot defer a window.
        vi.spyOn(performance, 'now').mockImplementation(() => ctxTime.now * 1000);
        playheadClockRef.beat = 1.5;
        playheadClockRef.audioTimeSeconds = 0;
        metronomeSchedulingState.lastBeat = -1;
        metronomeSchedulingState.firedClickTimes.clear();
        tempoMapStoreState.value = { changes: [] };
        takeStoreState.value = { lanes: [] };
        seedProject();
        setGestureClockSource({ getAudioTimeSeconds: () => ctxTime.now, readNativeCursorBeats: () => null });
        scheduleNoteSpy.mockImplementation((_context, _destination, pitch, time) => {
            notes.push({ pitch, time });
            return {};
        });
        evaluateFollowActionsMock.mockReturnValue({ jumpToPosition: null, shouldStop: false });
        vi.stubGlobal(
            'Worker',
            class {
                onmessage: ((event: { data: unknown }) => void) | null = null;
                generation = 0;
                constructor() {
                    workers.push(this);
                }
                postMessage(data: { type: string; generation?: number }): void {
                    if (data.type === 'start') {
                        this.generation = data.generation ?? 0;
                    }
                }
                terminate = vi.fn();
                addEventListener = vi.fn();
                removeEventListener = vi.fn();
            }
        );
    });

    afterEach(() => {
        disposePlayheadScheduler();
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    it.each([
        { tempo: 100, position: 0 },
        { tempo: 123, position: 0.125 },
        { tempo: 140, position: 0.25 },
    ])(
        'emits the first prepared MIDI and audio window at $tempo BPM from beat $position',
        async ({ tempo, position }) => {
            seedProject(position);
            transportStoreState.value = { ...transportStoreState.value!, tempo };
            playheadClockRef.beat = position;
            const onRoll = vi.fn<(contextSeconds: number, beat: number) => void>();

            await startPlayback(onRoll);

            expect(onRoll).toHaveBeenCalledExactlyOnceWith(8.1, position);
            expect(transportStoreState.value?.isPlaying).toBe(true);
            expect(sources).toHaveLength(1);
            expect(sources[0]!.start.mock.calls[0]?.[0]).toBe(8.1);
            expect(notes.map(({ pitch }) => pitch)).toEqual([60, 62, 67]);
        }
    );

    it('keeps Record engaged and emits its first MIDI window at 100 BPM', async () => {
        const position = 0.125;
        seedProject(position);
        trackStoreState.value = {
            tracks: programmeTracks(undefined, position, position).map((track) => ({
                ...track,
                armed: track.id === 'plain-track',
            })),
        };
        transportStoreState.value = { ...transportStoreState.value!, tempo: 100 };
        playheadClockRef.beat = position;
        const recordingClip: ReturnType<typeof startRecording>[number] = {
            id: 'record-from-stopped',
            trackId: 'plain-track',
            name: 'Recording',
            type: 'midi',
            startBeat: position,
            endBeat: position,
            fadeInBeats: 0,
            fadeOutBeats: 0,
            gain: 1,
            color: '',
            locked: false,
            muted: false,
        };
        vi.mocked(startRecording).mockImplementation(() => {
            trackStoreState.value = { tracks: programmeTracks(recordingClip, position, position) };
            takeStoreState.value = { lanes: [{ id: 'recording-lane', clipId: recordingClip.id }] };
            return [recordingClip];
        });

        toggleRecording();

        await vi.waitFor(() => expect(transportStoreState.value?.isPlaying).toBe(true));
        await vi.waitFor(() => expect(notes.map(({ pitch }) => pitch)).toEqual([60, 62, 67]));
        expect(startRecording).toHaveBeenCalledOnce();
        expect(transportStoreState.value?.isRecording).toBe(true);
        expect(sources).toHaveLength(1);
        expect(sources[0]!.start.mock.calls[0]?.[0]).toBe(8.1);
    });

    it('prepares pending Yeast before one shared roll and preserves the attack despite a delayed first Worker tick', async () => {
        const ready = Promise.withResolvers<void>();
        vi.mocked(processYeastMidi).mockImplementation(async (input) => {
            await ready.promise;
            return [...input.events];
        });
        let settled = false;
        const onRoll = vi.fn<(contextSeconds: number, beat: number) => void>(() => {
            expect(notes).toEqual([]);
            expect(sources).toHaveLength(0);
        });
        const playback = startPlayback(onRoll).then(() => {
            settled = true;
        });
        ctxTime.now = 8.05;
        deliverWorkerTick();
        try {
            await vi.waitFor(() => expect(processYeastMidi).toHaveBeenCalled());
            expect(settled).toBe(false);
            expect(notes).toEqual([]);
            expect(sources).toHaveLength(0);
            expect(transportPublications).toEqual([]);
            expect(playheadClockRef.audioTimeSeconds).toBe(0);
            expect(captureGestureBeat()).toBe(1.5);
            expect(onRoll).not.toHaveBeenCalled();
            ctxTime.now = 10;
            ready.resolve();
            await playback;
            await vi.waitFor(() => expect(sources).toHaveLength(1));
            // The existing 100 ms scheduling lead follows readiness; it is not source slip.
            const anchor = 10.1;
            expect(onRoll).toHaveBeenCalledExactlyOnceWith(anchor, 1.5);
            expect(sources[0]!.start).toHaveBeenCalledExactlyOnceWith(anchor, 0.1, 0.25);
            expect(notes.map(({ pitch, time }) => ({ pitch, frame: Math.round(time * 48_000) }))).toEqual([
                { pitch: 60, frame: 484_800 },
                { pitch: 62, frame: 488_400 },
                { pitch: 67, frame: 484_800 },
            ]);
            expect(playheadClockRef).toEqual({
                beat: 1.5,
                audioTimeSeconds: anchor,
                generation: schedulerSession.generation,
                pendingLoopSeam: null,
                hold: null,
            });
            ctxTime.now = 10.05;
            deliverWorkerTick();
            await vi.waitFor(() => expect(schedulerSession.tickInFlight).toBe(false));
            expect(playheadClockRef).toEqual({
                beat: 1.5,
                audioTimeSeconds: anchor,
                generation: schedulerSession.generation,
                pendingLoopSeam: null,
                hold: null,
            });
            expect(captureGestureBeat()).toBe(1.5);
            ctxTime.now = 10.15;
            deliverWorkerTick();
            await vi.waitFor(() => expect(schedulerSession.tickInFlight).toBe(false));
            expect(sources).toHaveLength(1);
            expect(notes).toHaveLength(3);
            expect(playheadClockRef.beat).toBeCloseTo(1.6, 12);
        } finally {
            ready.resolve();
            await playback;
        }
    });

    it.each(['stop', 'project switch', 'transport removal'] as const)(
        'emits no stale prepared window after %s',
        async (change) => {
            const ready = Promise.withResolvers<void>();
            vi.mocked(processYeastMidi).mockImplementation(async (input) => {
                await ready.promise;
                return [...input.events];
            });
            const playback = startPlayback();
            deliverWorkerTick();
            try {
                await vi.waitFor(() => expect(processYeastMidi).toHaveBeenCalled());
                if (change === 'stop') {
                    await stopPlayback();
                } else if (change === 'project switch') {
                    projectRoot.current = 'replacement-root';
                } else {
                    transportStoreState.value = null;
                }
                ctxTime.now = 10;
                ready.resolve();
                await playback;
                expect(notes).toEqual([]);
                expect(sources).toHaveLength(0);
            } finally {
                ready.resolve();
                await playback;
            }
        }
    );

    function seedSeam(position = 1.5, tempo = 120, loopEnd = 1.65): void {
        const tracks = programmeTracks(undefined, position, position);
        trackStoreState.value = {
            tracks: [
                ...tracks,
                midiTrack('incoming-track', 'incoming-midi', false, 0),
                {
                    ...tracks[2],
                    id: 'incoming-audio-track',
                    clips: [
                        {
                            id: 'incoming-audio',
                            type: 'audio',
                            muted: false,
                            audioBufferId: 'pcm',
                            startBeat: 0,
                            endBeat: 0.5,
                            audioOffsetBeats: 0.2,
                            stretchMode: 'off',
                            stretchRatio: 1,
                            loopEnabled: false,
                            fadeInBeats: 0,
                            fadeOutBeats: 0,
                            gain: 1,
                        },
                    ],
                },
            ],
        };
        midiStoreState.value = {
            notesByClipId: {
                ...midiStoreState.value?.notesByClipId,
                'incoming-midi': [{ id: 'incoming', pitch: 72, startBeat: 0, duration: 0.05, velocity: 100 }],
            },
            probabilitySeed: 1,
        };
        transportStoreState.value = {
            ...defaultTransportState,
            tempo,
            playheadPosition: position,
            preRollEnabled: false,
            isLooping: true,
            loopStart: 0,
            loopEnd,
            metronomeEnabled: true,
        };
    }

    it('shares the initial100BPM anchor while admitting later audio passes without extending MIDI', async () => {
        seedSeam(0.125, 100, 0.25);
        playheadClockRef.beat = 0.125;
        const onRoll = vi.fn<(contextSeconds: number, beat: number) => void>();

        await startPlayback(onRoll);

        expect(onRoll).toHaveBeenCalledExactlyOnceWith(8.1, 0.125);
        expect(transportStoreState.value?.isPlaying).toBe(true);
        expect(notes.map(({ pitch }) => pitch)).toEqual([60, 67, 72]);
        expect(sources).toHaveLength(6);
        // At100BPM a .25beat loop costs.15s. Starting halfway through
        // it admits the dying pass and two successors within350ms.
        const expectedStarts = [8.1, 8.1, 8.25, 8.175, 8.4, 8.325];
        const expectedOffsets = [0.12, 0.195, 0.12, 0.12, 0.12, 0.12];
        const expectedEnds = [8.175, 8.175, 8.325, 8.325, 8.475, 8.475];
        for (const [index, source] of sources.entries()) {
            expect(source.buffer).toBe(initialBuffer);
            expect(source.start.mock.calls).toHaveLength(1);
            expect(source.start.mock.calls[0]?.[0]).toBeCloseTo(expectedStarts[index]!, 12);
            expect(source.start.mock.calls[0]?.[1]).toBeCloseTo(expectedOffsets[index]!, 12);
            expect(source.stop.mock.calls).toHaveLength(1);
            expect(source.stop.mock.calls[0]?.[0]).toBeCloseTo(expectedEnds[index]!, 12);
        }
    });

    it('shares the cold attempt across two Yeast racks on both sides of a loop seam', async () => {
        seedSeam();
        const first = midiTrack('yeast-track', 'yeast-midi', true);
        first.clips.push(midiClip('yeast-incoming', 0));
        const second = midiTrack('yeast-second', 'yeast-second-out', true);
        second.devices = [{ id: 'yeast-rack-second', type: 'yeast' }];
        second.clips.push(midiClip('yeast-second-in', 0));
        trackStoreState.value = {
            tracks: [
                ...(trackStoreState.value?.tracks ?? []).filter(
                    (track) =>
                        typeof track !== 'object' || track === null || !('id' in track) || track.id !== 'yeast-track'
                ),
                first,
                second,
            ],
        };
        midiStoreState.value = {
            ...midiStoreState.value,
            notesByClipId: {
                ...midiStoreState.value?.notesByClipId,
                'yeast-incoming': [{ id: 'first-in', pitch: 71, startBeat: 0, duration: 0.05, velocity: 100 }],
                'yeast-second-out': [{ id: 'second-out', pitch: 69, startBeat: 0, duration: 0.05, velocity: 100 }],
                'yeast-second-in': [{ id: 'second-in', pitch: 73, startBeat: 0, duration: 0.05, velocity: 100 }],
            },
            probabilitySeed: 1,
        };
        const claims: Array<{ rackId: string | undefined; ppq: number; claimed: boolean; allowed: boolean }> = [];
        vi.mocked(processYeastMidi).mockImplementation(async (input) => {
            if (input.browserPlayStartup) {
                claims.push({
                    rackId: input.rackId,
                    ppq: input.transport.ppqPosition,
                    claimed: input.browserPlayStartup.claimColdStart(),
                    allowed: input.browserPlayStartup.allowExtendedStartup,
                });
            }
            return [...input.events];
        });
        let claimsAtRoll: typeof claims = [];
        const onRoll = vi.fn<(contextSeconds: number, beat: number) => void>(() => {
            claimsAtRoll = [...claims];
        });
        await startPlayback(onRoll);
        expect(claimsAtRoll[0]).toEqual(expect.objectContaining({ rackId: 'yeast-rack', claimed: true }));
        expect(claimsAtRoll.slice(1).every((claim) => !claim.claimed)).toBe(true);
        expect(claimsAtRoll.every((claim) => claim.allowed)).toBe(true);
        expect(claimsAtRoll).toEqual(claims);
        expect(
            claimsAtRoll.map((claim) => ({ rackId: claim.rackId, window: claim.ppq < 1 ? 'incoming' : 'outgoing' }))
        ).toEqual(
            expect.arrayContaining([
                { rackId: 'yeast-rack', window: 'outgoing' },
                { rackId: 'yeast-rack', window: 'incoming' },
                { rackId: 'yeast-rack-second', window: 'outgoing' },
                { rackId: 'yeast-rack-second', window: 'incoming' },
            ])
        );
        expect(notes.map(({ pitch, time }) => ({ pitch, frame: Math.round(time * 48_000) }))).toEqual(
            expect.arrayContaining([
                { pitch: 60, frame: 388800 },
                { pitch: 67, frame: 388800 },
                { pitch: 69, frame: 388800 },
                { pitch: 71, frame: 392400 },
                { pitch: 72, frame: 392400 },
                { pitch: 73, frame: 392400 },
            ])
        );
        expect(notes).toHaveLength(6);
        expect(onRoll).toHaveBeenCalledExactlyOnceWith(8.1, 1.5);
    });

    it('waits for the real seam panic before choosing one future anchor for both passes', async () => {
        seedSeam();
        const ready = Promise.withResolvers<void>();
        vi.mocked(yeastPanic).mockImplementationOnce(() => ready.promise);
        const onRoll = vi.fn<(contextSeconds: number, beat: number) => void>();
        const playback = startPlayback(onRoll);
        try {
            await vi.waitFor(() => expect(yeastPanic).toHaveBeenCalled());
            expect(processYeastMidi).not.toHaveBeenCalled();
            expect(notes).toEqual([]);
            expect(sources).toHaveLength(0);
            expect(transportPublications).toEqual([]);
            expect(playheadClockRef.audioTimeSeconds).toBe(0);
            ctxTime.now = 10;
            ready.resolve();
            await playback;
            expect(notes.map(({ pitch, time }) => ({ pitch, frame: Math.round(time * 48_000) }))).toEqual([
                { pitch: 60, frame: 484_800 },
                { pitch: 67, frame: 484_800 },
                { pitch: 72, frame: 488_400 },
            ]);
            expect(sources).toHaveLength(2);
            expect(sources[0]!.start.mock.calls[0]?.[0]).toBeCloseTo(10.1, 12);
            expect(sources[1]!.start.mock.calls[0]?.[0]).toBeCloseTo(10.175, 12);
            expect(scheduleClickSpy).toHaveBeenCalledTimes(1);
            expect(scheduleClickSpy.mock.calls[0]?.[0]).toBeCloseTo(10.175, 12);
            expect(playheadClockRef).toEqual({
                beat: 1.5,
                audioTimeSeconds: 10.1,
                generation: schedulerSession.generation,
                pendingLoopSeam: {
                    generation: schedulerSession.generation,
                    anchorBeat: 1.5,
                    anchorAudioTimeSeconds: 10.1,
                    tempo: 120,
                    tempoMapChanges: [],
                    audioTimeSeconds: expect.closeTo(10.175, 12),
                    loopStart: 0,
                    loopEnd: 1.65,
                    passIndex: 1,
                },
                hold: null,
            });
            expect(onRoll).toHaveBeenCalledExactlyOnceWith(10.1, 1.5);
        } finally {
            ready.resolve();
            await playback;
        }
    });

    it.each(['stop', 'project switch'] as const)(
        'cancels admission while the real seam panic waits after %s',
        async (change) => {
            seedSeam();
            const ready = Promise.withResolvers<void>();
            vi.mocked(yeastPanic).mockImplementationOnce(() => ready.promise);
            const playback = startPlayback();
            try {
                await vi.waitFor(() => expect(yeastPanic).toHaveBeenCalled());
                if (change === 'stop') {
                    await stopPlayback();
                } else {
                    projectRoot.current = 'replacement-root';
                }
                ctxTime.now = 10;
                ready.resolve();
                await playback;
                expect(processYeastMidi).not.toHaveBeenCalled();
                expect(notes).toEqual([]);
                expect(sources).toHaveLength(0);
                expect(scheduleClickSpy).not.toHaveBeenCalled();
            } finally {
                ready.resolve();
                await playback;
            }
        }
    );

    it.each(['unchanged', 'source edited'] as const)(
        'validates the programme after punch-in creates its clip and take: %s',
        async (change) => {
            trackStoreState.value = {
                tracks: programmeTracks().map((track) => ({ ...track, armed: track.id === 'plain-track' })),
            };
            transportStoreState.value = {
                ...defaultTransportState,
                tempo: 120,
                playheadPosition: 1.5,
                preRollEnabled: false,
                punchInEnabled: true,
                punchInBeat: 1,
                punchOutBeat: 2,
            };
            const clip: ReturnType<typeof startRecording>[number] = {
                id: 'recording-clip',
                trackId: 'plain-track',
                name: 'Recording',
                type: 'midi',
                startBeat: 1.5,
                endBeat: 1.5,
                fadeInBeats: 0,
                fadeOutBeats: 0,
                gain: 1,
                color: '',
                locked: false,
                muted: false,
            };
            vi.mocked(startRecording).mockImplementation(() => {
                trackStoreState.value = { tracks: programmeTracks(clip) };
                takeStoreState.value = { lanes: [{ id: 'recording-lane', clipId: clip.id }] };
                return [clip];
            });
            const ready = Promise.withResolvers<void>();
            vi.mocked(processYeastMidi).mockImplementation(async (input) => {
                await ready.promise;
                return [...input.events];
            });
            const playback = startPlayback();
            try {
                await vi.waitFor(() => expect(processYeastMidi).toHaveBeenCalled());
                const call = vi.mocked(startRecording).mock.calls[0];
                const owner = schedulerSession.automaticPunch;
                if (!owner || typeof call?.[1] !== 'function' || typeof call[3] !== 'function') {
                    throw new Error('Initial punch did not supply its actual owner and anchor readers');
                }
                const initialAnchor = call[1];
                const ownedRead = call[3];
                expect(startRecording).toHaveBeenCalledExactlyOnceWith(1.5, initialAnchor, undefined, owner.read);
                expect(initialAnchor()).toBeNull();
                expect(ownedRead()).toEqual({ status: 'pending' });
                expect(transportStoreState.value?.isRecording).toBe(true);
                expect(notes).toEqual([]);
                if (change === 'source edited') {
                    midiStoreState.value = { notesByClipId: {}, probabilitySeed: 1 };
                }
                ctxTime.now = 10;
                ready.resolve();
                await playback;
                expect(transportStoreState.value?.isPlaying).toBe(change === 'unchanged');
                expect(transportStoreState.value?.isRecording).toBe(change === 'unchanged');
                expect(notes).toHaveLength(change === 'unchanged' ? 3 : 0);
                expect(sources).toHaveLength(change === 'unchanged' ? 1 : 0);
                if (change === 'unchanged') {
                    expect(playheadClockRef).toEqual({
                        beat: 1.5,
                        audioTimeSeconds: 10.1,
                        generation: schedulerSession.generation,
                        pendingLoopSeam: null,
                        hold: null,
                    });
                    expect(initialAnchor()).toBe(10.1);
                    const bound = owner.read();
                    if (bound.status !== 'bounded') {
                        throw new Error('The admitted initial punch did not date its original out');
                    }
                    expect(bound.startContextSeconds).toBe(10.1);
                    const expectedOutSeconds = 10.1 + ((2 - 1.5) * 60) / 120;
                    expect(bound.ending.contextSeconds).toBeCloseTo(expectedOutSeconds, 10);
                    expect(bound.ending.beatAtContextSeconds(expectedOutSeconds)).toBeCloseTo(2, 10);
                    expect(bound.ending.midiPosition).toEqual({ beat: 2, passIndex: 0 });
                } else {
                    expect(ownedRead()).toEqual({ status: 'retired' });
                }
            } finally {
                ready.resolve();
                await playback;
            }
        }
    );

    it.each(['stop', 'project switch'] as const)(
        'keeps the admitted callback boundary cancellable by %s',
        async (change) => {
            let stopped: Promise<void> | undefined;
            await startPlayback(() => {
                if (change === 'stop') {
                    stopped = stopPlayback();
                } else {
                    projectRoot.current = 'replacement-root';
                }
            });
            await stopped;
            expect(notes).toEqual([]);
            expect(sources).toHaveLength(0);
            expect(scheduleClickSpy).not.toHaveBeenCalled();
        }
    );

    it('holds mid-clip live and frozen sources to the initial anchor with their due content', async () => {
        trackStoreState.value = {
            tracks: [
                ...programmeTracks(undefined, 1),
                {
                    ...midiTrack('frozen-track', 'frozen-clip', false, 1),
                    freezeState: { status: 'frozen', frozenBufferId: 'pcm' },
                },
            ],
        };
        await startPlayback();
        expect(sources).toHaveLength(2);
        const startArgCount = (source: SourceStart): number => source.start.mock.calls[0]?.length ?? 0;
        const liveSources = sources.filter((source) => startArgCount(source) === 3);
        const frozenSources = sources.filter((source) => startArgCount(source) === 2);
        expect(liveSources).toHaveLength(1);
        expect(frozenSources).toHaveLength(1);
        expect(frozenSources[0]!.start).toHaveBeenCalledExactlyOnceWith(8.1, 0.25);
        const liveStart = liveSources[0]!.start.mock.calls[0];
        expect(liveStart?.[0]).toBeCloseTo(8.1, 12);
        expect(liveStart?.[1]).toBeCloseTo(0.35, 12);
        expect(liveStart?.[2]).toBeCloseTo(0.25, 12);
    });

    it.each(['admitted', 'stop', 'project switch'] as const)(
        'keeps initial punch audio admission bound to its programme: %s',
        async (outcome) => {
            trackStoreState.value = {
                tracks: programmeTracks().map((track) => ({ ...track, armed: track.id === 'audio-track' })),
            };
            transportStoreState.value = {
                ...defaultTransportState,
                tempo: 120,
                playheadPosition: 1.5,
                preRollEnabled: false,
                punchInEnabled: true,
                punchInBeat: 1,
                punchOutBeat: 2,
            };
            const clip: ReturnType<typeof startRecording>[number] = {
                id: 'recording-clip',
                trackId: 'audio-track',
                name: 'Recording',
                type: 'audio',
                startBeat: 1.5,
                endBeat: 1.5,
                fadeInBeats: 0,
                fadeOutBeats: 0,
                gain: 1,
                color: '',
                locked: false,
                muted: false,
            };
            vi.mocked(startRecording).mockImplementation(() => {
                trackStoreState.value = { tracks: programmeTracks(clip) };
                return [clip];
            });
            const ready = Promise.withResolvers<boolean>();
            vi.mocked(startAudioRecording).mockReturnValueOnce(ready.promise);
            const onRoll = vi.fn<(contextSeconds: number, beat: number) => void>();
            const playback = startPlayback(onRoll);
            try {
                await vi.waitFor(() => expect(startAudioRecording).toHaveBeenCalled());
                expect(notes).toEqual([]);
                expect(sources).toHaveLength(0);
                expect(onRoll).not.toHaveBeenCalled();
                expect(playheadClockRef.audioTimeSeconds).toBe(0);
                if (outcome === 'stop') {
                    await stopPlayback();
                } else if (outcome === 'project switch') {
                    projectRoot.current = 'replacement-root';
                }
                ctxTime.now = 10;
                ready.resolve(true);
                await playback;
                if (outcome === 'admitted') {
                    expect(onRoll).toHaveBeenCalledExactlyOnceWith(10.1, 1.5);
                    expect(transportStoreState.value?.isRecording).toBe(true);
                    expect(notes).toHaveLength(3);
                    expect(sources).toHaveLength(1);
                } else {
                    expect(onRoll).not.toHaveBeenCalled();
                    expect(notes).toEqual([]);
                    expect(sources).toHaveLength(0);
                }
            } finally {
                ready.resolve(true);
                await playback;
            }
        }
    );

    it('waits for both initial punch admission and Yeast preparation before rolling', async () => {
        trackStoreState.value = {
            tracks: programmeTracks().map((track) => ({ ...track, armed: track.id === 'audio-track' })),
        };
        transportStoreState.value = {
            ...defaultTransportState,
            tempo: 120,
            playheadPosition: 1.5,
            preRollEnabled: false,
            punchInEnabled: true,
            punchInBeat: 1,
            punchOutBeat: 2,
        };
        const clip: ReturnType<typeof startRecording>[number] = {
            id: 'recording-clip',
            trackId: 'audio-track',
            name: 'Recording',
            type: 'audio',
            startBeat: 1.5,
            endBeat: 1.5,
            fadeInBeats: 0,
            fadeOutBeats: 0,
            gain: 1,
            color: '',
            locked: false,
            muted: false,
        };
        vi.mocked(startRecording).mockImplementation(() => {
            trackStoreState.value = { tracks: programmeTracks(clip) };
            return [clip];
        });
        const recorder = Promise.withResolvers<boolean>();
        const worker = Promise.withResolvers<void>();
        vi.mocked(startAudioRecording).mockReturnValueOnce(recorder.promise);
        vi.mocked(processYeastMidi).mockImplementation(async (input) => {
            await worker.promise;
            return [...input.events];
        });
        const onRoll = vi.fn<(contextSeconds: number, beat: number) => void>();
        const playback = startPlayback(onRoll);
        try {
            await vi.waitFor(() => {
                expect(startAudioRecording).toHaveBeenCalled();
                expect(processYeastMidi).toHaveBeenCalled();
            });
            await vi.waitFor(() => expect(prepareInitialMidiWindow).toHaveBeenCalled());
            const preparedWindow = vi.mocked(prepareInitialMidiWindow).mock.results.at(-1)?.value;
            if (!preparedWindow) {
                throw new Error('Initial MIDI preparation was not started');
            }
            worker.resolve();
            expect(await preparedWindow).not.toBeNull();
            await new Promise<void>((resolve) => setImmediate(resolve));
            expect(onRoll).not.toHaveBeenCalled();
            expect(playheadClockRef.audioTimeSeconds).toBe(0);
            expect(notes).toEqual([]);
            expect(sources).toHaveLength(0);
            ctxTime.now = 10;
            recorder.resolve(true);
            await playback;
            expect(onRoll).toHaveBeenCalledExactlyOnceWith(10.1, 1.5);
            expect(transportStoreState.value?.isRecording).toBe(true);
            expect(notes.map(({ pitch, time }) => ({ pitch, frame: Math.round(time * 48_000) }))).toEqual([
                { pitch: 60, frame: 484_800 },
                { pitch: 62, frame: 488_400 },
                { pitch: 67, frame: 484_800 },
            ]);
            expect(sources).toHaveLength(1);
            expect(sources[0]?.start).toHaveBeenCalledExactlyOnceWith(10.1, 0.1, 0.25);
            expect(playheadClockRef).toEqual({
                beat: 1.5,
                audioTimeSeconds: 10.1,
                generation: schedulerSession.generation,
                pendingLoopSeam: null,
                hold: null,
            });
        } finally {
            recorder.resolve(true);
            worker.resolve();
            await playback;
        }
    });

    it('holds registered gesture capture at the requested beat across a tempo switch while Yeast waits', async () => {
        tempoMapStoreState.value = {
            changes: [
                { id: 'old-tempo', beat: 0, tempo: 300, curve: 'instant' },
                { id: 'held-tempo', beat: 1, tempo: 60, curve: 'instant' },
            ],
        };
        playheadClockRef.beat = 0;
        const ready = Promise.withResolvers<void>();
        vi.mocked(processYeastMidi).mockImplementation(async (input) => {
            await ready.promise;
            return [...input.events];
        });
        const playback = startPlayback();
        try {
            await vi.waitFor(() => expect(processYeastMidi).toHaveBeenCalled());
            ctxTime.now = 9;
            expect(captureGestureBeat()).toBe(1.5);
            expect(playheadClockRef.beat).toBe(0);
            ctxTime.now = 10;
            ready.resolve();
            await playback;
            expect(playheadClockRef.hold).toBeNull();
            expect(captureGestureBeat()).toBe(1.5);
        } finally {
            ready.resolve();
            await playback;
        }
    });

    it('keeps a newer Play hold when an older preparation settles after Stop', async () => {
        const oldReady = Promise.withResolvers<void>();
        const newReady = Promise.withResolvers<void>();
        vi.mocked(processYeastMidi)
            .mockImplementationOnce(async (input) => {
                await oldReady.promise;
                return [...input.events];
            })
            .mockImplementationOnce(async (input) => {
                await newReady.promise;
                return [...input.events];
            });
        const outgoing = startPlayback();
        let incoming: Promise<void> | undefined;
        try {
            await vi.waitFor(() => expect(processYeastMidi).toHaveBeenCalledTimes(1));
            await stopPlayback();
            expect(playheadClockRef.hold).toBeNull();
            seedProject();
            transportStoreState.value = {
                ...defaultTransportState,
                tempo: 120,
                playheadPosition: 1.75,
                preRollEnabled: false,
            };
            incoming = startPlayback();
            await vi.waitFor(() => expect(processYeastMidi).toHaveBeenCalledTimes(2));
            const incomingGeneration = schedulerSession.generation;
            oldReady.resolve();
            await outgoing;
            expect(playheadClockRef.hold).toEqual({ generation: incomingGeneration, beat: 1.75 });
            expect(captureGestureBeat()).toBe(1.75);
            expect(notes).toEqual([]);
            ctxTime.now = 10;
            newReady.resolve();
            await incoming;
            expect(playheadClockRef.hold).toBeNull();
            expect(captureGestureBeat()).toBe(1.75);
        } finally {
            oldReady.resolve();
            newReady.resolve();
            await outgoing;
            await incoming;
        }
    });
});
