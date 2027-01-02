/**
 * When the native engine is started, and when it is deliberately not (#3066).
 *
 * The double is `probeNativeGraphTransport`, the repository root that owns both
 * facts a use case is allowed to know about the native engine: whether a
 * transport exists here at all, and the transport itself. A use-case spec may
 * not reach past it to the desktop bridge — that boundary is enforced — and the
 * runtime gate behind the probe is proven where it lives, in the repository's
 * own spec. What is proven here is everything downstream of the answer: the
 * batch the producer builds, the session the applied batch leaves behind, and
 * the ordering between a start and a stop.
 *
 * The stop half is here rather than in its own file because the two share the
 * session: what a start leaves behind is exactly what a stop can address, and
 * the ordering between them is a property of the pair.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import { trackStore, type Device, type Track } from '#/modules/Arrangement/stores';
import { automationStore } from '#/modules/Automation/stores';
import { readAttachedCrumbsInstanceIds } from '#/modules/Crumbs/stores';
import { markCrumbsEngineAttached, retractEveryCrumbsEngineAttachment } from '#/modules/Crumbs/useCases';
import { defaultExternalPluginParameterState, externalPluginParameterStore } from '#/modules/PluginHost/stores';
import { sidechainStore } from '#/modules/Routing/stores';
import {
    rememberClapAuxReturnWitness,
    resetClapAuxReturnWitnesses,
    restoreClapAuxReturnFromProject,
} from '#/modules/Routing/useCases';
import { defaultTransportState, recordingStartStore, transportStore } from '#/modules/Transport/stores';
import { toggleRecording } from '#/modules/Transport/useCases';

import { type AudioEngine, type TrackChannelStrip } from '../../../models/AudioEngineState';
import {
    type AudioGraphBackend,
    type AudioGraphCommand,
    type AudioGraphCommandBatch,
} from '../../../models/AudioGraphBackend';
import { type EngineTransportMaps, type EngineTransportPosition } from '../../../models/EngineTransportPosition';
import { startInputMonitoring as startInputMonitoringRepo } from '../../../repositories/audioRecorder/inputMonitoring';
import { readSettledDefaultMonitorTrackIds } from '../../../repositories/audioRecorder/readSettledDefaultMonitorTrackIds';
import { getEngineTransportPosition } from '../../../repositories/engineTransport/getEngineTransportPosition';
import { type SetEngineTransportMapsResult } from '../../../repositories/engineTransport/setEngineTransportMaps';
import { withNativeTimelineMaterialTransport } from '../../../repositories/nativeGraph/__tests__/withNativeTimelineMaterialTransport';
import { type NativeGraphTransport } from '../../../repositories/nativeGraph/nativeGraphTransport';
import { nativeTimelineMaterialLeases } from '../../../repositories/nativeGraph/nativeTimelineMaterialLeases';
import { type NativeGraphAvailability } from '../../../repositories/nativeGraph/probeNativeGraphTransport';
import { type NativeGraphWireBatch } from '../../../repositories/nativeGraph/serializeAudioGraphCommand';
import {
    offlinePpqEndpointProjectorState,
    type OfflinePpqEndpointProjector,
} from '../../../repositories/offlineScheduler/offlinePpqEndpointProjectorState';
import { noteLiveMidiControl } from '../../../services/liveMidiControlLatch';
import { audioBufferCache } from '../../../stores/audioBufferCache';
import { audioDeviceStore } from '../../../stores/audioDeviceStore';
import { setInputMonitoringProjectAccess } from '../../../stores/inputMonitoringProjectAccess';
import {
    excludeRecordingForNativeClapAuxReturnRemoval,
    nativeClapAuxReturnStatusStore,
    readNativeClapAuxReturnRecordingRefusal,
} from '../../../stores/nativeClapAuxReturnStatusStore';
import { nativeClapDetectorStatusStore } from '../../../stores/nativeClapDetectorStatusStore';
import { setInputDevice } from '../../audioDeviceSelection/setInputDevice';
import { startInputMonitoring } from '../../audioRecorder/startInputMonitoring';
import { stopTrackInputMonitoring } from '../../audioRecorder/stopTrackInputMonitoring';
import { configureAudioDeviceRuntimeSink } from '../../configureAudioDeviceRuntimeSink';
import { updateDeviceBypass } from '../../deviceControls/updateDeviceBypass';
import { updateDeviceParam } from '../../deviceControls/updateDeviceParam';
import { masterGainState } from '../../engineAccess/masterGainState';
import { clearParkedNativeClapAuxReturn } from '../clearParkedNativeClapAuxReturn';
import { clearPendingLiveHoldReleases } from '../clearPendingLiveHoldReleases';
import { disarmNativeLiveAutomationWriter } from '../disarmNativeLiveAutomationWriter';
import { disarmNativeLiveMidiWriter } from '../disarmNativeLiveMidiWriter';
import { isDeviceCarriedByNativeSession } from '../isDeviceCarriedByNativeSession';
import { isDeviceHeldByNativeSession } from '../isDeviceHeldByNativeSession';
import { mirrorDeviceChainDelta } from '../mirrorDeviceChainDelta';
import { nativeEnginePlayheadFeed } from '../nativeEnginePlayheadFeedState';
import { nativeLiveAutomationWriter } from '../nativeLiveAutomationWriterState';
import { nativeLiveGraphSession } from '../nativeLiveGraphSessionState';
import { nativeLiveMidiWriter } from '../nativeLiveMidiWriterState';
import { createNativeRecordingCaptureClock, nativeRecordingCaptureClockState } from '../nativeRecordingCaptureClock';
import { parkOrphanedNativeEngine } from '../parkOrphanedNativeEngine';
import { pendingLiveHoldMasks } from '../pendingLiveHoldReleaseState';
import { type LiveGraphTopologyInput } from '../projectLiveGraphTopology';
import { pumpNativeLiveAutomationWriter } from '../pumpNativeLiveAutomationWriter';
import { pumpNativeLiveMidiWriter } from '../pumpNativeLiveMidiWriter';
import { releaseNativeLiveHolds } from '../releaseNativeLiveHolds';
import { repositionNativeLiveGraphSession } from '../repositionNativeLiveGraphSession';
import { captureLiveClapAuxReturnRemoval } from '../requestLiveClapAuxReturnRemoval';
import { retireNativeInputMonitoring } from '../retireNativeInputMonitoring';
import {
    startNativeLiveGraphSession,
    type NativeLiveGraphSessionResult,
    type StartNativeLiveGraphSessionInput,
} from '../startNativeLiveGraphSession';
import { stopNativeLiveGraphSession } from '../stopNativeLiveGraphSession';
import { updateNativeLiveGraphSessionTransportMaps } from '../updateNativeLiveGraphSessionTransportMaps';

registerDeviceEnginePorts();

type ChasedControllerMessage = {
    channel: number;
    message: { kind: 'control-change'; controller: number; value: number };
};

const mocks = vi.hoisted(() => ({
    /** What `probeNativeGraphTransport` answers. The whole of the runtime gate. */
    availability: null as unknown,
    /** Runs when the probe is awaited, which is before the project is read. */
    onProbe: vi.fn(),
    onProgrammeRead: vi.fn<() => void>(),
    onTopologyProjection: vi.fn<(input: LiveGraphTopologyInput) => void>(),
    applyGraphCommands: vi.fn<(input: { batch: unknown }) => Promise<unknown>>(),
    /**
     * The engine's own answer about the pair it installed, `loopEnabled`
     * included — not an echo of the request, but derived from it here because
     * this double has no floor a short region could fall under.
     */
    setEngineTransportMaps: vi.fn((maps: unknown): Promise<SetEngineTransportMapsResult> => {
        mocks.contextSeconds += mocks.mapsInstallSeconds;
        return Promise.resolve({
            outcome: 'applied',
            applied: {
                sampleRate: 48_000,
                tempoSegments: 1,
                timeSignatureSegments: 1,
                loopEnabled: (maps as EngineTransportMaps).loopRegion?.enabled === true,
                admittedBatch: 1,
            },
        });
    }),
    /**
     * What the maps install costs on the context clock. Zero by default, so a
     * case that says nothing about timing sees a start that took no measurable
     * time; a case about a rolling join buys the round trip a real bridge
     * charges for.
     */
    mapsInstallSeconds: 0,
    /**
     * What the audio context's clock reads. A start moves it forward the way a
     * real one does — the maps install above advances it — because a rolling
     * join aims its roll at where Web Audio has reached by the time it is sent,
     * and a clock frozen at the anchor would make every such roll read as a
     * start that cost nothing.
     */
    contextSeconds: 0,
    startPlayheadFeed: vi.fn(),
    stopPlayheadFeed: vi.fn(),
    startLivenessWatch: vi.fn(),
    stopLivenessWatch: vi.fn(),
    /**
     * A batch to send in place of the one the real producer builds, or `null`
     * to send the real one. The producer's own programme is proven where it
     * lives (`projectLiveGraphProgramme.spec.ts`, and end to end in
     * `projectLiveGraphProgrammeParity.spec.ts`); an override is how this file
     * states a batch shape without also standing up a tempo projector and a
     * buffer cache to make the producer emit one.
     */
    topologyOverride: null as readonly unknown[] | null,
    /**
     * A programme to read in place of the project's, or `null` to read the real
     * one. Standing up a tempo projector and a buffer cache just to make the
     * producer drop a clip would prove the producer here, which is not this
     * file's job; what is, is what the session does with a drop.
     */
    programmeOverride: null as unknown,
    midiNoteSeconds: [0],
    /**
     * The state a hosted target holds wherever the engine enters, as the
     * mocked programme folds it. `foldedAt` records each engine-clock position
     * a fold was asked for: the eager entry fold of an arm made for a locate,
     * and the roll's own fold at the position it rolls from. `foldedEntries`
     * records, beside each, the entry of the pass that renders after the edge
     * that the edge's caller handed the fold.
     */
    hostedChase: ((): ChasedControllerMessage[] => [
        { channel: 0, message: { kind: 'control-change', controller: 64, value: 127 } },
    ])(),
    /** The state a hosted target holds, by its track, where it differs from `hostedChase`. */
    hostedChaseByTrackId: new Map<string, ChasedControllerMessage[]>(),
    foldedAt: new Array<number>(),
    foldedEntries: new Array<{ admittedFromSeconds: number; loopStartSeconds: number | null }>(),
    warn: vi.fn<(message: string) => void>(),
    /** Every bridge call this session made, in order. */
    wireCalls: [] as string[],
    /**
     * PluginHost's correction for an instance the engine has just taken over.
     * Doubled because what this file owns is which instances the session
     * forwards, not what PluginHost then writes.
     */
    markExternalPluginEngineAttached: vi.fn<(input: { instanceId: string }) => void>(),
    /**
     * One entry per live backend handle the session opened, flipped when that
     * handle is closed. A declined batch has to close the handle it opened, and
     * a leaked one is invisible from the session state — which records only the
     * handle that is *kept*.
     */
    openedBackends: [] as { disposed: boolean }[],
    /**
     * Web Audio's side of the split, doubled at the use case that owns it.
     * Reaching the real one would stand up the whole Web Audio engine; what this
     * file owns is which strips the session claims and *when*, not how a gate
     * ramps.
     */
    setNativeCarriedTracks: vi.fn<(trackIds: ReadonlySet<string>) => void>(),
    /**
     * One entry per claim, with the number of batches that had already reached
     * the engine when it was made. The count is what makes "before the first
     * await" observable: an optimistic claim is made with none applied, and a
     * claim moved after the apply reads `1` here.
     */
    carriedClaims: [] as { ids: string[]; appliesBefore: number }[],
    notifyUser: vi.fn<(message: string, level: string) => void>(),
    /**
     * How many batches had been applied each time the session asked for the
     * `plugins-attached` subscription. The subscription's own idempotence and
     * payload law are proven where it lives; what this file owns is that a
     * session asks before the batch whose refused attach the event answers.
     */
    attachmentWatchAppliesBefore: [] as number[],
}));

vi.mock('../../../repositories/nativeGraph/probeNativeGraphTransport', () => ({
    probeNativeGraphTransport: () => {
        mocks.onProbe();
        return Promise.resolve(mocks.availability as NativeGraphAvailability);
    },
}));
vi.mock('../../../repositories/audioRecorder/inputMonitoring', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../../repositories/audioRecorder/inputMonitoring')>()),
    startInputMonitoring: vi.fn(),
}));
vi.mock('../../../repositories/audioRecorder/readSettledDefaultMonitorTrackIds', () => ({
    readSettledDefaultMonitorTrackIds: vi.fn(() => []),
}));
vi.mock('../../../repositories/engineTransport/getEngineTransportPosition', () => ({
    getEngineTransportPosition: vi.fn(),
}));
vi.mock('../../../repositories/engineTransport/setEngineTransportMaps', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../../repositories/engineTransport/setEngineTransportMaps')>()),
    setEngineTransportMaps: (maps: unknown) => mocks.setEngineTransportMaps(maps),
}));
// The rate is spelled out rather than read from `SAMPLE_RATE`: this factory
// runs while the mocked module is first imported, which is before any const in
// this file's body has been initialised.
vi.mock('../../engineAccess/getAudioContext', () => ({
    getAudioContext: () => ({ currentTime: mocks.contextSeconds, sampleRate: 48_000 }),
}));
vi.mock('../startNativeEnginePlayheadFeed', () => ({
    startNativeEnginePlayheadFeed: () => mocks.startPlayheadFeed(),
}));
vi.mock('../stopNativeEnginePlayheadFeed', () => ({
    stopNativeEnginePlayheadFeed: () => mocks.stopPlayheadFeed(),
}));
vi.mock('../watchNativeEngineLiveness', () => ({
    startNativeEngineLivenessWatch: () => mocks.startLivenessWatch(),
}));
vi.mock('../stopNativeEngineLivenessWatch', () => ({
    stopNativeEngineLivenessWatch: () => mocks.stopLivenessWatch(),
}));
vi.mock('#/infra/logger/appLogger', () => ({
    logger: { error: vi.fn(), warn: mocks.warn, info: vi.fn(), debug: vi.fn() },
}));
vi.mock('#/modules/PluginHost/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/PluginHost/useCases')>();
    return { ...actual, markExternalPluginEngineAttached: mocks.markExternalPluginEngineAttached };
});
vi.mock('../readLiveGraphProgramme', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../readLiveGraphProgramme')>();
    return {
        readLiveGraphProgramme: (input: Parameters<typeof actual.readLiveGraphProgramme>[0]) => {
            mocks.onProgrammeRead();
            return (
                (mocks.programmeOverride as ReturnType<typeof actual.readLiveGraphProgramme> | null) ??
                actual.readLiveGraphProgramme(input)
            );
        },
    };
});
vi.mock('../readLiveMidiProgramme', () => ({
    /**
     * The note producer's own laws — placement, overlap, the chance roll — are
     * proven where they live (`projectLiveMidiProgramme.spec.ts`), and standing
     * a tempo projector and a note store up here would prove them twice. What
     * this file owns is which attach state and which carried set the session
     * hands the writer, so the double answers notes per strip whose chain
     * names an attached instance or a built-in that sounds notes — fermenter
     * stands in for that, exactly as `nativeMidiNoteSink` picks the sink — and
     * only for a strip named in `carriedStripIds`, exactly as the carriage gate
     * in `projectLiveMidiProgramme` applies after the sink is found.
     */
    readLiveMidiProgramme: (input: {
        stripTracks: readonly Track[];
        attachedInstanceIds: ReadonlySet<string>;
        carriedStripIds: ReadonlySet<string>;
    }) => ({
        targets: input.stripTracks.flatMap((track) => {
            if (track.kind !== 'midi' || !input.carriedStripIds.has(track.id)) {
                return [];
            }
            const sink = track.devices.find(
                (device) =>
                    (device.externalInstanceId !== undefined &&
                        input.attachedInstanceIds.has(device.externalInstanceId)) ||
                    device.type === 'fermenter'
            );
            if (!sink) {
                return [];
            }
            const hosted = sink.externalInstanceId !== undefined;
            const foldAt = (
                engineSeconds: number,
                entry: { admittedFromSeconds: number; loopStartSeconds: number | null }
            ) => {
                mocks.foldedAt.push(engineSeconds);
                mocks.foldedEntries.push(entry);
                const chase = mocks.hostedChaseByTrackId.get(track.id) ?? mocks.hostedChase;
                return chase.map((entry) => ({ ...entry, time: engineSeconds }));
            };
            return [
                {
                    target: { trackId: track.id, deviceId: sink.id },
                    events: mocks.midiNoteSeconds.map((time) => ({
                        time,
                        note: 60,
                        velocity: 100,
                        channel: 0,
                        isNoteOn: true,
                    })),
                    chaseAt: hosted ? foldAt : undefined,
                },
            ];
        }),
        exclusions: [],
        nativeVoicedStripIds: new Set<string>(),
        probabilitySeed: 0,
    }),
}));
vi.mock('../../../repositories/nativeGraph/createNativeLiveGraphBackend', async (importOriginal) => {
    const actual =
        await importOriginal<typeof import('../../../repositories/nativeGraph/createNativeLiveGraphBackend')>();
    return {
        ...actual,
        createNativeLiveGraphBackend: (deps: Parameters<typeof actual.createNativeLiveGraphBackend>[0]) => {
            const backend = actual.createNativeLiveGraphBackend(deps);
            const handle = { disposed: false };
            mocks.openedBackends.push(handle);
            return {
                ...backend,
                get disposed(): boolean {
                    return backend.disposed ?? true;
                },
                dispose: () => {
                    handle.disposed = true;
                    backend.dispose();
                },
            };
        },
    };
});
vi.mock('../watchNativePluginAttachments', () => ({
    watchNativePluginAttachments: () => {
        mocks.attachmentWatchAppliesBefore.push(mocks.applyGraphCommands.mock.calls.length);
    },
}));
vi.mock('../../trackAudioControls/setNativeCarriedTracks', () => ({
    setNativeCarriedTracks: (trackIds: ReadonlySet<string>) => mocks.setNativeCarriedTracks(trackIds),
}));
vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: (message: string, level: string) => mocks.notifyUser(message, level),
}));
type NoticeWebStrip = Pick<
    TrackChannelStrip,
    'outputId' | 'muted' | 'soloGated' | 'directOutputMuted' | 'nativeCarried'
>;
const webStrip = vi.hoisted(() => vi.fn<(id: string) => NoticeWebStrip | undefined>());
vi.mock('../../engineAccess/getTrackStrip', () => ({ getTrackStrip: webStrip }));

// The write door's Web Audio twin is the other module's concern; what this
// file observes is the native half it queues on the session chain. Doubled so
// the real door can run without standing up a Web Audio graph.
const audioEngine = {
    beginAudioPreviewIntent: () => ({
        signal: new AbortController().signal,
        isCurrent: () => true,
        release: vi.fn(),
    }),
    updateDeviceParam: vi.fn(),
    updateDevicePatch: vi.fn(),
    updateDeviceBypass: vi.fn(),
} satisfies Partial<AudioEngine>;
vi.mock('../projectLiveGraphTopology', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../projectLiveGraphTopology')>();
    return {
        projectLiveGraphTopology: (input: LiveGraphTopologyInput): readonly AudioGraphCommand[] => {
            mocks.onTopologyProjection(input);
            return (
                (mocks.topologyOverride as readonly AudioGraphCommand[] | null) ??
                actual.projectLiveGraphTopology(input)
            );
        },
    };
});

/** The grid the caller places this session's programme on. */
const SAMPLE_RATE = 48_000;

/** jsdom has no `AudioBuffer`; the pool reads the fields `interleave` needs. */
const MATERIAL = {
    duration: 1,
    sampleRate: SAMPLE_RATE,
    numberOfChannels: 1,
    length: SAMPLE_RATE,
    getChannelData: () => new Float32Array(SAMPLE_RATE),
} as unknown as AudioBuffer;

/** A `schedule-clip` command, in the shape the contract actually defines. */
const SCHEDULED_CLIP: AudioGraphCommand = {
    kind: 'schedule-clip',
    playback: {
        trackId: 'audio-1',
        source: { sourceId: 'sample-1' },
        startTime: 0,
        sourceOffsetSeconds: 0,
        durationSeconds: 1,
        playbackRate: 1,
        gain: 1,
        fade: { microFadeSeconds: 0.005 },
    },
};

/**
 * A `create-track-strip` command the engine is told to sound, in the shape the
 * contract defines. `contributesAudio` is the whole of what a carried strip is:
 * Web Audio is gated out of it, so the native engine is the only thing left to
 * voice it.
 */
const CARRIED_STRIP: AudioGraphCommand = {
    kind: 'create-track-strip',
    trackId: 'audio-1',
    name: 'Track 1',
    state: { gain: 0.8, pan: 0, muted: false, soloGated: false, vcaMultiplier: 1 },
    devices: [],
    honorMuted: true,
    contributesAudio: true,
};

/**
 * The arrangement's transport maps as this module receives them: already
 * projected into engine seconds by the Transport module, never re-derived here.
 */
const FLAT_MAPS = {
    tempo: [{ startSeconds: 0, beatsPerMinute: 120 }],
    timeSignature: [{ startSeconds: 0, numerator: 4, denominator: 4 }],
    loopRegion: { enabled: false, startSeconds: 0, endSeconds: 0 },
};

/** The same arrangement once a loop gesture has engaged a region in it. */
const LOOPED_MAPS = {
    ...FLAT_MAPS,
    loopRegion: { enabled: true, startSeconds: 2, endSeconds: 4 },
};

/**
 * A region short enough that a start's own wait crosses its end, which is what
 * makes a rolling join's wrap observable.
 */
const LOOPED_MAPS_ONE_SECOND = {
    ...FLAT_MAPS,
    loopRegion: { enabled: true, startSeconds: 2, endSeconds: 3 },
};

/**
 * A start whose caller held the Web Audio transport for it and never gave the
 * hold up — what pressing play does when the session answers inside the cap,
 * and what every case here is about except the rolling-join ones, which call
 * {@link startNativeLiveGraphSession} directly with their own anchor, and the
 * released-hold one, which answers the reader mid-start.
 */
function startHeldSession(
    input: Omit<StartNativeLiveGraphSessionInput, 'transport'>
): Promise<NativeLiveGraphSessionResult> {
    return startNativeLiveGraphSession({
        ...input,
        transport: { kind: 'held', webAudioRollingSince: () => null },
    });
}

/** The feed's snapshot of a rolling engine, as a re-arm reads it. */
function rollingReading(positionSeconds: number): EngineTransportPosition {
    return {
        running: true,
        playing: true,
        positionSeconds,
        playheadFrame: positionSeconds * SAMPLE_RATE,
        loopWraps: 0,
        batchesApplied: 0,
        tempo: 120,
        timeSigNum: 4,
        timeSigDenom: 4,
        masterPeak: 0,
        stripPeaks: {},
        tunerTelemetry: {},
    };
}

const APPLIED = { acceptance: 'accepted', application: 'applied', runtimeRevision: 1, reports: [] };

/**
 * The two commands a live session may issue, and nothing else: material into
 * the sample pool, then the batch that names it. A session that rendered or
 * re-probed would fail here rather than pass on a stub that answers anything.
 *
 * Both are recorded on the one `wireCalls` log, because what this file has to
 * observe about them is their *order* — a batch applied before its material is
 * a batch the native side refuses whole.
 */
const transport: NativeGraphTransport = withNativeTimelineMaterialTransport({
    applyGraphCommands: (input) => {
        mocks.wireCalls.push('apply');
        return mocks.applyGraphCommands(input);
    },
    registerTimelineSample: (input) => {
        mocks.wireCalls.push(`register:${input.sampleId}`);
        return Promise.resolve();
    },
    beginLevainBank: () => Promise.reject(new Error('the live session stages no levain bank here')),
    registerLevainSample: () => Promise.reject(new Error('the live session stages no levain bank here')),
    commitLevainBank: () => Promise.reject(new Error('the live session stages no levain bank here')),
    releaseLevainBank: () => Promise.reject(new Error('the live session stages no levain bank here')),
    renderGraphOffline: () => Promise.reject(new Error('the live session must not render offline')),
    beginGraphOffline: () => Promise.reject(new Error('the live session must not render offline')),
    nextGraphOfflineSection: () => Promise.reject(new Error('the live session must not render offline')),
    mapGraphBatch: () => Promise.reject(new Error('the live session must not map batches')),
});

function createTrack(overrides?: Partial<Track>): Track {
    return {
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
        outputId: 'hw_out',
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
    };
}

/**
 * Flat tempo on the sample grid, which is the whole of the clock the programme
 * needs to place a beat. The real projector's arithmetic is proven where it
 * lives; what a case here needs is a programme that can be projected at all.
 */
const projectPpqEndpoints: OfflinePpqEndpointProjector = ({ startPpq, endPpq, sampleRate }) => {
    const startSamples = Math.round(startPpq * 0.5 * sampleRate);
    const endSamples = Math.round(endPpq * 0.5 * sampleRate);
    return {
        startSamples,
        endSamples,
        durationSamples: endSamples - startSamples,
        startSeconds: startSamples / sampleRate,
        endSeconds: endSamples / sampleRate,
        durationSeconds: (endSamples - startSamples) / sampleRate,
    };
};

function midiClip(id: string, trackId: string): Track['clips'][number] {
    return {
        id,
        trackId,
        name: id,
        startBeat: 0,
        endBeat: 4,
        type: 'midi',
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#00ff00',
        locked: false,
        muted: false,
    };
}

/** The batches that actually reached the engine. */
function appliedBatches(): AudioGraphCommandBatch[] {
    return mocks.applyGraphCommands.mock.calls.map(([input]) => input.batch as AudioGraphCommandBatch);
}

/** The whole-topology batches, which are the only ones that rebuild strips. */
function topologyBatches(): AudioGraphCommandBatch[] {
    return appliedBatches().filter((batch) => batch.replaceTopology === true);
}

/**
 * Every device the live MIDI writer addressed, across every batch it sent.
 *
 * Read in the wire shape rather than the contract's, because that is what the
 * engine is actually handed: `schedule-midi` flattens its device target into
 * the command's own fields.
 */
function scheduledMidiTargets(): { trackId: string; deviceId: string }[] {
    return mocks.applyGraphCommands.mock.calls
        .flatMap(([input]) => (input.batch as NativeGraphWireBatch).commands)
        .flatMap((command) =>
            command.kind === 'schedule-midi' ? [{ trackId: command.trackId, deviceId: command.deviceId }] : []
        );
}

/**
 * The commands the whole-topology batch actually carried, in the wire shape.
 *
 * The wire shape rather than the contract's because a pedal is read here the
 * way the engine is handed it: `send-midi-control` flattens its device target
 * into the command's own fields.
 */
function topologyWireCommands(): NativeGraphWireBatch['commands'] {
    const batch = mocks.applyGraphCommands.mock.calls
        .map(([input]) => input.batch as NativeGraphWireBatch)
        .find((candidate) => candidate.replaceTopology === true);
    return batch?.commands ?? [];
}

/** How one batch built the strip for `trackId`, or `undefined` if it built none. */
function stripCreation(batch: AudioGraphCommandBatch | undefined, trackId: string) {
    return batch?.commands.find((command) => command.kind === 'create-track-strip' && command.trackId === trackId);
}

/** The instrument whose pedals the renderer has to press back onto a new body. */
const GRAND_BOULE_DEVICE: Device = {
    id: 'gb-1',
    name: 'Grand Boule',
    type: 'grand-boule',
    bypassed: false,
    parameterValues: {},
};

/** The damper, and the message that discharges the renderer's memory of it. */
const CC_SUSTAIN_PEDAL = 64;
const CC_RESET_ALL_CONTROLLERS = 121;

/** Every address a case here presses a pedal on. */
const PEDALLED_ADDRESSES = [
    { trackId: 'midi-1', deviceId: 'gb-1' },
    { trackId: 'midi-1', deviceId: 'gb-absent' },
] as const;

/**
 * Presses the damper with no session open, which is what leaves it remembered
 * and unsent — the state a session start finds the player's foot in.
 */
function pressRememberedDamper(address: (typeof PEDALLED_ADDRESSES)[number]): void {
    noteLiveMidiControl({ ...address, controller: CC_SUSTAIN_PEDAL, value: 127, channel: 0 });
}

/**
 * Forgets every pedal the cases here press. The latch is module state with no
 * reset of its own, and Reset All Controllers is the message that discharges
 * it — so one case's remembered foot cannot reach the next, where it would ride
 * a batch that case never asked for.
 */
function forgetPressedPedals(): void {
    for (const address of PEDALLED_ADDRESSES) {
        noteLiveMidiControl({ ...address, controller: CC_RESET_ALL_CONTROLLERS, value: 0, channel: 0 });
    }
}

/**
 * A Crumbs sampler, whose engine instance carries the device's own id.
 *
 * No `externalInstanceId`: the renderer creates the instance under the device
 * id, so that id is what the attach mirror holds and what the mapper splices by.
 */
function crumbsDevice(deviceId: string): Device {
    return {
        id: deviceId,
        name: 'Crumbs',
        type: 'builtin-crumbs',
        bypassed: false,
        parameterValues: {},
    };
}

/** A device the host has resolved to an external plugin instance. */
function externalPluginDevice(instanceId: string): Device {
    return {
        id: `device-${instanceId}`,
        name: `device-${instanceId}`,
        type: 'external-plugin',
        bypassed: false,
        parameterValues: {},
        externalPluginId: 'clap:com.example.reverb',
        externalInstanceId: instanceId,
    };
}

/**
 * A programme that gives `audio-1` something to play, which is what makes
 * `contributesAudio` a question about that strip's chain at all.
 */
const PLAYING_PROGRAMME = {
    playbacksByStripId: new Map([
        [
            'audio-1',
            [
                {
                    trackId: 'audio-1',
                    source: { sourceId: 'sample-1', buffer: MATERIAL },
                    startTime: 0,
                    sourceOffsetSeconds: 0,
                    durationSeconds: 1,
                    playbackRate: 1,
                    gain: 1,
                    fade: { microFadeSeconds: 0.005 },
                },
            ],
        ],
    ]),
    bakedStripIds: new Set<string>(),
    webVoicedStripIds: new Set<string>(),
    exclusions: [],
};

/**
 * PluginHost's real write, doubled: `markExternalPluginEngineAttached` records
 * the attachment in the parameter snapshot, and that snapshot is what the
 * producer reads. Without it the re-send would rebuild the same topology and
 * this file would be asserting a batch count rather than a binding.
 */
function attachReportedInstancesInStore(): void {
    mocks.markExternalPluginEngineAttached.mockImplementation(({ instanceId }) => {
        externalPluginParameterStore.update((state) => {
            const current = state ?? defaultExternalPluginParameterState;
            return {
                ...current,
                byInstanceId: {
                    ...current.byInstanceId,
                    [instanceId]: { engineAttached: true, parameters: [] },
                },
            };
        });
    });
}

const DETECTOR_INCARNATION = '12345678-1234-4234-8234-123456789abc:1';
const CLAP_DETECTOR_ROUTE = {
    id: 'detector-route',
    sourceTrackId: 'audio-1',
    targetTrackId: 'programme',
    targetDeviceId: 'detector-device',
    clapDetector: {
        pluginId: 'harness-fx-clap',
        descriptorId: 'com.sourdaw.harness-fx.detector',
        sourceChannel: 'right' as const,
        portId: 47,
    },
};
const VST3_DETECTOR_ROUTE = {
    id: 'vst3-detector-route',
    sourceTrackId: 'audio-1',
    targetTrackId: 'programme',
    targetDeviceId: 'vst3-detector-device',
    vst3Detector: {
        pluginId: 'harness-fx-vst3',
        descriptorId: '5D0AF0E54A7C4F1B9C3E2B617E0DF4B5',
        sourceChannel: 'right' as const,
        portName: 'Key B',
    },
};
const SAVED_DETECTOR_ROUTE_CHANGED = 'Saved CLAP detector route or attachment changed before playback';
const SAVED_VST3_DETECTOR_ROUTE_CHANGED = 'Saved VST3 detector route or attachment changed before playback';
const SAVED_DETECTOR_UNVERIFIED_FENCE = 'The stopped native graph or CLAP attachment could not be verified';

function prepareSavedDetectorFixture(
    instanceId: string,
    targetDeviceId: string,
    externalPluginId: string
) {
    const device = { ...externalPluginDevice(instanceId), id: targetDeviceId, externalPluginId };
    trackStore.set({
        tracks: [createTrack({ id: 'audio-1' }), createTrack({ id: 'programme', devices: [device] })],
        selectedTrackId: null,
        ghostClips: [],
    });
    const programme = PLAYING_PROGRAMME.playbacksByStripId.get('audio-1');
    if (!programme) {
        throw new Error('Expected scheduled audio for the detector fixture');
    }
    mocks.programmeOverride = {
        ...PLAYING_PROGRAMME,
        playbacksByStripId: new Map([
            ['audio-1', programme],
            ['programme', programme.map((clip) => ({ ...clip, trackId: 'programme' }))],
        ]),
    };
    const reports = [{ kind: 'track', id: 'programme', deviceIds: [device.id] }];
    return {
        first: { ...APPLIED, engineIncarnation: DETECTOR_INCARNATION, admittedBatch: 4 },
        rebound: { ...APPLIED, engineIncarnation: DETECTOR_INCARNATION, admittedBatch: 5, reports },
        connected: { ...APPLIED, engineIncarnation: DETECTOR_INCARNATION, admittedBatch: 6 },
        stopped: { ...rollingReading(0), playing: false, engineIncarnation: DETECTOR_INCARNATION, batchesApplied: 5 },
    };
}

function prepareSavedClapDetector(instanceId: string, externalPluginId = CLAP_DETECTOR_ROUTE.clapDetector.pluginId) {
    return prepareSavedDetectorFixture(instanceId, CLAP_DETECTOR_ROUTE.targetDeviceId, externalPluginId);
}

function prepareSavedVst3Detector(instanceId: string, externalPluginId = VST3_DETECTOR_ROUTE.vst3Detector.pluginId) {
    return prepareSavedDetectorFixture(instanceId, VST3_DETECTOR_ROUTE.targetDeviceId, externalPluginId);
}

function detectorCommands(): NativeGraphWireBatch['commands'] {
    return mocks.applyGraphCommands.mock.calls
        .flatMap(([input]) => (input.batch as NativeGraphWireBatch).commands)
        .filter((command) => command.kind === 'connect-clap-detector');
}

function vst3DetectorCommands(): NativeGraphWireBatch['commands'] {
    return mocks.applyGraphCommands.mock.calls
        .flatMap(([input]) => (input.batch as NativeGraphWireBatch).commands)
        .filter((command) => command.kind === 'connect-vst3-detector');
}

function detectorRolls(): NativeGraphWireBatch['commands'] {
    return mocks.applyGraphCommands.mock.calls
        .flatMap(([input]) => (input.batch as NativeGraphWireBatch).commands)
        .filter((command) => command.kind === 'set-transport' && command.playing);
}

beforeEach(async () => {
    fillAudioEngineToken(audioEngine as unknown as AudioEngine);
    configureAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
    disarmNativeLiveAutomationWriter();
    mocks.availability = { available: true, transport };
    mocks.onProbe.mockReset();
    mocks.onProgrammeRead.mockReset();
    mocks.onTopologyProjection.mockReset();
    mocks.applyGraphCommands.mockReset();
    mocks.applyGraphCommands.mockResolvedValue(APPLIED);
    mocks.setEngineTransportMaps.mockClear();
    mocks.contextSeconds = 0;
    mocks.mapsInstallSeconds = 0;
    mocks.startPlayheadFeed.mockClear();
    mocks.stopPlayheadFeed.mockClear();
    mocks.startLivenessWatch.mockClear();
    mocks.stopLivenessWatch.mockClear();
    mocks.topologyOverride = null;
    mocks.programmeOverride = null;
    mocks.midiNoteSeconds = [0];
    mocks.foldedAt = [];
    mocks.foldedEntries = [];
    mocks.hostedChase = [{ channel: 0, message: { kind: 'control-change', controller: 64, value: 127 } }];
    mocks.hostedChaseByTrackId.clear();
    mocks.warn.mockClear();
    mocks.markExternalPluginEngineAttached.mockReset();
    mocks.openedBackends = [];
    mocks.wireCalls = [];
    mocks.attachmentWatchAppliesBefore = [];
    mocks.carriedClaims = [];
    mocks.notifyUser.mockClear();
    webStrip.mockReset();
    mocks.setNativeCarriedTracks.mockReset();
    mocks.setNativeCarriedTracks.mockImplementation((trackIds) => {
        mocks.carriedClaims.push({
            ids: [...trackIds],
            appliesBefore: mocks.applyGraphCommands.mock.calls.length,
        });
    });
    // Attach state is process-wide store state, so a case inheriting the
    // previous one's would build strips against an engine that never took
    // those instances.
    externalPluginParameterStore.set(defaultExternalPluginParameterState);
    sidechainStore.set({ routes: [] });
    retractEveryCrumbsEngineAttachment();
    // The pool memo is module state and process-wide by design, so a case that
    // inherited the previous one's belief would see no registration at all.
    await nativeTimelineMaterialLeases.retire();
    nativeTimelineMaterialLeases.ownSnapshot('sample-1', MATERIAL);
    nativeLiveGraphSession.backend = null;
    nativeLiveGraphSession.orphanedBackend = null;
    nativeLiveGraphSession.audibleCarrier = false;
    nativeLiveGraphSession.programmeCarrier = false;
    nativeLiveGraphSession.compensationDelaysByStripId = new Map();
    nativeLiveGraphSession.auditionOwner = null;
    nativeLiveGraphSession.auditionRestorationOwner = null;
    nativeLiveGraphSession.auditionOutputSuppressed = false;
    nativeLiveGraphSession.auditionEpoch = 0;
    nativeLiveGraphSession.auditionInvalidation = null;
    nativeLiveGraphSession.monitorShadowed = true;
    nativeLiveGraphSession.rolling = false;
    nativeLiveGraphSession.loopRegion = null;
    nativeLiveGraphSession.loopEnabled = false;
    nativeLiveGraphSession.loopProjection = 'unqualified';
    nativeLiveGraphSession.loopFence = null;
    nativeLiveGraphSession.preparedLoopHold = false;
    // The notices dedupe against these, so a case inheriting the previous one's
    // text would assert silence the product does not actually produce.
    nativeLiveGraphSession.lastDeclineNotice = null;
    nativeLiveGraphSession.lastSilentPluginNotice = null;
    nativeLiveGraphSession.lastPartialHostedBusNotice = null;
    nativeLiveGraphSession.lastDeferredChainNotice = null;
    // The chain record is module state too, and a case inheriting the previous
    // one's would read a strip as built that this session never built.
    nativeLiveGraphSession.nativeChainByStripId = new Map();
    // The claimed set is module state as well, and the tick path reads it to
    // decide who drives a device parameter — a case inheriting the previous
    // one's would silence an IPC write for a strip this session never claimed.
    nativeLiveGraphSession.carriedStripIds = new Set();
    nativeLiveGraphSession.downstreamStripIds = new Set();
    nativeLiveGraphSession.inputMonitorTrackIds = [];
    vi.mocked(readSettledDefaultMonitorTrackIds).mockReturnValue([]);
    nativeLiveGraphSession.pending = Promise.resolve();
    nativeLiveGraphSession.livenessWatch = null;
    // The fader's position is module state too, and every batch below states
    // it, so a case inheriting the previous one's would open a session at a
    // level no gesture in it ever set.
    masterGainState.gain = 0.8;
    // The start and the maps update arm the real writer, and its pass is what
    // the arm-wiring cases below read — so it is reset with the session's own.
    nativeLiveAutomationWriter.epoch += 1;
    nativeLiveAutomationWriter.inFlightEpoch = null;
    nativeLiveAutomationWriter.pass = null;
    nativeLiveAutomationWriter.reportedExclusions = null;
    nativeEnginePlayheadFeed.reading = null;
    // The roll arms the real note writer, whose pass and note-edit
    // subscriptions are module state like the automation writer's.
    disarmNativeLiveMidiWriter();
    // The clock is module state the composition root owns, and a case that
    // needs a real programme installs its own; left standing, the next case
    // would read a programme no gesture in it asked for.
    offlinePpqEndpointProjectorState.project = null;
    offlinePpqEndpointProjectorState.resolveTempoAtBeat = null;
    // The remembered foot is module state as well, and it rides the topology
    // batch — so a case inheriting the previous one's would read a controller
    // no gesture in it ever sent.
    forgetPressedPedals();
    trackStore.set({ tracks: [createTrack({ id: 'audio-1' })], selectedTrackId: null, ghostClips: [] });
});

afterEach(() => {
    transportStore.set(defaultTransportState);
    recordingStartStore.set(false);
    restoreClapAuxReturnFromProject(null);
    resetClapAuxReturnWitnesses();
    nativeClapAuxReturnStatusStore.set({});
    disarmNativeLiveAutomationWriter();
    trackStore.set(null);
    disarmNativeLiveMidiWriter();
    offlinePpqEndpointProjectorState.project = null;
    offlinePpqEndpointProjectorState.resolveTempoAtBeat = null;
});

function prepareClapAuxReturn(witness: boolean) {
    attachReportedInstancesInStore();
    mocks.programmeOverride = PLAYING_PROGRAMME;
    const device = externalPluginDevice('i1');
    trackStore.set({
        tracks: [createTrack({ id: 'audio-1', devices: [device] }), createTrack({ id: 'return', kind: 'bus' })],
        selectedTrackId: null,
        ghostClips: [],
    });
    const route = {
        sourceTrackId: 'audio-1',
        deviceId: device.id,
        busId: 'return',
        direction: 'output',
        pluginId: 'clap:com.example.reverb',
        portId: 12,
    } as const;
    restoreClapAuxReturnFromProject(route);
    if (witness) {
        rememberClapAuxReturnWitness(route, { instanceId: 'i1', layoutWitness: '57', name: 'Return A' });
    }
    const engineIncarnation = '12345678-1234-4234-8234-123456789abc:1';
    const parked = { ...rollingReading(0), playing: false, engineIncarnation };
    mocks.applyGraphCommands
        .mockResolvedValueOnce({
            ...APPLIED,
            attachedPlugins: [{ instanceId: 'i1' }],
            engineIncarnation,
            admittedBatch: 4,
        })
        .mockResolvedValueOnce({
            ...APPLIED,
            engineIncarnation,
            admittedBatch: 5,
            reports: [{ kind: 'track', id: 'audio-1', deviceIds: [device.id] }],
        });
    return { device, route, parked, engineIncarnation };
}

describe('startNativeLiveGraphSession', () => {
    it.each([
        { readiness: 'ready', reason: null },
        { readiness: undefined, reason: 'The native return did not settle while stopped.' },
        {
            readiness: 'needs-latency-alignment',
            reason: 'This return needs latency alignment at the instrument or receiving Bus.',
        },
        {
            readiness: 'activation-invalidated',
            reason: 'The CLAP instrument restarted or changed its output layout. Select an available output while stopped.',
        },
    ] as const)(
        'settles a native auxiliary return after plugin rebinding and before Play with readiness $readiness',
        async ({ readiness, reason }) => {
            const { device, parked, engineIncarnation } = prepareClapAuxReturn(true);
            mocks.applyGraphCommands.mockResolvedValueOnce({ ...APPLIED, engineIncarnation, admittedBatch: 6 });
            vi.mocked(getEngineTransportPosition)
                .mockResolvedValueOnce({ ...parked, batchesApplied: 5 })
                .mockResolvedValueOnce({
                    ...parked,
                    batchesApplied: 6,
                    clapAuxReturnReadiness: readiness === undefined ? undefined : { return: readiness },
                });

            const result = await startHeldSession({
                positionSeconds: 0,
                transportMaps: FLAT_MAPS,
                sampleRate: SAMPLE_RATE,
            });

            expect(result.outcome).toBe('started');
            expect(topologyBatches()).toHaveLength(2);
            const [first, rebound, connection, next] = appliedBatches();
            expect(first?.replaceTopology).toBe(true);
            expect(rebound?.replaceTopology).toBe(true);
            expect(connection?.commands).toEqual([
                {
                    kind: 'connect-clap-aux-return',
                    sourceTrackId: 'audio-1',
                    busId: 'return',
                    source: { deviceId: device.id, instanceId: 'i1', portId: 12, layoutWitness: '57' },
                },
            ]);
            const disconnect = next?.commands.find((command) => command.kind === 'disconnect-clap-aux-return');
            expect(disconnect).toEqual(
                reason ? { kind: 'disconnect-clap-aux-return', busId: 'return', engineIncarnation } : undefined
            );
            expect(nativeClapAuxReturnStatusStore.value?.return?.reason).toBe(reason);
            expect(appliedBatches().at(-1)?.commands).toContainEqual({
                kind: 'set-transport',
                playing: true,
                positionSeconds: 0,
                locate: false,
            });
            expect(nativeClapAuxReturnStatusStore.value?.return?.active).toBe(readiness === 'ready');
        }
    );

    it('keeps a saved but unselected return disconnected while ordinary playback starts', async () => {
        const { route } = prepareClapAuxReturn(false);

        const result = await startHeldSession({
            positionSeconds: 0,
            transportMaps: FLAT_MAPS,
            sampleRate: SAMPLE_RATE,
        });

        expect(result.outcome).toBe('started');
        expect(appliedBatches().flatMap((batch) => batch.commands.map((command) => command.kind))).not.toContain(
            'connect-clap-aux-return'
        );
        expect(nativeClapAuxReturnStatusStore.value?.return).toMatchObject({
            route,
            active: false,
            reason: 'Select the auxiliary output on the currently loaded CLAP instrument.',
        });
    });

    it('does not send a return connection when rebound topology belongs to a different engine from the poll', async () => {
        const { route, parked } = prepareClapAuxReturn(true);
        vi.mocked(getEngineTransportPosition).mockResolvedValueOnce({
            ...parked,
            engineIncarnation: '12345678-1234-4234-8234-123456789abc:2',
            batchesApplied: 5,
        });

        const result = await startHeldSession({
            positionSeconds: 0,
            transportMaps: FLAT_MAPS,
            sampleRate: SAMPLE_RATE,
        });

        expect(result.outcome).toBe('started');
        expect(appliedBatches().flatMap((batch) => batch.commands.map((command) => command.kind))).not.toContain(
            'connect-clap-aux-return'
        );
        expect(nativeClapAuxReturnStatusStore.value?.return).toMatchObject({
            route,
            active: false,
            reason: 'The native graph did not settle while stopped.',
        });
    });

    it('surfaces a refused return connection and still admits ordinary Play', async () => {
        const { route, parked } = prepareClapAuxReturn(true);
        mocks.applyGraphCommands.mockResolvedValueOnce({
            acceptance: 'rejected',
            application: 'not-applied',
            reason: 'The auxiliary return would create a routing cycle.',
        });
        vi.mocked(getEngineTransportPosition).mockResolvedValueOnce({ ...parked, batchesApplied: 5 });

        const result = await startHeldSession({
            positionSeconds: 0,
            transportMaps: FLAT_MAPS,
            sampleRate: SAMPLE_RATE,
        });

        expect(result.outcome).toBe('started');
        expect(appliedBatches()[2]?.commands).toEqual([expect.objectContaining({ kind: 'connect-clap-aux-return' })]);
        expect(appliedBatches().at(-1)?.commands).toContainEqual(
            expect.objectContaining({ kind: 'set-transport', playing: true })
        );
        expect(nativeClapAuxReturnStatusStore.value?.return).toMatchObject({
            route,
            active: false,
            reason: 'The auxiliary return would create a routing cycle.',
        });
    });

    it('refuses the ordinary Record gesture while the live disconnect is in native IPC', async () => {
        const { route, parked, engineIncarnation } = prepareClapAuxReturn(true);
        mocks.applyGraphCommands.mockResolvedValueOnce({ ...APPLIED, engineIncarnation, admittedBatch: 6 });
        vi.mocked(getEngineTransportPosition)
            .mockResolvedValueOnce({ ...parked, batchesApplied: 5 })
            .mockResolvedValueOnce({ ...parked, batchesApplied: 6, clapAuxReturnReadiness: { return: 'ready' } });
        expect(
            (await startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE })).outcome
        ).toBe('started');
        transportStore.set({ ...defaultTransportState, isPlaying: true });
        trackStore.update(
            (current) =>
                current && {
                    ...current,
                    tracks: [...current.tracks, createTrack({ id: 'take', kind: 'midi', armed: true })],
                }
        );
        const status = nativeClapAuxReturnStatusStore.value?.return;
        const remove = status && captureLiveClapAuxReturnRemoval(route, status);
        if (!remove) {
            throw new Error('The fixture must admit the selected return');
        }
        const ipc = Promise.withResolvers<unknown>();
        mocks.applyGraphCommands.mockReturnValueOnce(ipc.promise);
        const disconnect = remove(
            () => true,
            () => null
        );
        try {
            await vi.waitFor(() =>
                expect(appliedBatches().at(-1)?.commands).toEqual([
                    { kind: 'disconnect-live-clap-aux-return', busId: 'return', engineIncarnation, connectedBatch: 6 },
                ])
            );
            toggleRecording();
            expect(mocks.notifyUser).toHaveBeenCalledWith(expect.stringContaining('CLAP return disconnect'), 'warning');
            expect(transportStore.value?.isRecording).toBe(false);
            expect(recordingStartStore.value).toBe(false);
            expect(trackStore.value?.tracks.find((track) => track.id === 'take')?.clips).toEqual([]);
        } finally {
            ipc.resolve({ acceptance: 'rejected', application: 'not-applied', reason: 'test queue refusal' });
            await disconnect;
        }
        expect(readNativeClapAuxReturnRecordingRefusal()).toBeNull();
    });

    it('retries a definite refusal and waits for a complete callback absence before allowing a save', async () => {
        const { route, parked, engineIncarnation } = prepareClapAuxReturn(true);
        mocks.applyGraphCommands.mockResolvedValueOnce({ ...APPLIED, engineIncarnation, admittedBatch: 6 });
        const poll = vi.mocked(getEngineTransportPosition);
        poll.mockResolvedValueOnce({ ...parked, batchesApplied: 5 }).mockResolvedValueOnce({
            ...parked,
            batchesApplied: 7,
            clapAuxReturnReadiness: { return: 'ready' },
        });
        expect(
            (
                await startHeldSession({
                    positionSeconds: 0,
                    transportMaps: FLAT_MAPS,
                    sampleRate: SAMPLE_RATE,
                })
            ).outcome
        ).toBe('started');
        transportStore.set({ ...defaultTransportState, isPlaying: true });
        const status = nativeClapAuxReturnStatusStore.value?.return;
        const remove = status && captureLiveClapAuxReturnRemoval(route, status);
        if (!status || !remove) {
            throw new Error('The fixture must admit the selected return');
        }
        const projectCurrent = () => true;
        const projectAllowed = () => null;
        const pendingBatchCount = appliedBatches().length;
        await expect(
            remove(projectCurrent, () => {
                transportStore.set({ ...defaultTransportState, isPlaying: true, punchInEnabled: true });
                return null;
            })
        ).resolves.toMatchObject({ outcome: 'refused' });
        expect(appliedBatches()).toHaveLength(pendingBatchCount);
        expect(captureLiveClapAuxReturnRemoval(route, status)).toBeNull();
        transportStore.set({ ...defaultTransportState, isPlaying: true });

        await expect(
            remove(projectCurrent, () => {
                recordingStartStore.set(true);
                return null;
            })
        ).resolves.toMatchObject({ outcome: 'refused' });
        expect(appliedBatches()).toHaveLength(pendingBatchCount);
        recordingStartStore.set(false);

        mocks.applyGraphCommands.mockResolvedValueOnce({
            acceptance: 'rejected',
            application: 'not-applied',
            reason: 'native queue is busy',
        });
        await expect(remove(projectCurrent, projectAllowed)).resolves.toEqual({
            outcome: 'refused',
            reason: 'native queue is busy',
        });
        expect(nativeClapAuxReturnStatusStore.value?.return).toBe(status);

        mocks.applyGraphCommands.mockResolvedValueOnce({ ...APPLIED, engineIncarnation, admittedBatch: 9 });
        const acknowledged = Promise.withResolvers<EngineTransportPosition>();
        poll.mockResolvedValueOnce({ ...parked, playing: true, batchesApplied: 9 }).mockReturnValueOnce(
            acknowledged.promise
        );
        const priorPolls = poll.mock.calls.length;
        const retry = remove(projectCurrent, projectAllowed);
        await vi.waitFor(() => expect(poll.mock.calls.length).toBe(priorPolls + 2));
        expect(nativeClapAuxReturnStatusStore.value?.return).toBe(status);
        expect(readNativeClapAuxReturnRecordingRefusal()).toContain('in progress');
        expect(appliedBatches().at(-1)?.commands).toEqual([
            {
                kind: 'disconnect-live-clap-aux-return',
                busId: 'return',
                engineIncarnation,
                connectedBatch: 6,
            },
        ]);
        acknowledged.resolve({
            ...parked,
            playing: true,
            batchesApplied: 9,
            clapAuxReturnReadinessComplete: true,
        });
        const result = await retry;
        if (result.outcome !== 'disconnected') {
            throw new Error(result.reason);
        }
        expect(result.receipt.isCurrent()).toBe(true);
        expect(readNativeClapAuxReturnRecordingRefusal()).toBeNull();
        expect(nativeClapAuxReturnStatusStore.value?.return).toMatchObject({ disconnectState: 'saving' });
        result.receipt.saved();
        expect(nativeClapAuxReturnStatusStore.value?.return).toBeUndefined();
    });

    it('keeps Record excluded after lost IPC until an ordered Stop reaches the callback', async () => {
        const { route, parked, engineIncarnation } = prepareClapAuxReturn(true);
        mocks.applyGraphCommands.mockResolvedValueOnce({ ...APPLIED, engineIncarnation, admittedBatch: 6 });
        vi.mocked(getEngineTransportPosition)
            .mockResolvedValueOnce({ ...parked, batchesApplied: 5 })
            .mockResolvedValueOnce({ ...parked, batchesApplied: 6, clapAuxReturnReadiness: { return: 'ready' } });
        expect(
            (
                await startHeldSession({
                    positionSeconds: 0,
                    transportMaps: FLAT_MAPS,
                    sampleRate: SAMPLE_RATE,
                })
            ).outcome
        ).toBe('started');
        transportStore.set({ ...defaultTransportState, isPlaying: true });
        const status = nativeClapAuxReturnStatusStore.value?.return;
        const remove = status && captureLiveClapAuxReturnRemoval(route, status);
        if (!remove) {
            throw new Error('The fixture must admit the selected return');
        }
        mocks.applyGraphCommands.mockRejectedValueOnce(new Error('IPC closed'));
        await expect(
            remove(
                () => true,
                () => null
            )
        ).resolves.toMatchObject({
            outcome: 'refused',
            reason: expect.stringContaining('Stop, then play again'),
        });
        expect(nativeClapAuxReturnStatusStore.value?.return).toMatchObject({
            active: false,
            disconnectState: 'reconcile',
            route,
            reason: expect.stringContaining('could not be confirmed'),
        });
        expect(readNativeClapAuxReturnRecordingRefusal()).toContain('Stop playback');
        transportStore.set(defaultTransportState);
        toggleRecording();
        expect(mocks.notifyUser).toHaveBeenCalledWith(expect.stringContaining('Stop playback'), 'warning');

        mocks.applyGraphCommands.mockResolvedValueOnce({
            acceptance: 'rejected',
            application: 'not-applied',
            reason: 'Stop refused',
        });
        await expect(stopNativeLiveGraphSession({ positionSeconds: 0 })).resolves.toMatchObject({
            outcome: 'declined',
        });
        expect(readNativeClapAuxReturnRecordingRefusal()).toContain('Stop playback');

        mocks.applyGraphCommands.mockResolvedValueOnce({ ...APPLIED, engineIncarnation, admittedBatch: 10 });
        const stopReceipt = Promise.withResolvers<EngineTransportPosition>();
        vi.mocked(getEngineTransportPosition).mockReturnValueOnce(stopReceipt.promise);
        const priorPolls = vi.mocked(getEngineTransportPosition).mock.calls.length;
        const stop = stopNativeLiveGraphSession({ positionSeconds: 0 });
        await vi.waitFor(() => expect(getEngineTransportPosition).toHaveBeenCalledTimes(priorPolls + 1));
        expect(readNativeClapAuxReturnRecordingRefusal()).toContain('Stop playback');
        stopReceipt.resolve({ ...parked, batchesApplied: 10 });
        await expect(stop).resolves.toEqual({ outcome: 'stopped' });
        expect(readNativeClapAuxReturnRecordingRefusal()).toBeNull();
    });

    it('releases the recording exclusion only after the replacement topology is witnessed', async () => {
        const wait = excludeRecordingForNativeClapAuxReturnRemoval();
        wait.markUnconfirmed();
        const engineIncarnation = '12345678-1234-4234-8234-123456789abc:1';
        const replacementReading = Promise.withResolvers<EngineTransportPosition>();
        mocks.applyGraphCommands.mockResolvedValueOnce({ ...APPLIED, engineIncarnation, admittedBatch: 10 });
        vi.mocked(getEngineTransportPosition).mockReturnValueOnce(replacementReading.promise);
        const priorPolls = vi.mocked(getEngineTransportPosition).mock.calls.length;
        const parked = { ...rollingReading(0), playing: false, batchesApplied: 10, engineIncarnation };

        const started = startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });
        try {
            await vi.waitFor(() => expect(getEngineTransportPosition).toHaveBeenCalledTimes(priorPolls + 1));
            expect(appliedBatches()[0]?.replaceTopology).toBe(true);
            expect(readNativeClapAuxReturnRecordingRefusal()).toContain('Stop playback');

            replacementReading.resolve(parked);
            await expect(started).resolves.toMatchObject({ outcome: 'started' });
            expect(readNativeClapAuxReturnRecordingRefusal()).toBeNull();
        } finally {
            replacementReading.resolve(parked);
            await Promise.allSettled([started]);
            wait.release();
        }
    });

    it('keeps an admitted return until a matching callback witnesses Stop, then clears it while parked', async () => {
        const { route, parked, engineIncarnation } = prepareClapAuxReturn(true);
        mocks.applyGraphCommands.mockResolvedValueOnce({ ...APPLIED, engineIncarnation, admittedBatch: 6 });
        vi.mocked(getEngineTransportPosition)
            .mockResolvedValueOnce({ ...parked, batchesApplied: 5 })
            .mockResolvedValueOnce({ ...parked, batchesApplied: 6, clapAuxReturnReadiness: { return: 'ready' } });
        const result = await startHeldSession({
            positionSeconds: 0,
            transportMaps: FLAT_MAPS,
            sampleRate: SAMPLE_RATE,
        });
        expect(result.outcome).toBe('started');
        expect(nativeClapAuxReturnStatusStore.value?.return).toMatchObject({ route, active: true });

        mocks.applyGraphCommands.mockResolvedValueOnce(APPLIED);
        await expect(stopNativeLiveGraphSession({ positionSeconds: 0 })).resolves.toEqual({
            outcome: 'declined',
            reason: 'The native transport stop was not witnessed',
        });
        const batchesBeforeClear = appliedBatches().length;
        await clearParkedNativeClapAuxReturn(route);
        expect(appliedBatches()).toHaveLength(batchesBeforeClear);
        expect(nativeClapAuxReturnStatusStore.value?.return).toMatchObject({ route, active: true });

        mocks.applyGraphCommands.mockResolvedValueOnce({ ...APPLIED, engineIncarnation, admittedBatch: 8 });
        vi.mocked(getEngineTransportPosition).mockResolvedValueOnce({ ...parked, batchesApplied: 8 });
        await expect(stopNativeLiveGraphSession({ positionSeconds: 0 })).resolves.toEqual({ outcome: 'stopped' });
        await clearParkedNativeClapAuxReturn(route);

        expect(appliedBatches().at(-1)?.commands).toEqual([
            { kind: 'disconnect-clap-aux-return', busId: 'return', engineIncarnation },
        ]);
        expect(nativeClapAuxReturnStatusStore.value).toEqual({});
    });

    it.each(['its own fence', 'the sibling fence'])(
        'detaches a return made stale during %s before rolling its valid sibling',
        async (pendingFence) => {
            const { device, route, parked, engineIncarnation } = prepareClapAuxReturn(true);
            const second = { ...route, portId: 81, busId: 'return-b' };
            trackStore.set({
                tracks: [
                    createTrack({ id: 'audio-1', devices: [device] }),
                    createTrack({ id: 'return', kind: 'bus' }),
                    createTrack({ id: second.busId, kind: 'bus' }),
                ],
                selectedTrackId: null,
                ghostClips: [],
            });
            restoreClapAuxReturnFromProject([route, second]);
            rememberClapAuxReturnWitness(second, { instanceId: 'i1', layoutWitness: '57', name: 'Return B' });

            const pendingPosition = Promise.withResolvers<EngineTransportPosition>();
            const fenceRead = Promise.withResolvers<void>();
            const poll = vi.mocked(getEngineTransportPosition).mockResolvedValueOnce({ ...parked, batchesApplied: 5 });
            mocks.applyGraphCommands
                .mockResolvedValueOnce({ ...APPLIED, engineIncarnation, admittedBatch: 6 })
                .mockResolvedValueOnce({ ...APPLIED, engineIncarnation, admittedBatch: 7 })
                .mockResolvedValueOnce({ ...APPLIED, engineIncarnation, admittedBatch: 8 });
            const firstReady = { ...parked, batchesApplied: 6, clapAuxReturnReadiness: { return: 'ready' as const } };
            if (pendingFence === 'the sibling fence') {
                poll.mockResolvedValueOnce(firstReady).mockResolvedValueOnce({ ...parked, batchesApplied: 6 });
            }
            poll.mockImplementationOnce(() => {
                fenceRead.resolve();
                return pendingPosition.promise;
            });
            if (pendingFence === 'its own fence') {
                poll.mockResolvedValueOnce({ ...parked, batchesApplied: 7 }).mockResolvedValueOnce({
                    ...parked,
                    batchesApplied: 8,
                    clapAuxReturnReadiness: { 'return-b': 'ready' },
                });
            }

            const start = startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });
            await fenceRead.promise;
            const firstWasAdmitted = nativeClapAuxReturnStatusStore.value?.return?.active ?? false;
            expect(firstWasAdmitted).toBe(pendingFence === 'the sibling fence');

            restoreClapAuxReturnFromProject(second);
            let resumed: EngineTransportPosition = firstReady;
            if (pendingFence === 'the sibling fence') {
                resumed = {
                    ...parked,
                    batchesApplied: 7,
                    clapAuxReturnReadiness: { return: 'ready', 'return-b': 'ready' },
                };
            }
            pendingPosition.resolve(resumed);

            await expect(start).resolves.toMatchObject({ outcome: 'started' });
            const commands = appliedBatches().flatMap((batch) => batch.commands);
            expect(commands.filter((command) => command.kind === 'disconnect-clap-aux-return')).toEqual([
                { kind: 'disconnect-clap-aux-return', busId: 'return', engineIncarnation },
            ]);
            const disconnect = commands.findIndex((command) => command.kind === 'disconnect-clap-aux-return');
            const secondConnect = commands.findIndex(
                (command) => command.kind === 'connect-clap-aux-return' && command.busId === 'return-b'
            );
            const roll = commands.findIndex((command) => command.kind === 'set-transport' && command.playing);
            expect(disconnect).toBeGreaterThan(-1);
            expect(secondConnect).toBeGreaterThan(-1);
            expect(disconnect < secondConnect).toBe(pendingFence === 'its own fence');
            expect(roll).toBeGreaterThan(Math.max(disconnect, secondConnect));
            expect(nativeClapAuxReturnStatusStore.value).toEqual({
                'return-b': expect.objectContaining({ route: second, active: true }),
            });
        }
    );

    it('declines in a browser build without sending the engine anything', async () => {
        mocks.availability = {
            available: false,
            reason: 'no desktop bridge (browser runtime)',
            runtime: 'browser',
        };

        const result = await startHeldSession({
            positionSeconds: 0,
            transportMaps: FLAT_MAPS,
            sampleRate: SAMPLE_RATE,
        });

        expect(result).toEqual({ outcome: 'declined', reason: 'no desktop bridge (browser runtime)' });
        expect(mocks.applyGraphCommands).not.toHaveBeenCalled();
    });

    it('rejects preparation failures unchanged and settles the synchronous pending count without opening a backend', async () => {
        const failure = new Error('programme snapshot failed');
        mocks.onProgrammeRead.mockImplementation(() => {
            throw failure;
        });
        const epoch = nativeLiveGraphSession.rearmEpoch;
        const pendingCount = nativeLiveGraphSession.startsPending;

        const pending = startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });

        expect(nativeLiveGraphSession.rearmEpoch).toBe(epoch + 1);
        expect(nativeLiveGraphSession.startsPending).toBe(pendingCount + 1);
        await expect(pending).rejects.toBe(failure);
        expect(nativeLiveGraphSession.startsPending).toBe(pendingCount);
        expect(mocks.openedBackends).toEqual([]);
        expect(mocks.applyGraphCommands).not.toHaveBeenCalled();
        expect(mocks.setEngineTransportMaps).not.toHaveBeenCalled();
        expect(mocks.carriedClaims).toEqual([]);
        expect(mocks.notifyUser).not.toHaveBeenCalled();
    });

    it('disposes only the newly prepared backend when its first projection fails before any claim or apply', async () => {
        await startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });
        const previous = nativeLiveGraphSession.backend;
        const chains = nativeLiveGraphSession.nativeChainByStripId;
        expect(previous).not.toBeNull();
        const failure = new Error('first topology projection failed');
        mocks.onTopologyProjection.mockImplementation(() => {
            throw failure;
        });
        mocks.applyGraphCommands.mockClear();
        mocks.setEngineTransportMaps.mockClear();
        mocks.carriedClaims = [];
        const epoch = nativeLiveGraphSession.rearmEpoch;
        const pendingCount = nativeLiveGraphSession.startsPending;

        const pending = startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });

        expect(nativeLiveGraphSession.rearmEpoch).toBe(epoch + 1);
        expect(nativeLiveGraphSession.startsPending).toBe(pendingCount + 1);
        await expect(pending).resolves.toEqual({ outcome: 'declined', reason: failure.message });
        expect(nativeLiveGraphSession.startsPending).toBe(pendingCount);
        expect(mocks.openedBackends).toEqual([{ disposed: false }, { disposed: true }]);
        expect(previous?.disposed).toBe(false);
        expect(nativeLiveGraphSession.backend).toBe(previous);
        expect(nativeLiveGraphSession.nativeChainByStripId).toBe(chains);
        expect(mocks.applyGraphCommands).not.toHaveBeenCalled();
        expect(mocks.setEngineTransportMaps).not.toHaveBeenCalled();
        expect(mocks.carriedClaims).toEqual([]);
        expect(mocks.notifyUser).toHaveBeenCalledExactlyOnceWith(
            'Native audio engine did not start: first topology projection failed. ' +
                'Playing through Web Audio; external plugins are silent until it starts.',
            'warning'
        );
    });

    // This batch is what starts the native engine, so it is also what takes over
    // every plugin instance loaded before there was one. Those instances were
    // reported to their devices as loaded but processing no audio, and this
    // result is the only correction that report ever gets.
    it('forwards every instance the engine start took over', async () => {
        mocks.applyGraphCommands.mockResolvedValueOnce({
            ...APPLIED,
            attachedPlugins: [{ instanceId: 'inst-1' }, { instanceId: 'inst-2' }],
        });

        await startHeldSession({
            positionSeconds: 0,
            transportMaps: FLAT_MAPS,
            sampleRate: SAMPLE_RATE,
        });

        expect(mocks.markExternalPluginEngineAttached.mock.calls).toEqual([
            [{ instanceId: 'inst-1' }],
            [{ instanceId: 'inst-2' }],
        ]);
    });

    // A batch takes only the instances it reserved command-ring slots for, so
    // one loaded while the topology was in flight is taken by the next batch —
    // within a start sequence, the roll. Read on the topology alone, that
    // instance runs natively and stays reported as degraded for the whole
    // session.
    it('forwards the instances the roll took, not only the topology’s', async () => {
        mocks.applyGraphCommands.mockResolvedValueOnce(APPLIED).mockResolvedValueOnce({
            ...APPLIED,
            attachedPlugins: [{ instanceId: 'inst-rolled' }],
        });

        await startHeldSession({
            positionSeconds: 0,
            transportMaps: FLAT_MAPS,
            sampleRate: SAMPLE_RATE,
        });

        expect(mocks.markExternalPluginEngineAttached.mock.calls).toEqual([[{ instanceId: 'inst-rolled' }]]);
    });

    // A batch's refused attach can be resolved natively before the batch even
    // answers, and that later attach is reported only on `plugins-attached`:
    // a session that subscribed after its first batch would miss it.
    it('asks for the plugins-attached subscription before its first topology batch', async () => {
        await startHeldSession({
            positionSeconds: 0,
            transportMaps: FLAT_MAPS,
            sampleRate: SAMPLE_RATE,
        });

        expect(mocks.applyGraphCommands).toHaveBeenCalled();
        expect(mocks.attachmentWatchAppliesBefore[0]).toBe(0);
    });

    it('splices a restored hosted effect before its saved Gain when activation finishes during the first roll', async () => {
        const activation = Promise.withResolvers<{ status: 'active'; attachment?: 'pending' }>();
        const plugin = externalPluginDevice('late-instance');
        const gain: Device = {
            id: 'saved-gain',
            name: 'Gain',
            type: 'builtin-gain',
            bypassed: false,
            parameterValues: { 'gain-level': -6 },
        };
        trackStore.set({
            tracks: [createTrack({ id: 'audio-1', devices: [plugin, gain] })],
            selectedTrackId: null,
            ghostClips: [],
        });
        mocks.programmeOverride = PLAYING_PROGRAMME;
        mocks.applyGraphCommands.mockImplementation(async ({ batch }) => {
            const wire = batch as NativeGraphWireBatch;
            if (wire.replaceTopology) {
                return { ...APPLIED, reports: [{ kind: 'track', id: 'audio-1', deviceIds: [gain.id] }] };
            }
            if (wire.commands.some((command) => command.kind === 'insert-device')) {
                return { ...APPLIED, reports: [{ kind: 'track', id: 'audio-1', deviceIds: [plugin.id, gain.id] }] };
            }
            return APPLIED;
        });
        const request = {
            positionSeconds: 0,
            transportMaps: FLAT_MAPS,
            sampleRate: SAMPLE_RATE,
            hostedEffectActivations: [{ instanceId: 'late-instance', activation: activation.promise }],
        };

        const started = await startHeldSession(request);
        expect(started.outcome).toBe('started');
        expect(nativeLiveGraphSession.rolling).toBe(true);
        expect(nativeLiveGraphSession.nativeChainByStripId.get('audio-1')).toEqual([gain.id]);
        expect(appliedBatches().at(-1)?.commands).toContainEqual({
            kind: 'set-transport',
            playing: true,
            positionSeconds: 0,
            locate: false,
        });

        // PluginHost publishes this snapshot before the activation receipt resolves.
        externalPluginParameterStore.set({
            byInstanceId: { 'late-instance': { engineAttached: true, parameters: [] } },
        });
        activation.resolve({ status: 'active' });

        await vi.waitFor(
            () => {
                expect(nativeLiveGraphSession.nativeChainByStripId.get('audio-1')).toEqual([plugin.id, gain.id]);
            },
            { timeout: 1000 }
        );
        const splice = appliedBatches().find((batch) =>
            batch.commands.some((command) => command.kind === 'insert-device')
        );
        expect(splice?.replaceTopology).toBeUndefined();
        expect(splice?.commands).toEqual([{ kind: 'insert-device', trackId: 'audio-1', device: plugin, index: 0 }]);
        expect(nativeLiveGraphSession.rolling).toBe(true);
        expect(topologyBatches()).toHaveLength(1);
    });

    it.each([
        { status: 'active' as const, attachment: 'pending' as const },
        { status: 'failed' as const, reason: 'load refused' },
    ])('does not splice a pending or failed activation while a successful sibling joins', async (outcome) => {
        const rejected = Promise.withResolvers<typeof outcome>();
        const accepted = Promise.withResolvers<{ status: 'active' }>();
        const first = externalPluginDevice('not-ready');
        const second = externalPluginDevice('ready');
        const gain: Device = {
            id: 'saved-gain',
            name: 'Gain',
            type: 'builtin-gain',
            bypassed: false,
            parameterValues: { 'gain-level': -6 },
        };
        trackStore.set({
            tracks: [createTrack({ id: 'audio-1', devices: [first, second, gain] })],
            selectedTrackId: null,
            ghostClips: [],
        });
        mocks.programmeOverride = PLAYING_PROGRAMME;
        mocks.applyGraphCommands.mockImplementation(async ({ batch }) => {
            const wire = batch as NativeGraphWireBatch;
            if (wire.replaceTopology) {
                return { ...APPLIED, reports: [{ kind: 'track', id: 'audio-1', deviceIds: [gain.id] }] };
            }
            if (wire.commands.some((command) => command.kind === 'insert-device')) {
                return { ...APPLIED, reports: [{ kind: 'track', id: 'audio-1', deviceIds: [second.id, gain.id] }] };
            }
            return APPLIED;
        });
        const request = {
            positionSeconds: 0,
            transportMaps: FLAT_MAPS,
            sampleRate: SAMPLE_RATE,
            hostedEffectActivations: [
                { instanceId: 'not-ready', activation: rejected.promise },
                { instanceId: 'ready', activation: accepted.promise },
            ],
        };
        expect((await startHeldSession(request)).outcome).toBe('started');
        externalPluginParameterStore.set({
            byInstanceId: {
                'not-ready': { engineAttached: true, parameters: [] },
                ready: { engineAttached: true, parameters: [] },
            },
        });
        rejected.resolve(outcome);
        accepted.resolve({ status: 'active' });
        await vi.waitFor(() =>
            expect(nativeLiveGraphSession.nativeChainByStripId.get('audio-1')).toEqual([second.id, gain.id])
        );
        const inserts = appliedBatches().flatMap((batch) =>
            batch.commands.filter((command) => command.kind === 'insert-device')
        );
        expect(inserts).toEqual([{ kind: 'insert-device', trackId: 'audio-1', device: second, index: 0 }]);
        expect(nativeLiveGraphSession.rolling).toBe(true);
    });

    it('does not splice a previous play after Stop and a successor starts', async () => {
        const old = Promise.withResolvers<{ status: 'active' }>();
        const current = Promise.withResolvers<{ status: 'active' }>();
        const oldDevice = externalPluginDevice('old');
        const newDevice = externalPluginDevice('new');
        const gain: Device = {
            id: 'saved-gain',
            name: 'Gain',
            type: 'builtin-gain',
            bypassed: false,
            parameterValues: { 'gain-level': -6 },
        };
        const setTrack = (devices: Device[]) =>
            trackStore.set({
                tracks: [createTrack({ id: 'audio-1', devices })],
                selectedTrackId: null,
                ghostClips: [],
            });
        setTrack([oldDevice, newDevice, gain]);
        mocks.programmeOverride = PLAYING_PROGRAMME;
        mocks.applyGraphCommands.mockImplementation(async ({ batch }) => {
            const wire = batch as NativeGraphWireBatch;
            if (wire.replaceTopology) {
                return { ...APPLIED, reports: [{ kind: 'track', id: 'audio-1', deviceIds: [gain.id] }] };
            }
            if (wire.commands.some((command) => command.kind === 'insert-device')) {
                return { ...APPLIED, reports: [{ kind: 'track', id: 'audio-1', deviceIds: [newDevice.id, gain.id] }] };
            }
            return APPLIED;
        });
        const base = { positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE };
        const oldRequest = { ...base, hostedEffectActivations: [{ instanceId: 'old', activation: old.promise }] };
        const newRequest = { ...base, hostedEffectActivations: [{ instanceId: 'new', activation: current.promise }] };
        await startHeldSession(oldRequest);
        await stopNativeLiveGraphSession({ positionSeconds: 0 });
        await startHeldSession(newRequest);
        externalPluginParameterStore.set({
            byInstanceId: {
                old: { engineAttached: true, parameters: [] },
                new: { engineAttached: true, parameters: [] },
            },
        });
        old.resolve({ status: 'active' });
        current.resolve({ status: 'active' });
        await vi.waitFor(() =>
            expect(nativeLiveGraphSession.nativeChainByStripId.get('audio-1')).toEqual([newDevice.id, gain.id])
        );
        const inserts = appliedBatches().flatMap((batch) =>
            batch.commands.filter((command) => command.kind === 'insert-device')
        );
        expect(inserts).toEqual([{ kind: 'insert-device', trackId: 'audio-1', device: newDevice, index: 0 }]);
        expect(nativeLiveGraphSession.rolling).toBe(true);
    });

    it('does not splice an outgoing project activation into an equivalent replacement root', async () => {
        const activation = Promise.withResolvers<{ status: 'active' }>();
        const plugin = externalPluginDevice('same-instance');
        const gain: Device = {
            id: 'saved-gain',
            name: 'Gain',
            type: 'builtin-gain',
            bypassed: false,
            parameterValues: { 'gain-level': -6 },
        };
        const track = createTrack({ id: 'audio-1', devices: [plugin, gain] });
        trackStore.set({ tracks: [track], selectedTrackId: null, ghostClips: [] });
        mocks.programmeOverride = PLAYING_PROGRAMME;
        mocks.applyGraphCommands.mockImplementation(async ({ batch }) => {
            const wire = batch as NativeGraphWireBatch;
            if (wire.replaceTopology) {
                return { ...APPLIED, reports: [{ kind: 'track', id: 'audio-1', deviceIds: [gain.id] }] };
            }
            return APPLIED;
        });
        let root = 'outgoing';
        const isCurrent = vi.fn(() => root === 'outgoing');
        const request = {
            positionSeconds: 0,
            transportMaps: FLAT_MAPS,
            sampleRate: SAMPLE_RATE,
            recordingOwner: { identity: 'outgoing', isCurrent },
            hostedEffectActivations: [{ instanceId: 'same-instance', activation: activation.promise }],
        };
        expect((await startHeldSession(request)).outcome).toBe('started');
        const epoch = nativeLiveGraphSession.rearmEpoch;
        const backend = nativeLiveGraphSession.backend;
        expect(nativeLiveGraphSession.nativeChainByStripId.get('audio-1')).toEqual([gain.id]);
        isCurrent.mockClear();

        // A replacement may retain every saved id, so only root authority changes.
        root = 'replacement';
        trackStore.set({ tracks: [structuredClone(track)], selectedTrackId: null, ghostClips: [] });
        externalPluginParameterStore.set({
            byInstanceId: { 'same-instance': { engineAttached: true, parameters: [] } },
        });
        activation.resolve({ status: 'active' });
        await vi.waitFor(() => expect(isCurrent).toHaveBeenCalled());

        expect(nativeLiveGraphSession.rearmEpoch).toBe(epoch);
        expect(nativeLiveGraphSession.backend).toBe(backend);
        expect(nativeLiveGraphSession.rolling).toBe(true);
        expect(nativeLiveGraphSession.nativeChainByStripId.get('audio-1')).toEqual([gain.id]);
        expect(
            appliedBatches()
                .flatMap((batch) => batch.commands)
                .filter((command) => command.kind === 'insert-device')
        ).toEqual([]);
    });

    it('corrects nothing when the start attached no instances', async () => {
        await startHeldSession({
            positionSeconds: 0,
            transportMaps: FLAT_MAPS,
            sampleRate: SAMPLE_RATE,
        });

        expect(mocks.markExternalPluginEngineAttached).not.toHaveBeenCalled();
    });

    // `apply_graph_commands` captures its plugin lookup before mapping and
    // attaches dormant instances behind the fence, so the batch that attaches an
    // instance is mapped while the engine does not yet hold it: read once, the
    // first play after loading a plugin renders the strip without it.
    it('sends the topology again, bound to the instances the first batch attached', async () => {
        attachReportedInstancesInStore();
        mocks.programmeOverride = PLAYING_PROGRAMME;
        trackStore.set({
            tracks: [createTrack({ id: 'audio-1', devices: [externalPluginDevice('i1')] })],
            selectedTrackId: null,
            ghostClips: [],
        });
        const boundReports = [{ kind: 'track' as const, id: 'audio-1', deviceIds: ['device-i1'] }];
        mocks.applyGraphCommands
            .mockResolvedValueOnce({
                ...APPLIED,
                attachedPlugins: [{ instanceId: 'i1' }],
            })
            .mockResolvedValueOnce({ ...APPLIED, runtimeRevision: 2, reports: boundReports });

        const result = await startHeldSession({
            positionSeconds: 0,
            transportMaps: FLAT_MAPS,
            sampleRate: SAMPLE_RATE,
        });

        const [first, second] = topologyBatches();
        expect(topologyBatches()).toHaveLength(2);
        // The first batch could not have a body for an instance the engine was
        // not yet holding; the second is built against the attach state that
        // batch's own report created.
        expect(stripCreation(first, 'audio-1')).toMatchObject({ contributesAudio: false });
        expect(stripCreation(second, 'audio-1')).toMatchObject({ contributesAudio: true });
        // Both go out parked, ahead of the roll: `replaceTopology` tears every
        // strip down inside one fence, which a rolling engine would be heard
        // doing.
        expect(appliedBatches()[2]?.commands).toEqual([
            { kind: 'set-transport', playing: true, positionSeconds: 0, locate: false },
        ]);
        // The second batch replaced every strip the first built, so its reports
        // are the only ones describing the graph the engine now holds.
        expect(result).toEqual({ outcome: 'started', runtimeRevision: 2, reports: boundReports });
    });

    it('binds saved CLAP channel and declared port after the resettled attachment topology reaches a stopped callback', async () => {
        sidechainStore.set({ routes: [], clapDetectorRoute: CLAP_DETECTOR_ROUTE });
        const instanceId = 'clap-fresh-runtime';
        const fixture = prepareSavedClapDetector(instanceId);
        attachReportedInstancesInStore();
        const callback = Promise.withResolvers<EngineTransportPosition>();
        const readStoppedCallback = vi.fn(() => callback.promise);
        vi.mocked(getEngineTransportPosition)
            .mockResolvedValueOnce({ ...fixture.stopped, batchesApplied: 4 })
            .mockImplementationOnce(readStoppedCallback);
        mocks.applyGraphCommands
            .mockResolvedValueOnce({ ...fixture.first, attachedPlugins: [{ instanceId }] })
            .mockResolvedValueOnce(fixture.rebound)
            .mockResolvedValueOnce(fixture.connected);

        const start = startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });
        try {
            await vi.waitFor(() => expect(readStoppedCallback).toHaveBeenCalledOnce());
            expect(topologyBatches()).toHaveLength(2);
            expect(detectorCommands()).toEqual([]);
            expect(detectorRolls()).toEqual([]);
            expect(nativeClapDetectorStatusStore.value).toMatchObject({ state: 'waiting' });
        } finally {
            callback.resolve(fixture.stopped);
            await start;
        }
        expect(await start).toMatchObject({ outcome: 'started' });
        expect(detectorCommands()).toEqual([
            {
                kind: 'connect-clap-detector',
                sourceStripId: 'audio-1',
                sourceChannel: 'right',
                target: {
                    deviceId: 'detector-device',
                    instanceId: 'clap-fresh-runtime',
                    engineIncarnation: DETECTOR_INCARNATION,
                    portId: 47,
                    projectEndpoint: {
                        trackId: 'programme',
                        descriptorId: CLAP_DETECTOR_ROUTE.clapDetector.descriptorId,
                        stoppedFence: 5,
                    },
                },
            },
        ]);
        expect(detectorRolls()).toHaveLength(1);
        expect(mocks.applyGraphCommands.mock.calls[2]?.[0]).toMatchObject({ batch: { commands: detectorCommands() } });
        expect(mocks.applyGraphCommands.mock.calls[3]?.[0]).toMatchObject({ batch: { commands: detectorRolls() } });
        expect(nativeClapDetectorStatusStore.value).toEqual({ routeId: CLAP_DETECTOR_ROUTE.id, state: 'connected' });
    });

    it('retains saved CLAP intent through missing, changed and refused endpoints before a compatible replacement', async () => {
        sidechainStore.set({ routes: [], clapDetectorRoute: CLAP_DETECTOR_ROUTE });
        const start = () => startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });
        const missing = prepareSavedClapDetector('clap-missing');
        mocks.applyGraphCommands.mockResolvedValueOnce(missing.first);
        expect(await start()).toMatchObject({ outcome: 'started' });
        expect(nativeClapDetectorStatusStore.value).toMatchObject({ state: 'unavailable' });
        expect(detectorCommands()).toEqual([]);

        const wrongId = 'clap-wrong-plugin';
        const wrong = prepareSavedClapDetector(wrongId, 'another.clap.effect');
        attachReportedInstancesInStore();
        mocks.applyGraphCommands
            .mockResolvedValueOnce({ ...wrong.first, attachedPlugins: [{ instanceId: wrongId }] })
            .mockResolvedValueOnce(wrong.rebound);
        expect(await start()).toMatchObject({ outcome: 'started' });
        expect(nativeClapDetectorStatusStore.value).toMatchObject({ state: 'unavailable' });
        expect(detectorCommands()).toEqual([]);

        const recoveredId = 'clap-recovered-runtime';
        const recovered = prepareSavedClapDetector(recoveredId);
        mocks.applyGraphCommands
            .mockResolvedValueOnce({ ...recovered.first, attachedPlugins: [{ instanceId: recoveredId }] })
            .mockResolvedValueOnce(recovered.rebound)
            .mockResolvedValueOnce({
                acceptance: 'rejected',
                application: 'not-applied',
                reason: 'Hosted detector needs a unique mono auxiliary input on a stereo effect',
            });
        vi.mocked(getEngineTransportPosition).mockResolvedValueOnce(recovered.stopped);
        expect(await start()).toMatchObject({ outcome: 'started' });
        expect(nativeClapDetectorStatusStore.value).toMatchObject({ state: 'refused' });
        expect(sidechainStore.value?.clapDetectorRoute).toEqual(CLAP_DETECTOR_ROUTE);
        expect(detectorRolls()).toHaveLength(3);

        mocks.applyGraphCommands.mockResolvedValueOnce(recovered.rebound).mockResolvedValueOnce(recovered.connected);
        vi.mocked(getEngineTransportPosition).mockResolvedValueOnce(recovered.stopped);
        expect(await start()).toMatchObject({ outcome: 'started' });
        expect(detectorCommands().at(-1)).toMatchObject({
            sourceChannel: 'right',
            target: { instanceId: recoveredId, portId: 47 },
        });
        expect(nativeClapDetectorStatusStore.value).toMatchObject({ state: 'connected' });
        expect(sidechainStore.value?.clapDetectorRoute).toEqual(CLAP_DETECTOR_ROUTE);
    });

    it('retires a stopped detector reply if the same saved route was removed and restored in flight', async () => {
        sidechainStore.set({ routes: [], clapDetectorRoute: CLAP_DETECTOR_ROUTE });
        const instanceId = 'clap-undo-redo';
        const fixture = prepareSavedClapDetector(instanceId);
        attachReportedInstancesInStore();
        vi.mocked(getEngineTransportPosition).mockResolvedValueOnce(fixture.stopped);
        const connect = Promise.withResolvers<unknown>();
        mocks.applyGraphCommands
            .mockResolvedValueOnce({ ...fixture.first, attachedPlugins: [{ instanceId }] })
            .mockResolvedValueOnce(fixture.rebound)
            .mockReturnValueOnce(connect.promise);

        const start = startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });
        try {
            await vi.waitFor(() => expect(detectorCommands()).toHaveLength(1));
            sidechainStore.set({ routes: [] });
            sidechainStore.set({ routes: [], clapDetectorRoute: structuredClone(CLAP_DETECTOR_ROUTE) });
        } finally {
            connect.resolve(fixture.connected);
            await start;
        }
        expect(await start).toMatchObject({ outcome: 'declined' });
        expect(detectorRolls()).toEqual([]);
        expect(nativeLiveGraphSession.backend).toBeNull();
        expect(nativeClapDetectorStatusStore.value).toBeNull();
        expect(sidechainStore.value?.clapDetectorRoute).toEqual(CLAP_DETECTOR_ROUTE);
        expect(await repositionNativeLiveGraphSession({ positionSeconds: 0 })).toMatchObject({ outcome: 'declined' });
        expect(detectorRolls()).toEqual([]);
    });

    it('declines a saved detector start when its route changes before the detector stage', async () => {
        sidechainStore.set({ routes: [], clapDetectorRoute: CLAP_DETECTOR_ROUTE });
        const instanceId = 'clap-detector-route-race';
        const fixture = prepareSavedClapDetector(instanceId);
        attachReportedInstancesInStore();
        const resend = Promise.withResolvers<unknown>();
        mocks.applyGraphCommands
            .mockResolvedValueOnce({ ...fixture.first, attachedPlugins: [{ instanceId }] })
            .mockReturnValueOnce(resend.promise);

        const start = startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });
        try {
            await vi.waitFor(() => expect(mocks.applyGraphCommands).toHaveBeenCalledTimes(2));
            sidechainStore.set({ routes: [] });
            sidechainStore.set({ routes: [], clapDetectorRoute: structuredClone(CLAP_DETECTOR_ROUTE) });
        } finally {
            resend.resolve(fixture.rebound);
            await start;
        }

        expect(await start).toMatchObject({ outcome: 'declined' });
        expect(detectorCommands()).toEqual([]);
        expect(detectorRolls()).toEqual([]);
        expect(nativeLiveGraphSession.backend).toBeNull();
        expect(nativeClapDetectorStatusStore.value).toBeNull();
        expect(sidechainStore.value?.clapDetectorRoute).toEqual(CLAP_DETECTOR_ROUTE);
    });

    it('declines a saved detector start when its attachment is lost before the detector stage', async () => {
        sidechainStore.set({ routes: [], clapDetectorRoute: CLAP_DETECTOR_ROUTE });
        const instanceId = 'clap-detector-prestage-attachment';
        const fixture = prepareSavedClapDetector(instanceId);
        attachReportedInstancesInStore();
        const resend = Promise.withResolvers<unknown>();
        mocks.applyGraphCommands
            .mockResolvedValueOnce({ ...fixture.first, attachedPlugins: [{ instanceId }] })
            .mockReturnValueOnce(resend.promise);

        const start = startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });
        try {
            await vi.waitFor(() => expect(mocks.applyGraphCommands).toHaveBeenCalledTimes(2));
            externalPluginParameterStore.set(defaultExternalPluginParameterState);
        } finally {
            resend.resolve(fixture.rebound);
            await start;
        }

        expect(await start).toMatchObject({ outcome: 'declined' });
        expect(detectorCommands()).toEqual([]);
        expect(detectorRolls()).toEqual([]);
        expect(nativeLiveGraphSession.backend).toBeNull();
        expect(nativeClapDetectorStatusStore.value).toMatchObject({
            state: 'unavailable',
            reason: SAVED_DETECTOR_ROUTE_CHANGED,
        });
        expect(sidechainStore.value?.clapDetectorRoute).toEqual(CLAP_DETECTOR_ROUTE);
    });

    it('declines a saved detector start when its key source disappears before the detector stage', async () => {
        sidechainStore.set({ routes: [], clapDetectorRoute: CLAP_DETECTOR_ROUTE });
        const instanceId = 'clap-detector-prestage-source';
        const fixture = prepareSavedClapDetector(instanceId);
        attachReportedInstancesInStore();
        const resend = Promise.withResolvers<unknown>();
        mocks.applyGraphCommands
            .mockResolvedValueOnce({ ...fixture.first, attachedPlugins: [{ instanceId }] })
            .mockReturnValueOnce(resend.promise);

        const start = startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });
        try {
            await vi.waitFor(() => expect(mocks.applyGraphCommands).toHaveBeenCalledTimes(2));
            const state = trackStore.value;
            if (!state) {
                throw new Error('Expected a project with the scheduled key source');
            }
            trackStore.set({
                ...state,
                tracks: state.tracks.filter(({ id }) => id !== CLAP_DETECTOR_ROUTE.sourceTrackId),
            });
        } finally {
            resend.resolve(fixture.rebound);
            await start;
        }

        expect(await start).toMatchObject({ outcome: 'declined' });
        expect(detectorCommands()).toEqual([]);
        expect(detectorRolls()).toEqual([]);
        expect(nativeLiveGraphSession.backend).toBeNull();
        expect(nativeClapDetectorStatusStore.value).toMatchObject({
            state: 'unavailable',
            reason: SAVED_DETECTOR_ROUTE_CHANGED,
        });
        expect(sidechainStore.value?.clapDetectorRoute).toEqual(CLAP_DETECTOR_ROUTE);
    });

    it('does not roll an installed scheduled key after its source track disappears while waiting', async () => {
        sidechainStore.set({ routes: [], clapDetectorRoute: CLAP_DETECTOR_ROUTE });
        const instanceId = 'clap-deleted-source';
        const fixture = prepareSavedClapDetector(instanceId);
        attachReportedInstancesInStore();
        const callback = Promise.withResolvers<EngineTransportPosition>();
        const readStoppedCallback = vi.fn(() => callback.promise);
        vi.mocked(getEngineTransportPosition).mockImplementationOnce(readStoppedCallback);
        mocks.applyGraphCommands
            .mockResolvedValueOnce({ ...fixture.first, attachedPlugins: [{ instanceId }] })
            .mockResolvedValueOnce(fixture.rebound);

        const start = startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });
        try {
            await vi.waitFor(() => expect(readStoppedCallback).toHaveBeenCalledOnce());
            const state = trackStore.value;
            if (!state) {
                throw new Error('Expected a project with the scheduled key source');
            }
            trackStore.set({
                ...state,
                tracks: state.tracks.filter(({ id }) => id !== CLAP_DETECTOR_ROUTE.sourceTrackId),
            });
        } finally {
            callback.resolve(fixture.stopped);
            await start;
        }

        expect(await start).toMatchObject({ outcome: 'declined' });
        expect(detectorCommands()).toEqual([]);
        expect(detectorRolls()).toEqual([]);
        expect(nativeClapDetectorStatusStore.value).toMatchObject({ state: 'unavailable' });
        expect(sidechainStore.value?.clapDetectorRoute).toEqual(CLAP_DETECTOR_ROUTE);
    });

    it('binds saved VST3 channel and port name after the resettled attachment topology reaches a stopped callback', async () => {
        sidechainStore.set({ routes: [], vst3DetectorRoute: VST3_DETECTOR_ROUTE });
        const instanceId = 'vst3-fresh-runtime';
        const fixture = prepareSavedVst3Detector(instanceId);
        attachReportedInstancesInStore();
        const callback = Promise.withResolvers<EngineTransportPosition>();
        const readStoppedCallback = vi.fn(() => callback.promise);
        vi.mocked(getEngineTransportPosition)
            .mockResolvedValueOnce({ ...fixture.stopped, batchesApplied: 4 })
            .mockImplementationOnce(readStoppedCallback);
        mocks.applyGraphCommands
            .mockResolvedValueOnce({ ...fixture.first, attachedPlugins: [{ instanceId }] })
            .mockResolvedValueOnce(fixture.rebound)
            .mockResolvedValueOnce(fixture.connected);

        const start = startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });
        try {
            await vi.waitFor(() => expect(readStoppedCallback).toHaveBeenCalledOnce());
            expect(topologyBatches()).toHaveLength(2);
            expect(vst3DetectorCommands()).toEqual([]);
            expect(detectorRolls()).toEqual([]);
            expect(nativeClapDetectorStatusStore.value).toMatchObject({ state: 'waiting' });
        } finally {
            callback.resolve(fixture.stopped);
            await start;
        }
        expect(await start).toMatchObject({ outcome: 'started' });
        expect(vst3DetectorCommands()).toEqual([
            {
                kind: 'connect-vst3-detector',
                sourceStripId: 'audio-1',
                sourceChannel: 'right',
                target: {
                    deviceId: 'vst3-detector-device',
                    instanceId: 'vst3-fresh-runtime',
                    engineIncarnation: DETECTOR_INCARNATION,
                    projectEndpoint: {
                        trackId: 'programme',
                        descriptorId: VST3_DETECTOR_ROUTE.vst3Detector.descriptorId,
                        portName: 'Key B',
                        stoppedFence: 5,
                    },
                },
            },
        ]);
        expect(detectorRolls()).toHaveLength(1);
        expect(mocks.applyGraphCommands.mock.calls[2]?.[0]).toMatchObject({
            batch: { commands: vst3DetectorCommands() },
        });
        expect(mocks.applyGraphCommands.mock.calls[3]?.[0]).toMatchObject({ batch: { commands: detectorRolls() } });
        expect(nativeClapDetectorStatusStore.value).toEqual({ routeId: VST3_DETECTOR_ROUTE.id, state: 'connected' });
    });

    it('retains saved VST3 detector route through missing and refused endpoints without clearing durable truth', async () => {
        sidechainStore.set({ routes: [], vst3DetectorRoute: VST3_DETECTOR_ROUTE });
        const start = () => startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });
        const missing = prepareSavedVst3Detector('vst3-missing');
        mocks.applyGraphCommands.mockResolvedValueOnce(missing.first);
        expect(await start()).toMatchObject({ outcome: 'started' });
        expect(nativeClapDetectorStatusStore.value).toMatchObject({ state: 'unavailable' });
        expect(vst3DetectorCommands()).toEqual([]);
        expect(sidechainStore.value?.vst3DetectorRoute).toEqual(VST3_DETECTOR_ROUTE);

        const recoveredId = 'vst3-recovered-runtime';
        const recovered = prepareSavedVst3Detector(recoveredId);
        attachReportedInstancesInStore();
        mocks.applyGraphCommands
            .mockResolvedValueOnce({ ...recovered.first, attachedPlugins: [{ instanceId: recoveredId }] })
            .mockResolvedValueOnce(recovered.rebound)
            .mockResolvedValueOnce({
                acceptance: 'rejected',
                application: 'not-applied',
                reason: 'Hosted detector needs a unique mono auxiliary input on a stereo effect',
            });
        vi.mocked(getEngineTransportPosition).mockResolvedValueOnce(recovered.stopped);
        expect(await start()).toMatchObject({ outcome: 'started' });
        expect(nativeClapDetectorStatusStore.value).toMatchObject({ state: 'refused' });
        expect(sidechainStore.value?.vst3DetectorRoute).toEqual(VST3_DETECTOR_ROUTE);
        expect(detectorRolls()).toHaveLength(2);
    });

    it('declines a saved VST3 detector start when its attachment changes before roll', async () => {
        sidechainStore.set({ routes: [], vst3DetectorRoute: VST3_DETECTOR_ROUTE });
        const instanceId = 'vst3-detector-fence-race';
        const fixture = prepareSavedVst3Detector(instanceId);
        attachReportedInstancesInStore();
        const callback = Promise.withResolvers<EngineTransportPosition>();
        const readStoppedCallback = vi.fn(() => callback.promise);
        vi.mocked(getEngineTransportPosition).mockImplementationOnce(readStoppedCallback);
        mocks.applyGraphCommands
            .mockResolvedValueOnce({ ...fixture.first, attachedPlugins: [{ instanceId }] })
            .mockResolvedValueOnce(fixture.rebound);

        const start = startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });
        try {
            await vi.waitFor(() => expect(readStoppedCallback).toHaveBeenCalledOnce());
            expect(nativeClapDetectorStatusStore.value).toMatchObject({ state: 'waiting' });
            externalPluginParameterStore.set(defaultExternalPluginParameterState);
        } finally {
            callback.resolve(fixture.stopped);
            await start;
        }

        expect(await start).toMatchObject({ outcome: 'declined' });
        expect(vst3DetectorCommands()).toEqual([]);
        expect(detectorRolls()).toEqual([]);
        expect(nativeLiveGraphSession.backend).toBeNull();
        expect(nativeClapDetectorStatusStore.value).toMatchObject({
            state: 'unavailable',
            reason: SAVED_VST3_DETECTOR_ROUTE_CHANGED,
        });
        expect(sidechainStore.value?.vst3DetectorRoute).toEqual(VST3_DETECTOR_ROUTE);
    });

    it('declines a saved detector start when its attachment changes while the detector batch prepares', async () => {
        sidechainStore.set({ routes: [], clapDetectorRoute: CLAP_DETECTOR_ROUTE });
        const instanceId = 'clap-detector-prepare-race';
        const fixture = prepareSavedClapDetector(instanceId);
        attachReportedInstancesInStore();
        vi.mocked(getEngineTransportPosition).mockResolvedValueOnce(fixture.stopped);
        mocks.applyGraphCommands
            .mockResolvedValueOnce({ ...fixture.first, attachedPlugins: [{ instanceId }] })
            .mockResolvedValueOnce(fixture.rebound)
            .mockResolvedValueOnce(fixture.connected);

        const lifecycle = transport.timelineSampleLifecycle;
        if (!lifecycle) {
            throw new Error('the protocol fixture must expose timeline leases');
        }
        const materialEntered = Promise.withResolvers<void>();
        const materialAnswer = Promise.withResolvers<void>();
        let paused = false;
        const timelineSampleLifecycle = vi.fn(async (request: Parameters<typeof lifecycle>[0]) => {
            const answer = await lifecycle(request);
            if (request.action === 'prepare' && mocks.applyGraphCommands.mock.calls.length === 2 && !paused) {
                paused = true;
                materialEntered.resolve();
                await materialAnswer.promise;
            }
            return answer;
        });
        mocks.availability = { available: true, transport: { ...transport, timelineSampleLifecycle } };

        const start = startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });
        try {
            await materialEntered.promise;
            expect(detectorCommands()).toEqual([]);
            expect(nativeClapDetectorStatusStore.value).toMatchObject({ state: 'waiting' });
            externalPluginParameterStore.set(defaultExternalPluginParameterState);
        } finally {
            materialAnswer.resolve();
            await start;
        }

        expect(await start).toMatchObject({ outcome: 'declined' });
        expect(detectorCommands()).toEqual([]);
        expect(detectorRolls()).toEqual([]);
        expect(nativeLiveGraphSession.backend).toBeNull();
        expect(nativeClapDetectorStatusStore.value).toMatchObject({
            state: 'unavailable',
            reason: SAVED_DETECTOR_ROUTE_CHANGED,
        });
        expect(sidechainStore.value?.clapDetectorRoute).toEqual(CLAP_DETECTOR_ROUTE);
    });

    it('declines a saved detector start when its attachment changes while waiting for the stopped fence', async () => {
        sidechainStore.set({ routes: [], clapDetectorRoute: CLAP_DETECTOR_ROUTE });
        const instanceId = 'clap-detector-fence-race';
        const fixture = prepareSavedClapDetector(instanceId);
        attachReportedInstancesInStore();
        const callback = Promise.withResolvers<EngineTransportPosition>();
        const readStoppedCallback = vi.fn(() => callback.promise);
        vi.mocked(getEngineTransportPosition).mockImplementationOnce(readStoppedCallback);
        mocks.applyGraphCommands
            .mockResolvedValueOnce({ ...fixture.first, attachedPlugins: [{ instanceId }] })
            .mockResolvedValueOnce(fixture.rebound);

        const start = startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });
        try {
            await vi.waitFor(() => expect(readStoppedCallback).toHaveBeenCalledOnce());
            expect(nativeClapDetectorStatusStore.value).toMatchObject({ state: 'waiting' });
            externalPluginParameterStore.set(defaultExternalPluginParameterState);
        } finally {
            callback.resolve(fixture.stopped);
            await start;
        }

        expect(await start).toMatchObject({ outcome: 'declined' });
        expect(detectorCommands()).toEqual([]);
        expect(detectorRolls()).toEqual([]);
        expect(nativeLiveGraphSession.backend).toBeNull();
        expect(nativeClapDetectorStatusStore.value).toMatchObject({
            state: 'unavailable',
            reason: SAVED_DETECTOR_ROUTE_CHANGED,
        });
        expect(sidechainStore.value?.clapDetectorRoute).toEqual(CLAP_DETECTOR_ROUTE);
    });

    it('starts silently when the saved detector stopped fence cannot be verified while its attachment is current', async () => {
        sidechainStore.set({ routes: [], clapDetectorRoute: CLAP_DETECTOR_ROUTE });
        const instanceId = 'clap-detector-unverified-fence';
        const fixture = prepareSavedClapDetector(instanceId);
        attachReportedInstancesInStore();
        // A position that cannot name the installed engine cannot witness its stopped fence.
        vi.mocked(getEngineTransportPosition).mockResolvedValueOnce({ ...fixture.stopped, engineIncarnation: null });
        mocks.applyGraphCommands
            .mockResolvedValueOnce({ ...fixture.first, attachedPlugins: [{ instanceId }] })
            .mockResolvedValueOnce(fixture.rebound);

        const result = await startHeldSession({
            positionSeconds: 0,
            transportMaps: FLAT_MAPS,
            sampleRate: SAMPLE_RATE,
        });

        expect(result).toMatchObject({ outcome: 'started' });
        expect(detectorCommands()).toEqual([]);
        expect(detectorRolls()).toHaveLength(1);
        expect(nativeClapDetectorStatusStore.value).toMatchObject({
            state: 'unavailable',
            reason: SAVED_DETECTOR_UNVERIFIED_FENCE,
        });
        expect(sidechainStore.value?.clapDetectorRoute).toEqual(CLAP_DETECTOR_ROUTE);
    });

    it('keeps an attachment lost during map installation from rolling or reporting connected', async () => {
        sidechainStore.set({ routes: [], clapDetectorRoute: CLAP_DETECTOR_ROUTE });
        const instanceId = 'clap-maps-attachment';
        const fixture = prepareSavedClapDetector(instanceId);
        attachReportedInstancesInStore();
        vi.mocked(getEngineTransportPosition).mockResolvedValueOnce(fixture.stopped);
        mocks.applyGraphCommands
            .mockResolvedValueOnce({ ...fixture.first, attachedPlugins: [{ instanceId }] })
            .mockResolvedValueOnce(fixture.rebound)
            .mockResolvedValueOnce(fixture.connected);
        const maps = Promise.withResolvers<SetEngineTransportMapsResult>();
        mocks.setEngineTransportMaps.mockReturnValueOnce(maps.promise);

        const start = startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });
        try {
            await vi.waitFor(() => expect(mocks.setEngineTransportMaps).toHaveBeenCalledOnce());
            expect(detectorCommands()).toHaveLength(1);
            expect(nativeClapDetectorStatusStore.value).toMatchObject({ state: 'waiting' });
            externalPluginParameterStore.set(defaultExternalPluginParameterState);
        } finally {
            maps.resolve({
                outcome: 'applied',
                applied: {
                    sampleRate: SAMPLE_RATE,
                    tempoSegments: 1,
                    timeSignatureSegments: 1,
                    loopEnabled: false,
                    admittedBatch: fixture.connected.admittedBatch + 1,
                },
            });
            await start;
        }
        expect(await start).toMatchObject({ outcome: 'declined' });
        expect(detectorRolls()).toEqual([]);
        expect(nativeLiveGraphSession.backend).toBeNull();
        expect(nativeClapDetectorStatusStore.value).toMatchObject({ state: 'unavailable' });
        expect(sidechainStore.value?.clapDetectorRoute).toEqual(CLAP_DETECTOR_ROUTE);
    });

    it('binds saved VST3 channel and port name after the resettled attachment topology reaches a stopped callback', async () => {
        sidechainStore.set({ routes: [], vst3DetectorRoute: VST3_DETECTOR_ROUTE });
        const instanceId = 'vst3-fresh-runtime';
        const fixture = prepareSavedVst3Detector(instanceId);
        attachReportedInstancesInStore();
        const callback = Promise.withResolvers<EngineTransportPosition>();
        const readStoppedCallback = vi.fn(() => callback.promise);
        vi.mocked(getEngineTransportPosition)
            .mockResolvedValueOnce({ ...fixture.stopped, batchesApplied: 4 })
            .mockImplementationOnce(readStoppedCallback);
        mocks.applyGraphCommands
            .mockResolvedValueOnce({ ...fixture.first, attachedPlugins: [{ instanceId }] })
            .mockResolvedValueOnce(fixture.rebound)
            .mockResolvedValueOnce(fixture.connected);

        const start = startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });
        try {
            await vi.waitFor(() => expect(readStoppedCallback).toHaveBeenCalledOnce());
            expect(topologyBatches()).toHaveLength(2);
            expect(vst3DetectorCommands()).toEqual([]);
            expect(detectorRolls()).toEqual([]);
            expect(nativeClapDetectorStatusStore.value).toMatchObject({ state: 'waiting' });
        } finally {
            callback.resolve(fixture.stopped);
            await start;
        }
        expect(await start).toMatchObject({ outcome: 'started' });
        expect(vst3DetectorCommands()).toEqual([
            {
                kind: 'connect-vst3-detector',
                sourceStripId: 'audio-1',
                sourceChannel: 'right',
                target: {
                    deviceId: 'vst3-detector-device',
                    instanceId: 'vst3-fresh-runtime',
                    engineIncarnation: DETECTOR_INCARNATION,
                    projectEndpoint: {
                        trackId: 'programme',
                        descriptorId: VST3_DETECTOR_ROUTE.vst3Detector.descriptorId,
                        portName: 'Key B',
                        stoppedFence: 5,
                    },
                },
            },
        ]);
        expect(detectorRolls()).toHaveLength(1);
        expect(mocks.applyGraphCommands.mock.calls[2]?.[0]).toMatchObject({
            batch: { commands: vst3DetectorCommands() },
        });
        expect(mocks.applyGraphCommands.mock.calls[3]?.[0]).toMatchObject({ batch: { commands: detectorRolls() } });
        expect(nativeClapDetectorStatusStore.value).toEqual({ routeId: VST3_DETECTOR_ROUTE.id, state: 'connected' });
    });

    it('retains saved VST3 detector route through missing and refused endpoints without clearing durable truth', async () => {
        sidechainStore.set({ routes: [], vst3DetectorRoute: VST3_DETECTOR_ROUTE });
        const start = () => startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });
        const missing = prepareSavedVst3Detector('vst3-missing');
        mocks.applyGraphCommands.mockResolvedValueOnce(missing.first);
        expect(await start()).toMatchObject({ outcome: 'started' });
        expect(nativeClapDetectorStatusStore.value).toMatchObject({ state: 'unavailable' });
        expect(vst3DetectorCommands()).toEqual([]);
        expect(sidechainStore.value?.vst3DetectorRoute).toEqual(VST3_DETECTOR_ROUTE);

        const recoveredId = 'vst3-recovered-runtime';
        const recovered = prepareSavedVst3Detector(recoveredId);
        attachReportedInstancesInStore();
        mocks.applyGraphCommands
            .mockResolvedValueOnce({ ...recovered.first, attachedPlugins: [{ instanceId: recoveredId }] })
            .mockResolvedValueOnce(recovered.rebound)
            .mockResolvedValueOnce({
                acceptance: 'rejected',
                application: 'not-applied',
                reason: 'Hosted detector needs a unique mono auxiliary input on a stereo effect',
            });
        vi.mocked(getEngineTransportPosition).mockResolvedValueOnce(recovered.stopped);
        expect(await start()).toMatchObject({ outcome: 'started' });
        expect(nativeClapDetectorStatusStore.value).toMatchObject({ state: 'refused' });
        expect(sidechainStore.value?.vst3DetectorRoute).toEqual(VST3_DETECTOR_ROUTE);
        expect(detectorRolls()).toHaveLength(2);
    });

    it('declines a saved VST3 detector start when its attachment changes before roll', async () => {
        sidechainStore.set({ routes: [], vst3DetectorRoute: VST3_DETECTOR_ROUTE });
        const instanceId = 'vst3-detector-fence-race';
        const fixture = prepareSavedVst3Detector(instanceId);
        attachReportedInstancesInStore();
        const callback = Promise.withResolvers<EngineTransportPosition>();
        const readStoppedCallback = vi.fn(() => callback.promise);
        vi.mocked(getEngineTransportPosition).mockImplementationOnce(readStoppedCallback);
        mocks.applyGraphCommands
            .mockResolvedValueOnce({ ...fixture.first, attachedPlugins: [{ instanceId }] })
            .mockResolvedValueOnce(fixture.rebound);

        const start = startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });
        try {
            await vi.waitFor(() => expect(readStoppedCallback).toHaveBeenCalledOnce());
            expect(nativeClapDetectorStatusStore.value).toMatchObject({ state: 'waiting' });
            externalPluginParameterStore.set(defaultExternalPluginParameterState);
        } finally {
            callback.resolve(fixture.stopped);
            await start;
        }

        expect(await start).toMatchObject({ outcome: 'declined' });
        expect(vst3DetectorCommands()).toEqual([]);
        expect(detectorRolls()).toEqual([]);
        expect(nativeLiveGraphSession.backend).toBeNull();
        expect(nativeClapDetectorStatusStore.value).toMatchObject({
            state: 'unavailable',
            reason: SAVED_VST3_DETECTOR_ROUTE_CHANGED,
        });
        expect(sidechainStore.value?.vst3DetectorRoute).toEqual(VST3_DETECTOR_ROUTE);
    });

    it('reads the current master level again when the real start rebinds a newly attached plugin', async () => {
        attachReportedInstancesInStore();
        trackStore.set({
            tracks: [createTrack({ id: 'audio-1', devices: [externalPluginDevice('i1')] })],
            selectedTrackId: null,
            ghostClips: [],
        });
        const boundReports = [{ kind: 'track' as const, id: 'audio-1', deviceIds: ['device-i1'] }];
        mocks.applyGraphCommands
            .mockImplementationOnce(async () => {
                masterGainState.gain = 0.25;
                return { ...APPLIED, attachedPlugins: [{ instanceId: 'i1' }] };
            })
            .mockResolvedValueOnce({ ...APPLIED, runtimeRevision: 2, reports: boundReports });

        const result = await startHeldSession({
            positionSeconds: 0,
            transportMaps: FLAT_MAPS,
            sampleRate: SAMPLE_RATE,
        });

        const [first, second] = topologyBatches();
        expect(topologyBatches()).toHaveLength(2);
        expect(first?.commands).toContainEqual({ kind: 'set-master-gain', gain: 0.8 });
        expect(second?.commands).toContainEqual({ kind: 'set-master-gain', gain: 0.25 });
        expect(stripCreation(first, 'audio-1')).toMatchObject({ contributesAudio: false });
        expect(stripCreation(second, 'audio-1')).toMatchObject({ contributesAudio: true });
        expect(result).toEqual({ outcome: 'started', runtimeRevision: 2, reports: boundReports });
    });

    // The programme is half of what a rebind decides, not a constant carried
    // through it: an instrument the first batch attached moves its strip out of
    // `webVoicedStripIds`, because the engine voices its notes through
    // `schedule-midi`. Re-projected against the earlier set, the re-send would
    // call that strip web-voiced while the writer sent its instrument notes —
    // a track on no carrier at all.
    it('projects the rebind against the set it binds, so one attach state decides both carriers', async () => {
        attachReportedInstancesInStore();
        offlinePpqEndpointProjectorState.project = projectPpqEndpoints;
        offlinePpqEndpointProjectorState.resolveTempoAtBeat = () => 120;
        trackStore.set({
            tracks: [
                createTrack({
                    id: 'midi-1',
                    kind: 'midi',
                    devices: [externalPluginDevice('i-midi')],
                    clips: [midiClip('clip-1', 'midi-1')],
                }),
            ],
            selectedTrackId: null,
            ghostClips: [],
        });
        mocks.applyGraphCommands.mockResolvedValueOnce({ ...APPLIED, attachedPlugins: [{ instanceId: 'i-midi' }] });

        await startHeldSession({
            positionSeconds: 0,
            transportMaps: FLAT_MAPS,
            sampleRate: SAMPLE_RATE,
        });

        const [first, second] = topologyBatches();
        // Absent from the attach set the first batch was built against, present
        // in the one the re-send binds.
        expect(stripCreation(first, 'midi-1')).toMatchObject({ contributesAudio: false });
        expect(stripCreation(second, 'midi-1')).toMatchObject({ contributesAudio: true });
        // And the writer answered to that same set: the strip Web Audio has
        // been gated out of is the one the engine is sent notes for.
        expect(scheduledMidiTargets()).toEqual([{ trackId: 'midi-1', deviceId: 'device-i-midi' }]);
    });

    it('sends the topology once when the first batch attached nothing to bind', async () => {
        mocks.programmeOverride = PLAYING_PROGRAMME;
        trackStore.set({
            tracks: [createTrack({ id: 'audio-1', devices: [externalPluginDevice('i1')] })],
            selectedTrackId: null,
            ghostClips: [],
        });

        await startHeldSession({
            positionSeconds: 0,
            transportMaps: FLAT_MAPS,
            sampleRate: SAMPLE_RATE,
        });

        expect(topologyBatches()).toHaveLength(1);
    });

    // The first Play on a fresh desktop project, where the engine has not
    // started yet (#4204). `createCrumbsInstance` answered `attached: false`,
    // so the mirror is empty and the first projection calls the sampler's strip
    // web-carried; the batch that maps it attaches the instance and reports it
    // under `attachedCrumbs`, while `attachedPlugins` stays empty because no
    // plugin is loaded. Read as a plugin report alone, the strip stayed on Web
    // Audio for the whole take.
    it('sends the topology again when the batch bound a Crumbs instance and no plugin', async () => {
        mocks.programmeOverride = PLAYING_PROGRAMME;
        trackStore.set({
            tracks: [createTrack({ id: 'audio-1', devices: [crumbsDevice('d-crumbs')] })],
            selectedTrackId: null,
            ghostClips: [],
        });
        mocks.applyGraphCommands.mockResolvedValueOnce({
            ...APPLIED,
            attachedPlugins: [],
            attachedCrumbs: [{ instanceId: 'd-crumbs' }],
        });

        await startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });

        const [first, second] = topologyBatches();
        expect(topologyBatches()).toHaveLength(2);
        expect(stripCreation(first, 'audio-1')).toMatchObject({ contributesAudio: false });
        expect(stripCreation(second, 'audio-1')).toMatchObject({ contributesAudio: true });
    });

    // The re-send answers to the comparison, not to the report being non-empty:
    // a batch names every Crumbs instance it found the engine holding, so every
    // Play after the first reports one the projection already bound. Counting
    // instead would send a second `replaceTopology` batch on every Play.
    it('composes a newer audition output gate into initial topology and the actual attach re-send', async () => {
        const owner = Symbol('newer-audition');
        mocks.onProbe.mockImplementationOnce(() => {
            nativeLiveGraphSession.auditionOwner = owner;
        });
        mocks.programmeOverride = PLAYING_PROGRAMME;
        trackStore.set({
            tracks: [createTrack({ id: 'audio-1', devices: [crumbsDevice('d-crumbs')] })],
            selectedTrackId: null,
            ghostClips: [],
        });
        mocks.applyGraphCommands.mockResolvedValueOnce({
            ...APPLIED,
            attachedPlugins: [],
            attachedCrumbs: [{ instanceId: 'd-crumbs' }],
        });
        await startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });
        expect(topologyBatches()).toHaveLength(2);
        for (const batch of topologyBatches()) {
            expect(batch.commands[0]).toEqual({ kind: 'set-monitor-shadow', shadowed: true });
        }
        expect(nativeLiveGraphSession.auditionOwner).toBe(owner);
        expect(nativeLiveGraphSession.monitorShadowed).toBe(false);
        expect(nativeLiveGraphSession.programmeCarrier).toBe(true);
        expect(nativeLiveGraphSession.audibleCarrier).toBe(false);
        expect(nativeLiveGraphSession.rolling).toBe(true);
    });

    it('sends the topology once when the batch reports only instances the projection held', async () => {
        mocks.programmeOverride = PLAYING_PROGRAMME;
        markCrumbsEngineAttached({ instanceId: 'd-held' });
        trackStore.set({
            tracks: [createTrack({ id: 'audio-1', devices: [crumbsDevice('d-held')] })],
            selectedTrackId: null,
            ghostClips: [],
        });
        mocks.applyGraphCommands.mockResolvedValueOnce({
            ...APPLIED,
            attachedCrumbs: [{ instanceId: 'd-held' }],
        });

        await startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });

        expect(topologyBatches()).toHaveLength(1);
        // Nothing to re-project because the one batch already carried the body.
        expect(stripCreation(topologyBatches()[0], 'audio-1')).toMatchObject({ contributesAudio: true });
    });

    it('never sends a third topology, however much the re-send attaches', async () => {
        // The re-send is bounded, not iterated: a loop's fixed point is whatever
        // the engine happens to attach next, and the roll already reports what
        // this batch left dormant.
        attachReportedInstancesInStore();
        mocks.programmeOverride = PLAYING_PROGRAMME;
        trackStore.set({
            tracks: [createTrack({ id: 'audio-1', devices: [externalPluginDevice('i1'), externalPluginDevice('i2')] })],
            selectedTrackId: null,
            ghostClips: [],
        });
        mocks.applyGraphCommands
            .mockResolvedValueOnce({ ...APPLIED, attachedPlugins: [{ instanceId: 'i1' }] })
            .mockResolvedValueOnce({ ...APPLIED, attachedPlugins: [{ instanceId: 'i2' }] });

        await startHeldSession({
            positionSeconds: 0,
            transportMaps: FLAT_MAPS,
            sampleRate: SAMPLE_RATE,
        });

        expect(topologyBatches()).toHaveLength(2);
        // Bounded is not silent: the instance the re-send took is still
        // corrected on its device, it simply waits for the next play to be
        // spliced into the chain.
        expect(mocks.markExternalPluginEngineAttached.mock.calls).toEqual([
            [{ instanceId: 'i1' }],
            [{ instanceId: 'i2' }],
        ]);
    });

    it('keeps the session the first batch installed when the engine refuses the re-send', async () => {
        // `map_batch` builds its mapping on a clone of the registry and commits
        // it only on success, so a refused batch left the first one's topology
        // installed. Discarded here, the engine would be parked with the whole
        // project mirrored while every caller is told there is no live session
        // to stop, reposition or re-map.
        attachReportedInstancesInStore();
        mocks.programmeOverride = PLAYING_PROGRAMME;
        trackStore.set({
            tracks: [createTrack({ id: 'audio-1', devices: [externalPluginDevice('i1')] })],
            selectedTrackId: null,
            ghostClips: [],
        });
        const firstReports = [{ kind: 'track' as const, id: 'audio-1', deviceIds: [] }];
        mocks.applyGraphCommands
            .mockResolvedValueOnce({
                ...APPLIED,
                reports: firstReports,
                attachedPlugins: [{ instanceId: 'i1' }],
            })
            .mockResolvedValueOnce({
                acceptance: 'rejected',
                application: 'not-applied',
                reason: 'engine-not-running: no default output device',
            });

        const result = await startHeldSession({
            positionSeconds: 0,
            transportMaps: FLAT_MAPS,
            sampleRate: SAMPLE_RATE,
        });

        // The session is the first batch's: its reports, its revision, and the
        // handle it opened.
        expect(result).toEqual({ outcome: 'started', runtimeRevision: 1, reports: firstReports });
        expect(nativeLiveGraphSession.backend).not.toBeNull();
        expect(mocks.openedBackends.map((backend) => backend.disposed)).toEqual([false]);
        // What the refusal cost is the binding, and a cost nobody states is a
        // plugin silently missing from the chain for the rest of the session.
        expect(mocks.warn.mock.calls.map(([message]) => message)).toContainEqual(
            expect.stringContaining('engine-not-running: no default output device')
        );
        // A standing session goes on to install its maps and roll.
        expect(mocks.setEngineTransportMaps).toHaveBeenCalledWith(FLAT_MAPS);
    });

    it('discards the session when the re-send is left half applied', async () => {
        // A partial topology replacement is neither this batch's graph nor the
        // one before it, so there is nothing left to keep — unlike a refusal,
        // which changed nothing.
        attachReportedInstancesInStore();
        mocks.programmeOverride = PLAYING_PROGRAMME;
        const fermenter: Device = {
            id: 'ferm-1',
            name: 'Fermenter',
            type: 'fermenter',
            bypassed: false,
            parameterValues: {},
        };
        trackStore.set({
            tracks: [createTrack({ id: 'audio-1', devices: [fermenter, externalPluginDevice('i1')] })],
            selectedTrackId: null,
            ghostClips: [],
        });
        const firstReports = [{ kind: 'track' as const, id: 'audio-1', deviceIds: ['ferm-1'] }];
        mocks.applyGraphCommands
            .mockResolvedValueOnce({ ...APPLIED, reports: firstReports, attachedPlugins: [{ instanceId: 'i1' }] })
            .mockImplementationOnce(() => {
                expect([...nativeLiveGraphSession.nativeChainByStripId]).toEqual([['audio-1', ['ferm-1']]]);
                expect(isDeviceHeldByNativeSession('audio-1', 'ferm-1')).toBe(true);

                return Promise.resolve({
                    acceptance: 'accepted',
                    application: 'needs-reconcile',
                    compensation: 'not-attempted',
                    reason: 'strip audio-1 was rebuilt without its chain',
                    runtimeRevision: 2,
                    reports: [],
                });
            });

        const result = await startHeldSession({
            positionSeconds: 0,
            transportMaps: FLAT_MAPS,
            sampleRate: SAMPLE_RATE,
        });

        expect(result).toEqual({
            outcome: 'declined',
            reason: 'strip audio-1 was rebuilt without its chain',
        });
        expect(topologyBatches()).toHaveLength(2);
        expect(nativeLiveGraphSession.backend).toBeNull();
        expect(mocks.openedBackends.map((backend) => backend.disposed)).toEqual([true]);
        expect(mocks.setEngineTransportMaps).not.toHaveBeenCalled();
        expect([...nativeLiveGraphSession.nativeChainByStripId]).toEqual([]);
        expect(isDeviceHeldByNativeSession('audio-1', 'ferm-1')).toBe(false);
    });

    it('keeps no session when the very first topology is left half applied', async () => {
        // The first batch has no predecessor to fall back on, so both non-applied
        // outcomes cost the session — the refusal case is proven below.
        mocks.applyGraphCommands.mockResolvedValue({
            acceptance: 'accepted',
            application: 'needs-reconcile',
            compensation: 'failed',
            reason: 'the graph could not be restored',
            runtimeRevision: 1,
            reports: [],
        });

        const result = await startHeldSession({
            positionSeconds: 0,
            transportMaps: FLAT_MAPS,
            sampleRate: SAMPLE_RATE,
        });

        expect(result).toEqual({ outcome: 'declined', reason: 'the graph could not be restored' });
        expect(nativeLiveGraphSession.backend).toBeNull();
    });

    it('starts the engine on desktop by applying the session topology', async () => {
        trackStore.set({
            tracks: [createTrack({ id: 'audio-1', outputId: 'bus-1' }), createTrack({ id: 'bus-1', kind: 'bus' })],
            selectedTrackId: null,
            ghostClips: [],
        });

        const result = await startHeldSession({
            positionSeconds: 2.5,
            transportMaps: FLAT_MAPS,
            sampleRate: SAMPLE_RATE,
        });

        expect(result).toMatchObject({ outcome: 'started', runtimeRevision: 1 });
        // The native registry outlives every batch and has no remove-strip
        // command, so a start that did not say it replaces would collide with
        // its own strip ids on the second play and refuse forever after.
        expect(appliedBatches()[0]?.replaceTopology).toBe(true);
        expect(appliedBatches()[0]?.commands).toEqual([
            { kind: 'set-monitor-shadow', shadowed: false },
            { kind: 'set-transport', playing: false, positionSeconds: 2.5 },
            { kind: 'set-master-gain', gain: 0.8 },
            { kind: 'set-pan-law', panLawDb: -3, smoothed: false },
            expect.objectContaining({ kind: 'create-track-strip', trackId: 'audio-1' }),
            expect.objectContaining({ kind: 'create-bus-strip', busId: 'bus-1' }),
            expect.objectContaining({ kind: 'set-track-output', trackId: 'audio-1' }),
            expect.objectContaining({ kind: 'set-track-output', trackId: 'bus-1' }),
        ]);
    });

    // The notes and automation of this play read the figure its clips were placed with, so the
    // session has to hold the installed programme's own map, not a live read taken later.
    it('holds the compensation the installed programme placed its clips with', async () => {
        const placedWith = new Map([['audio-1', 0.3]]);
        mocks.programmeOverride = { ...PLAYING_PROGRAMME, compensationDelaysByStripId: placedWith };
        trackStore.set({
            tracks: [createTrack({ id: 'audio-1' })],
            selectedTrackId: null,
            ghostClips: [],
        });

        await startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });

        expect(nativeLiveGraphSession.compensationDelaysByStripId).toEqual(new Map([['audio-1', 0.3]]));
    });

    it('installing a new session disposes the orphan, which has nothing left to park', async () => {
        // The new session's `replaceTopology` batch has already torn down and
        // rebuilt the whole topology a still-orphaned handle was left
        // rolling, so there is nothing left for that handle to reach.
        const orphan: AudioGraphBackend & { dispose: ReturnType<typeof vi.fn<() => void>> } = {
            backendId: 'stub-orphan',
            apply: vi.fn(),
            dispose: vi.fn(),
        };
        nativeLiveGraphSession.orphanedBackend = orphan;

        await startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });

        expect(orphan.dispose).toHaveBeenCalledTimes(1);
        expect(nativeLiveGraphSession.orphanedBackend).toBeNull();
    });

    it('says what the programme could not carry, and still plays everything it could', async () => {
        // The producer drops a clip rather than let it refuse the whole batch,
        // which is right — and invisible unless the session says so. A track
        // that plays a bar short with nothing in the log is indistinguishable
        // from an engine defect.
        mocks.programmeOverride = {
            playbacksByStripId: new Map([
                [
                    'audio-1',
                    [
                        {
                            trackId: 'audio-1',
                            source: { sourceId: 'sample-1', buffer: MATERIAL },
                            startTime: 0,
                            sourceOffsetSeconds: 0,
                            durationSeconds: 1,
                            playbackRate: 1,
                            gain: 1,
                            fade: { microFadeSeconds: 0.005 },
                        },
                    ],
                ],
            ]),
            bakedStripIds: new Set<string>(),
            webVoicedStripIds: new Set<string>(['audio-1']),
            exclusions: [
                {
                    stripId: 'audio-1',
                    subjectId: 'runaway',
                    reason: 'its expansion needs 2 of the 0 native clip slots the strip has left',
                },
            ],
        };

        const result = await startHeldSession({
            positionSeconds: 0,
            transportMaps: FLAT_MAPS,
            sampleRate: SAMPLE_RATE,
        });

        expect(result).toMatchObject({ outcome: 'started' });
        const warning = mocks.warn.mock.calls
            .map(([message]) => message)
            .find((message) => message.includes('runaway'));
        expect(warning).toContain('audio-1');
        expect(warning).toContain('its expansion needs 2 of the 0 native clip slots the strip has left');
        // The drop cost that clip and nothing else — the rest still reached the
        // engine in the same batch.
        expect(appliedBatches()[0]?.commands).toContainEqual(expect.objectContaining({ kind: 'schedule-clip' }));
    });

    it('installs the loop region before the engine is ever allowed to roll', async () => {
        await startHeldSession({ positionSeconds: 2.5, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });

        // The engine renders for the whole of the maps round trip. Were it
        // rolling for that stretch, a play started near the loop end would
        // cross the boundary before it was told where the boundary is, and
        // `frames_until_loop_end` would never wrap again for the session.
        const [topology, roll] = appliedBatches();
        expect(topology?.commands).toContainEqual({ kind: 'set-transport', playing: false, positionSeconds: 2.5 });
        expect(topology?.commands).not.toContainEqual(
            expect.objectContaining({ kind: 'set-transport', playing: true })
        );
        // `locate: false` is not decoration. The topology batch has already
        // parked the engine at this position, and a second locate would seek —
        // cancelling every fader, pan and send level that batch queued at frame
        // 0, which is the #3066 wipe one batch later.
        expect(roll?.commands).toEqual([{ kind: 'set-transport', playing: true, positionSeconds: 2.5, locate: false }]);
        // The roll replaces nothing: a second replacing batch would tear down
        // the topology the first one just built.
        expect(roll?.replaceTopology).toBeUndefined();

        const mapsInstalled = mocks.setEngineTransportMaps.mock.invocationCallOrder[0]!;
        expect(mapsInstalled).toBeGreaterThan(mocks.applyGraphCommands.mock.invocationCallOrder[0]!);
        expect(mapsInstalled).toBeLessThan(mocks.applyGraphCommands.mock.invocationCallOrder[1]!);
    });

    it('rolls a held start at the parked position with no locate however far the clock advanced', async () => {
        // The caller held the Web Audio transport for this session, so nothing
        // sounded during the start and there is nothing to catch up to: the
        // engine owes the material at 2.5 whatever the start cost. #4020
        // projected here too, and the locate seeked past every note-on stamped
        // in the skipped window with nothing else to sound them.
        mocks.contextSeconds = 10;
        mocks.mapsInstallSeconds = 0.08;

        await startHeldSession({ positionSeconds: 2.5, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });

        expect(appliedBatches()[1]?.commands).toEqual([
            { kind: 'set-transport', playing: true, positionSeconds: 2.5, locate: false },
        ]);
        // And the pass enters there too, not 80 ms downstream of it.
        expect(nativeLiveAutomationWriter.pass?.entrySeconds).toBe(2.5);
    });

    it('projects a held roll the caller released while the session was still starting', async () => {
        // The hold has a cap, and a start slower than it starts Web Audio at
        // the parked position and tells the session when it did. Leaving the
        // roll parked there would put the engine a cap's worth behind a
        // transport that is already sounding, for the whole of the play, and
        // the cursor would snap back on the engine's first reading.
        mocks.contextSeconds = 10;
        mocks.mapsInstallSeconds = 0.08;
        const release = { contextSeconds: null as number | null };
        // Released from inside the maps install, which is the last round trip
        // before the roll: the reader is answered `null` for everything the
        // start does up to here, and the install's own 80 ms is what the roll
        // then has to make up. A read taken any earlier than the roll itself
        // sees the hold still standing and leaves the engine parked at 2.5.
        mocks.setEngineTransportMaps.mockImplementationOnce((maps): Promise<SetEngineTransportMapsResult> => {
            release.contextSeconds = mocks.contextSeconds;
            mocks.contextSeconds += mocks.mapsInstallSeconds;
            return Promise.resolve({
                outcome: 'applied',
                applied: {
                    sampleRate: 48_000,
                    tempoSegments: 1,
                    timeSignatureSegments: 1,
                    loopEnabled: (maps as EngineTransportMaps).loopRegion?.enabled === true,
                    admittedBatch: 1,
                },
            });
        });

        await startNativeLiveGraphSession({
            positionSeconds: 2.5,
            transport: { kind: 'held', webAudioRollingSince: () => release.contextSeconds },
            transportMaps: FLAT_MAPS,
            sampleRate: SAMPLE_RATE,
        });

        // Projected by the 80 ms Web Audio spent rolling since the release, and
        // locating there — an absent `locate` is how the wire says so.
        expect(appliedBatches()[1]?.commands).toEqual([
            { kind: 'set-transport', playing: true, positionSeconds: expect.closeTo(2.58, 9) },
        ]);
        expect(nativeLiveAutomationWriter.pass?.entrySeconds).toBeCloseTo(2.58, 9);
    });

    it('rolls at the position Web Audio reached while the session was starting', async () => {
        // The measured defect (#3577), which survives for the caller that
        // cannot hold: a mid-play re-arm's transport keeps sounding across the
        // start, so an engine rolled at the beat the re-arm read stands 75–88
        // ms behind Web Audio, and both the audio and the cursor jump back when
        // the session takes the carried strips over.
        mocks.contextSeconds = 10;
        mocks.mapsInstallSeconds = 0.08;

        await startNativeLiveGraphSession({
            positionSeconds: 2.5,
            transport: { kind: 'rolling', anchoredAtContextSeconds: 10 },
            transportMaps: FLAT_MAPS,
            sampleRate: SAMPLE_RATE,
        });

        const [topology, roll] = appliedBatches();
        // The park is still the position the start was asked for: the topology
        // batch is sent before the wait it is being carried across has happened.
        expect(topology?.commands).toContainEqual({ kind: 'set-transport', playing: false, positionSeconds: 2.5 });
        // And the roll locates, because the projection moved it. An absent
        // `locate` is how the wire says so — only the withheld locate travels
        // — so a `locate: false` appearing here would be the roll refusing to
        // seek onto the position it just named.
        expect(roll?.commands).toEqual([
            { kind: 'set-transport', playing: true, positionSeconds: expect.closeTo(2.58, 9) },
        ]);
        // The pass enters where the engine actually rolled, not where the
        // re-arm read the playhead.
        expect(nativeLiveAutomationWriter.pass?.entrySeconds).toBeCloseTo(2.58, 9);
    });

    it.each(['rolling', 'released-held'] as const)(
        'refreshes the no-NAM %s join after roll material preparation while preserving optimistic ownership',
        async (join) => {
            mocks.topologyOverride = [
                CARRIED_STRIP,
                {
                    ...SCHEDULED_CLIP,
                    playback: { ...SCHEDULED_CLIP.playback, source: { sourceId: 'sample-1', buffer: MATERIAL } },
                },
            ];
            let materialEntered!: () => void;
            const preparingRoll = new Promise<void>((resolve) => {
                materialEntered = resolve;
            });
            let releaseMaterial!: () => void;
            const materialAnswer = new Promise<void>((resolve) => {
                releaseMaterial = resolve;
            });
            const lifecycle = transport.timelineSampleLifecycle;
            if (!lifecycle) {
                throw new Error('the protocol fixture must expose timeline leases');
            }
            let preparations = 0;
            const timelineSampleLifecycle = vi.fn(async (request: Parameters<typeof lifecycle>[0]) => {
                const answer = await lifecycle(request);
                if (request.action === 'prepare') {
                    preparations += 1;
                    if (preparations === 2) {
                        materialEntered();
                        await materialAnswer;
                    }
                }
                return answer;
            });
            mocks.availability = { available: true, transport: { ...transport, timelineSampleLifecycle } };
            let sentRollPosition: number | undefined;
            mocks.applyGraphCommands.mockImplementation(async ({ batch }) => {
                const wire = batch as NativeGraphWireBatch;
                const roll = wire.commands.find((command) => command.kind === 'set-transport' && command.playing);
                if (roll?.kind === 'set-transport') {
                    sentRollPosition = roll.positionSeconds;
                    expect(nativeLiveGraphSession.carriedStripIds.has('audio-1')).toBe(true);
                }
                return APPLIED;
            });
            const release = { contextSeconds: null as number | null };
            const webAudioRollingSince = vi.fn(() => release.contextSeconds);
            mocks.contextSeconds = 10;
            let joinTransport: Parameters<typeof startNativeLiveGraphSession>[0]['transport'];
            if (join === 'rolling') {
                joinTransport = { kind: 'rolling', anchoredAtContextSeconds: 10 };
            } else {
                joinTransport = { kind: 'held', webAudioRollingSince };
            }
            const starting = startNativeLiveGraphSession({
                positionSeconds: 2.5,
                transport: joinTransport,
                transportMaps: FLAT_MAPS,
                sampleRate: SAMPLE_RATE,
                monitor: 'audible',
            });
            try {
                await preparingRoll;
                expect(preparations).toBe(2);
                expect(sentRollPosition).toBeUndefined();
                expect(mocks.applyGraphCommands).toHaveBeenCalledTimes(1);
                expect(mocks.carriedClaims[0]).toEqual({ ids: ['audio-1'], appliesBefore: 0 });
                expect(mocks.carriedClaims.at(-1)).toEqual({ ids: ['audio-1'], appliesBefore: 1 });
                expect(nativeLiveGraphSession.carriedStripIds.has('audio-1')).toBe(true);
                expect(nativeLiveGraphSession.audibleCarrier).toBe(true);
                expect(webAudioRollingSince).not.toHaveBeenCalled();
                const claimsBeforeRoll = mocks.carriedClaims.length;
                release.contextSeconds = 10;
                mocks.contextSeconds = 10.4;
                releaseMaterial();
                await expect(starting).resolves.toMatchObject({ outcome: 'started' });
                expect(sentRollPosition).toBeCloseTo(2.9, 9);
                expect(nativeLiveAutomationWriter.pass?.entrySeconds).toBeCloseTo(2.9, 9);
                expect(mocks.carriedClaims).toHaveLength(claimsBeforeRoll);
                expect(nativeLiveGraphSession.rolling).toBe(true);
                if (join === 'released-held') {
                    expect(webAudioRollingSince).toHaveBeenCalledTimes(1);
                }
            } finally {
                releaseMaterial();
                await starting;
            }
        }
    );

    it('wraps the roll position inside the loop region the maps installed', async () => {
        // Web Audio wrapped at the seam during the start, so an engine rolled
        // past the loop end would be a whole loop away from what is sounding.
        mocks.contextSeconds = 10;
        mocks.mapsInstallSeconds = 0.08;

        await startNativeLiveGraphSession({
            positionSeconds: 2.95,
            transport: { kind: 'rolling', anchoredAtContextSeconds: 10 },
            transportMaps: LOOPED_MAPS_ONE_SECOND,
            sampleRate: SAMPLE_RATE,
        });

        const roll = appliedBatches()[1];
        expect(roll?.commands).toEqual([
            { kind: 'set-transport', playing: true, positionSeconds: expect.closeTo(2.03, 9) },
        ]);
    });

    it('leaves a roll unwrapped when the engine declined the region the maps requested', async () => {
        // The request said loop, and the engine answered that it will not wrap
        // — a region under its own floor is held, not honoured. Wrapping the
        // projection at a seam the engine plays straight through would aim the
        // roll a whole loop behind where the engine is about to be.
        mocks.contextSeconds = 10;
        mocks.mapsInstallSeconds = 0.08;
        mocks.setEngineTransportMaps.mockImplementationOnce((): Promise<SetEngineTransportMapsResult> => {
            mocks.contextSeconds += mocks.mapsInstallSeconds;
            return Promise.resolve({
                outcome: 'applied',
                applied: {
                    sampleRate: 48_000,
                    tempoSegments: 1,
                    timeSignatureSegments: 1,
                    loopEnabled: false,
                    admittedBatch: 1,
                },
            });
        });

        await startNativeLiveGraphSession({
            positionSeconds: 2.95,
            transport: { kind: 'rolling', anchoredAtContextSeconds: 10 },
            transportMaps: LOOPED_MAPS_ONE_SECOND,
            sampleRate: SAMPLE_RATE,
        });

        // 2.95 + 0.08, straight past the requested end at 3 — not the 2.03 the
        // same projection wraps to when the engine says it will honour it.
        expect(appliedBatches()[1]?.commands).toEqual([
            { kind: 'set-transport', playing: true, positionSeconds: expect.closeTo(3.03, 9) },
        ]);
    });

    it('parks a roll it could not read at the rolled position, not at the gesture', async () => {
        // The park exists to undo the roll, so it has to name the position the
        // roll actually carried: parking where the start was asked for would
        // leave the engine reporting a playhead the command never sent it to.
        mocks.contextSeconds = 10;
        mocks.mapsInstallSeconds = 0.08;
        mocks.applyGraphCommands
            .mockResolvedValueOnce(APPLIED)
            .mockResolvedValueOnce({ ...APPLIED, runtimeRevision: Number.NaN });

        await startNativeLiveGraphSession({
            positionSeconds: 2.5,
            transport: { kind: 'rolling', anchoredAtContextSeconds: 10 },
            transportMaps: FLAT_MAPS,
            sampleRate: SAMPLE_RATE,
        });

        expect(appliedBatches()[2]?.commands).toEqual([
            { kind: 'set-transport', playing: false, positionSeconds: expect.closeTo(2.58, 9), locate: false },
        ]);
        expect(nativeLiveGraphSession.rolling).toBe(false);
    });

    it('opens the automation pass once the engine is rolling, stamped with the roll’s own fence', async () => {
        // Topology, then the roll: the second batch carries the fence the
        // pass's snapshots are dated against, and the maps install's fence
        // (1) says nothing about it.
        mocks.applyGraphCommands.mockResolvedValueOnce(APPLIED).mockResolvedValueOnce({ ...APPLIED, admittedBatch: 6 });

        const result = await startHeldSession({
            positionSeconds: 2.5,
            transportMaps: FLAT_MAPS,
            sampleRate: SAMPLE_RATE,
        });

        expect(result).toMatchObject({ outcome: 'started' });
        // The headline path of pressing play on the native engine: a pass
        // opens where the transport rolled, proven against the roll's batch.
        expect(nativeLiveAutomationWriter.pass).toMatchObject({
            entrySeconds: 2.5,
            sampleRate: SAMPLE_RATE,
            provenAfterBatch: 6,
            looping: false,
        });
    });

    it('opens no automation pass when the roll is declined and the engine stays parked', async () => {
        mocks.applyGraphCommands.mockResolvedValueOnce(APPLIED).mockResolvedValueOnce({
            acceptance: 'rejected',
            application: 'not-applied',
            reason: 'command-queue-full',
        });

        const result = await startHeldSession({
            positionSeconds: 2.5,
            transportMaps: FLAT_MAPS,
            sampleRate: SAMPLE_RATE,
        });

        // A parked engine plays no automation because it plays nothing: the
        // session stands, and no pass opens over it.
        expect(result).toMatchObject({ outcome: 'started' });
        expect(nativeLiveGraphSession.rolling).toBe(false);
        expect(nativeLiveAutomationWriter.pass).toBeNull();
    });

    it('installs the transport maps outside the topology batch, and only once it is applied', async () => {
        await startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });

        // Tempo and meter have a different producer from the live topology, so
        // they travel as their own command. A batch carrying them would make
        // the graph's all-or-nothing fence decide whether the tempo applied.
        expect(appliedBatches().flatMap((batch) => batch.commands)).not.toContainEqual(
            expect.objectContaining({ kind: 'set-transport-maps' })
        );
        expect(mocks.setEngineTransportMaps).toHaveBeenCalledWith(FLAT_MAPS);
        expect(mocks.setEngineTransportMaps.mock.invocationCallOrder[0]).toBeGreaterThan(
            mocks.applyGraphCommands.mock.invocationCallOrder[0]!
        );
    });

    it('leaves the engine parked when the maps are declined, rather than rolling under a stale pair', async () => {
        mocks.programmeOverride = PLAYING_PROGRAMME;
        mocks.setEngineTransportMaps.mockResolvedValueOnce({ outcome: 'declined', reason: 'malformed maps' });

        const result = await startHeldSession({
            positionSeconds: 2.5,
            transportMaps: FLAT_MAPS,
            sampleRate: SAMPLE_RATE,
        });

        // Nothing between sessions clears the engine's maps or its loop region,
        // so a roll here would run this take under the previous take's tempo
        // map and wrap at a seam this arrangement no longer has.
        expect(appliedBatches()).toHaveLength(1);
        expect(appliedBatches()[0]?.commands).toContainEqual({
            kind: 'set-transport',
            playing: false,
            positionSeconds: 2.5,
        });
        // The session still stands — its topology is mirrored and its plugins
        // host, which is what stop, reposition and re-map need. What does not
        // stand is the carrier claim: a parked engine renders no frame, so the
        // strip it was handed goes back to Web Audio rather than sounding on
        // neither engine for the whole take.
        expect(mocks.carriedClaims.at(-1)?.ids).toEqual([]);
        expect(nativeLiveGraphSession.audibleCarrier).toBe(false);
        expect(mocks.notifyUser).toHaveBeenCalledTimes(1);
        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'Native audio engine did not start: malformed maps. ' +
                'Playing through Web Audio; external plugins are silent until it starts.',
            'warning'
        );
        expect(result).toMatchObject({ outcome: 'started' });
        expect(nativeLiveGraphSession.backend).not.toBeNull();
        expect(mocks.startPlayheadFeed).toHaveBeenCalled();
    });

    it('hands the carried strips back when the engine takes the topology but refuses to roll', async () => {
        // The roll is the last thing that can fail, and failing it is the worst
        // case of all: every strip is gated out of Web Audio for an engine that
        // then renders nothing.
        mocks.programmeOverride = PLAYING_PROGRAMME;
        mocks.applyGraphCommands.mockResolvedValueOnce(APPLIED).mockResolvedValueOnce({
            acceptance: 'rejected',
            application: 'not-applied',
            reason: 'command-queue-full',
        });

        const result = await startHeldSession({
            positionSeconds: 2.5,
            transportMaps: FLAT_MAPS,
            sampleRate: SAMPLE_RATE,
        });

        expect(nativeLiveGraphSession.rolling).toBe(false);
        expect(mocks.carriedClaims.at(-1)?.ids).toEqual([]);
        expect(nativeLiveGraphSession.audibleCarrier).toBe(false);
        expect(mocks.notifyUser).toHaveBeenCalledTimes(1);
        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'Native audio engine did not start: command-queue-full. ' +
                'Playing through Web Audio; external plugins are silent until it starts.',
            'warning'
        );
        expect(result).toMatchObject({ outcome: 'started' });
    });

    it('parks the engine when it cannot read the roll answer, rather than unwinding under a rolling engine', async () => {
        // The roll command is already across the bridge when the answer turns
        // out to be unreadable, so the engine may well be rolling and sounding
        // every carried strip. Letting that throw out would reopen the Web
        // Audio gates underneath it and the musician would hear every carried
        // track twice for the length of the take.
        mocks.programmeOverride = PLAYING_PROGRAMME;
        mocks.applyGraphCommands
            .mockResolvedValueOnce(APPLIED)
            .mockResolvedValueOnce({ ...APPLIED, runtimeRevision: Number.NaN });

        const result = await startHeldSession({
            positionSeconds: 2.5,
            transportMaps: FLAT_MAPS,
            sampleRate: SAMPLE_RATE,
        });

        // One batch past the roll, undoing it: without this the engine is left
        // rolling while every caller here believes it parked.
        expect(appliedBatches()[2]?.commands).toEqual([
            { kind: 'set-transport', playing: false, positionSeconds: 2.5, locate: false },
        ]);
        expect(nativeLiveGraphSession.rolling).toBe(false);
        expect(mocks.carriedClaims.at(-1)?.ids).toEqual([]);
        expect(nativeLiveGraphSession.audibleCarrier).toBe(false);
        expect(mocks.notifyUser).toHaveBeenCalledTimes(1);
        expect(mocks.notifyUser).toHaveBeenCalledWith(expect.stringContaining('malformed runtimeRevision'), 'warning');
        // A parked engine, not a failed start: the topology stands and the
        // handle is open, which is what stop and reposition still need.
        expect(result).toMatchObject({ outcome: 'started' });
    });

    it('hands the carried strips back when a step past the claim throws, and lets the error out', async () => {
        // An unwind is an exit like any other. One that left the gates shut
        // would silence every carried track with no session standing to account
        // for it, and no decline for a caller to read either.
        mocks.programmeOverride = PLAYING_PROGRAMME;
        const bridgeFailure = new Error('the bridge closed while installing the maps');
        mocks.setEngineTransportMaps.mockRejectedValueOnce(bridgeFailure);

        await expect(
            startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE })
        ).rejects.toBe(bridgeFailure);

        expect(mocks.carriedClaims).toEqual([
            { ids: ['audio-1'], appliesBefore: 0 },
            { ids: ['audio-1'], appliesBefore: 1 },
            { ids: [], appliesBefore: 1 },
        ]);
        expect(nativeLiveGraphSession.audibleCarrier).toBe(false);
    });

    it('does not install maps or open the playhead feed for a session that never started', async () => {
        mocks.availability = { available: false, reason: 'no desktop bridge (browser runtime)', runtime: 'browser' };

        await startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });

        expect(mocks.setEngineTransportMaps).not.toHaveBeenCalled();
        expect(mocks.startPlayheadFeed).not.toHaveBeenCalled();
    });

    it('opens the monitor by default, and says so on the wire', async () => {
        await startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });

        // The session is the carrier for every strip it can host (#3564), and a
        // shadowed engine writes true zeros at the device however full its
        // timeline is — so a shadowed default would gate those strips out of
        // Web Audio and sound them nowhere.
        expect(appliedBatches()[0]?.commands[0]).toEqual({ kind: 'set-monitor-shadow', shadowed: false });
        expect(nativeLiveGraphSession.monitorShadowed).toBe(false);
    });

    // A strip this engine carries leaves through the native device and never
    // crosses the Web Audio master node, so a session opened at unity would
    // play those tracks hot against every strip Web Audio is still sounding.
    it('opens at the level the master fader is standing at', async () => {
        masterGainState.gain = 0.35;

        await startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });

        // In the opening group, ahead of every strip it governs, so the first
        // block this session renders is already at the fader's level.
        expect(appliedBatches()[0]?.commands[2]).toEqual({ kind: 'set-master-gain', gain: 0.35 });
    });

    it('shadows the monitor only when the caller asks for a silent mirror', async () => {
        await startHeldSession({
            positionSeconds: 0,
            transportMaps: FLAT_MAPS,
            sampleRate: SAMPLE_RATE,
            monitor: 'shadowed',
        });

        expect(appliedBatches()[0]?.commands[0]).toEqual({ kind: 'set-monitor-shadow', shadowed: true });
        expect(nativeLiveGraphSession.monitorShadowed).toBe(true);
    });

    it('puts a clip’s material in the sample pool before the batch that names it', async () => {
        // The native side refuses a `schedule-clip` whose sample the pool does
        // not hold, and refuses the whole batch with it — so a session that
        // applied first would start with no topology at all.
        mocks.topologyOverride = [
            {
                ...SCHEDULED_CLIP,
                playback: { ...SCHEDULED_CLIP.playback, source: { sourceId: 'sample-1', buffer: MATERIAL } },
            },
            { kind: 'set-transport', playing: false, positionSeconds: 0 },
        ];

        await startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });

        expect(mocks.wireCalls).toEqual(['register:sample-1', 'apply', 'apply']);
    });

    it('does not re-send material the pool already holds, so the gesture pays nothing', async () => {
        mocks.topologyOverride = [
            {
                ...SCHEDULED_CLIP,
                playback: { ...SCHEDULED_CLIP.playback, source: { sourceId: 'sample-1', buffer: MATERIAL } },
            },
            { kind: 'set-transport', playing: false, positionSeconds: 0 },
        ];
        await startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });
        mocks.wireCalls = [];

        await startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });

        expect(mocks.wireCalls.filter((call) => call.startsWith('register:'))).toEqual([]);
    });

    it('is not the audible carrier while nothing is scheduled', async () => {
        await startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });

        // The project holds one bare track with no clip and no plugin, so the
        // live topology carries no strip natively and this engine has nothing
        // to sound whatever its monitor says.
        expect(nativeLiveGraphSession.audibleCarrier).toBe(false);
    });

    it('is not the audible carrier for a shadowed session however many strips it carries', async () => {
        mocks.topologyOverride = [CARRIED_STRIP, { kind: 'set-transport', playing: false, positionSeconds: 0 }];

        await startHeldSession({
            positionSeconds: 0,
            transportMaps: FLAT_MAPS,
            sampleRate: SAMPLE_RATE,
            monitor: 'shadowed',
        });

        // The half a carried-strips reading alone gets wrong: this engine holds
        // the whole mix and is audible nowhere, so a cursor drawn from it would
        // leave the mix a musician is actually hearing.
        expect(nativeLiveGraphSession.audibleCarrier).toBe(false);
    });

    it('becomes the audible carrier once a carried strip meets an open monitor', async () => {
        mocks.topologyOverride = [CARRIED_STRIP, { kind: 'set-transport', playing: false, positionSeconds: 0 }];

        await startHeldSession({
            positionSeconds: 0,
            transportMaps: FLAT_MAPS,
            sampleRate: SAMPLE_RATE,
            monitor: 'audible',
        });

        // Both halves, and only both. The strip is carried with no clip on it
        // at all — which is exactly a track whose only voice is a hosted plugin
        // the engine holds, and the case a has-clips reading called silent.
        expect(nativeLiveGraphSession.audibleCarrier).toBe(true);
    });

    it('is not the audible carrier for a clip on a strip the engine was not told to sound', async () => {
        mocks.topologyOverride = [SCHEDULED_CLIP, { kind: 'set-transport', playing: false, positionSeconds: 0 }];

        await startHeldSession({
            positionSeconds: 0,
            transportMaps: FLAT_MAPS,
            sampleRate: SAMPLE_RATE,
            monitor: 'audible',
        });

        // Web Audio still owns that strip, so what the native engine renders of
        // this clip reaches no output. Reading the session as the carrier would
        // move the cursor onto a transport nobody hears.
        expect(nativeLiveGraphSession.audibleCarrier).toBe(false);
    });

    it('claims the strips it is about to sound before the batch that sounds them', async () => {
        // Web Audio renders every strip whatever the gates say, so an early
        // claim costs a reopened gate at worst. A claim made after the apply
        // leaves the strips open across the whole bridge round trip while the
        // native engine is already sounding them, which is a doubled mix.
        mocks.programmeOverride = PLAYING_PROGRAMME;

        await startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });

        expect(mocks.carriedClaims[0]).toEqual({ ids: ['audio-1'], appliesBefore: 0 });
    });

    it('records the strips it claimed, and gives them all back at the stop', async () => {
        // The automation tick asks this set whether the native engine or Web
        // Audio owns a hosted plugin's parameters (#3568). Never recorded, it
        // answers no and every moving parameter is written down both routes.
        // Left standing past the stop, it answers yes for a session that no
        // longer exists and the parameter stops following its lane.
        mocks.programmeOverride = PLAYING_PROGRAMME;

        await startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });

        expect([...nativeLiveGraphSession.carriedStripIds]).toEqual(['audio-1']);

        await stopNativeLiveGraphSession({ positionSeconds: 8 });

        expect([...nativeLiveGraphSession.carriedStripIds]).toEqual([]);
    });

    it.each([0, 0.5])(
        'writes realized EQ on the routed bus, send return and Master with send level %s',
        async (sendLevel) => {
            const eqDevice = (id: string): Device => ({
                id,
                name: 'EQ',
                type: 'builtin-eq',
                bypassed: false,
                parameterValues: {},
            });
            const routed = { trackId: 'routed', deviceId: 'routed-eq' };
            const sendReturn = { trackId: 'return', deviceId: 'return-eq' };
            const master = { trackId: 'master', deviceId: 'master-eq' };
            const nativeTargets = [routed, sendReturn, master];
            const bypassTargets = [sendReturn, master];
            mocks.programmeOverride = PLAYING_PROGRAMME;
            vi.mocked(audioEngine.updateDeviceParam).mockClear();
            vi.mocked(audioEngine.updateDeviceBypass).mockClear();
            trackStore.set({
                tracks: [
                    createTrack({ id: 'audio-1', outputId: routed.trackId }),
                    createTrack({
                        id: routed.trackId,
                        kind: 'bus',
                        outputId: master.trackId,
                        sends: [{ busId: sendReturn.trackId, level: sendLevel, preFader: false }],
                        devices: [eqDevice(routed.deviceId), eqDevice('omitted-eq')],
                    }),
                    createTrack({
                        id: sendReturn.trackId,
                        kind: 'bus',
                        outputId: master.trackId,
                        devices: [eqDevice(sendReturn.deviceId)],
                    }),
                    createTrack({ id: master.trackId, kind: 'master', devices: [eqDevice(master.deviceId)] }),
                    createTrack({ id: 'idle', kind: 'bus', outputId: master.trackId, devices: [eqDevice('idle-eq')] }),
                ],
                selectedTrackId: null,
                ghostClips: [],
            });
            mocks.applyGraphCommands.mockResolvedValueOnce({
                ...APPLIED,
                reports: [
                    { kind: 'track', id: 'audio-1', deviceIds: [] },
                    { kind: 'bus', id: routed.trackId, deviceIds: [routed.deviceId] },
                    { kind: 'bus', id: sendReturn.trackId, deviceIds: [sendReturn.deviceId] },
                    { kind: 'track', id: master.trackId, deviceIds: [master.deviceId] },
                    { kind: 'bus', id: 'idle', deviceIds: ['idle-eq'] },
                ],
            });

            const result = await startHeldSession({
                positionSeconds: 0,
                transportMaps: FLAT_MAPS,
                sampleRate: SAMPLE_RATE,
            });
            expect(result.outcome).toBe('started');
            expect(mocks.setNativeCarriedTracks).toHaveBeenLastCalledWith(new Set(['audio-1']));
            expect(isDeviceCarriedByNativeSession(master.trackId, master.deviceId)).toBe(false);
            expect(topologyWireCommands()).toContainEqual({
                kind: 'add-send',
                trackId: routed.trackId,
                busId: sendReturn.trackId,
                tap: 'post-fader',
                level: sendLevel,
            });

            for (const { trackId, deviceId } of [
                ...nativeTargets,
                { trackId: routed.trackId, deviceId: 'omitted-eq' },
                { trackId: 'idle', deviceId: 'idle-eq' },
            ]) {
                updateDeviceParam(trackId, deviceId, 'eq-high-gain', -6);
                expect(audioEngine.updateDeviceParam).toHaveBeenCalledWith(trackId, deviceId, 'eq-high-gain', -6);
            }
            for (const { trackId, deviceId } of bypassTargets) {
                updateDeviceBypass(trackId, deviceId, true);
                expect(audioEngine.updateDeviceBypass).toHaveBeenCalledWith(trackId, deviceId, true);
            }
            await nativeLiveGraphSession.pending;

            const writes = mocks.applyGraphCommands.mock.calls
                .flatMap(([input]) => (input.batch as NativeGraphWireBatch).commands)
                .filter((command) => command.kind === 'set-device-parameters' || command.kind === 'set-device-bypass');
            expect(writes).toEqual([
                ...nativeTargets.map((target) => ({
                    kind: 'set-device-parameters',
                    ...target,
                    values: { high_gain: -6 },
                })),
                ...bypassTargets.map((target) => ({ kind: 'set-device-bypass', ...target, bypassed: true })),
            ]);

            await stopNativeLiveGraphSession({ positionSeconds: 0 });
            expect(mocks.setNativeCarriedTracks).toHaveBeenLastCalledWith(new Set());
            expect(isDeviceCarriedByNativeSession(master.trackId, master.deviceId, 'signal-path')).toBe(false);
        }
    );

    it('parks before another queued send edit and seeds same-id edges from the replacement topology', async () => {
        const source = createTrack({ id: 'receiving', kind: 'bus' });
        const destination = createTrack({ id: 'return', kind: 'bus' });
        const publishLevel = (level: number) =>
            trackStore.set({
                tracks: [
                    createTrack({ id: 'audio-1', outputId: source.id }),
                    { ...source, sends: [{ busId: destination.id, preFader: false, level }] },
                    destination,
                ],
                selectedTrackId: null,
                ghostClips: [],
            });
        const play = () => startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });
        const pumpAt = (positionSeconds: number, writerEpoch: number) =>
            pumpNativeLiveAutomationWriter({ positionSeconds, loopWraps: 0, batchesApplied: 20, writerEpoch });
        const sendWrites = () =>
            appliedBatches()
                .flatMap((batch) => batch.commands)
                .flatMap((command) =>
                    command.kind === 'write-parameter' && command.target.kind === 'track-send-level' ? [command] : []
                );
        const target = { kind: 'track-send-level', trackId: source.id, busId: destination.id };
        const zeroAt = (seconds: number) => ({
            kind: 'write-parameter',
            target,
            write: { shape: 'ramp-to', startTime: seconds, landTime: seconds, value: 0 },
        });
        mocks.programmeOverride = PLAYING_PROGRAMME;
        publishLevel(0.5);
        expect((await play()).outcome).toBe('started');
        await vi.waitFor(() => expect(nativeLiveAutomationWriter.inFlightEpoch).toBeNull());
        const outgoingEpoch = nativeLiveAutomationWriter.epoch;

        const admission = Promise.withResolvers<typeof APPLIED>();
        mocks.applyGraphCommands.mockImplementationOnce(() => admission.promise);
        publishLevel(0);
        const outgoing = pumpAt(960 / SAMPLE_RATE, outgoingEpoch);
        try {
            await vi.waitFor(() => expect(sendWrites()).toEqual([zeroAt(0.02)]));
            const stopped = stopNativeLiveGraphSession({ positionSeconds: 0.03 });
            publishLevel(0.4);
            await pumpAt(1440 / SAMPLE_RATE, outgoingEpoch);
            admission.resolve(APPLIED);
            expect(await stopped).toEqual({ outcome: 'stopped' });
            expect((await play()).outcome).toBe('started');
            await vi.waitFor(() => expect(nativeLiveAutomationWriter.inFlightEpoch).toBeNull());
        } finally {
            admission.resolve(APPLIED);
            await outgoing;
        }
        expect(topologyBatches()).toHaveLength(2);
        expect(topologyBatches()[1]?.commands).toContainEqual({
            kind: 'add-send',
            trackId: source.id,
            busId: destination.id,
            tap: 'post-fader',
            level: 0.4,
        });
        expect(sendWrites()).toEqual([zeroAt(0.02)]);
        expect(nativeLiveAutomationWriter.epoch).not.toBe(outgoingEpoch);
        publishLevel(0);
        await pumpAt(1920 / SAMPLE_RATE, nativeLiveAutomationWriter.epoch);
        expect(sendWrites()).toEqual([zeroAt(0.02), zeroAt(0.04)]);
    });

    it('leaves Web Audio ungated until this engine has rendered the admitted native input', async () => {
        trackStore.set({
            tracks: [createTrack({ id: 'mic', inputMonitoring: 'on' })],
            selectedTrackId: null,
            ghostClips: [],
        });
        vi.mocked(readSettledDefaultMonitorTrackIds).mockReturnValue(['mic']);
        const engineIncarnation = '12345678-1234-4234-8234-123456789abc:1';
        const engine = { ...rollingReading(0), playing: false, engineIncarnation, inputMonitorReady: true };
        const firstCallback = Promise.withResolvers<EngineTransportPosition>();
        const requestedCallback = Promise.withResolvers<void>();
        vi.mocked(getEngineTransportPosition)
            .mockResolvedValueOnce({ ...engine, batchesApplied: 4 })
            .mockImplementationOnce(() => {
                requestedCallback.resolve();
                return firstCallback.promise;
            });
        mocks.applyGraphCommands.mockResolvedValueOnce({ ...APPLIED, engineIncarnation, admittedBatch: 5 });

        const started = startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });
        await requestedCallback.promise;
        expect(topologyWireCommands()).toContainEqual({
            kind: 'set-track-input-monitoring',
            trackId: 'mic',
            enabled: true,
        });
        expect(topologyWireCommands()[0]).toEqual({ kind: 'set-monitor-shadow', shadowed: true });
        expect(mocks.setNativeCarriedTracks).not.toHaveBeenCalled();

        firstCallback.resolve({ ...engine, batchesApplied: 5 });
        await expect(started).resolves.toMatchObject({ outcome: 'started' });
        expect(mocks.setNativeCarriedTracks).toHaveBeenLastCalledWith(new Set(['mic']));
        expect(appliedBatches().at(-1)?.commands).toEqual([
            { kind: 'set-monitor-shadow', shadowed: false },
            { kind: 'set-transport', playing: true, positionSeconds: 0, locate: false },
        ]);

        const retiredCallback = Promise.withResolvers<EngineTransportPosition>();
        const queriedStop = Promise.withResolvers<void>();
        vi.mocked(getEngineTransportPosition).mockImplementationOnce(() => {
            queriedStop.resolve();
            return retiredCallback.promise;
        });
        mocks.applyGraphCommands.mockResolvedValueOnce({ ...APPLIED, engineIncarnation, admittedBatch: 8 });
        const stopped = stopNativeLiveGraphSession({ positionSeconds: 1 });
        await queriedStop.promise;
        expect(mocks.setNativeCarriedTracks).toHaveBeenLastCalledWith(new Set(['mic']));
        expect(appliedBatches().at(-1)?.commands).toEqual([
            { kind: 'set-transport', playing: false, positionSeconds: 1 },
            { kind: 'set-track-input-monitoring', trackId: 'mic', enabled: false },
        ]);
        retiredCallback.resolve({ ...engine, batchesApplied: 8, inputMonitorReady: false });
        await expect(stopped).resolves.toEqual({ outcome: 'stopped' });
        expect(mocks.setNativeCarriedTracks).toHaveBeenLastCalledWith(new Set());
    });

    it('releases the Web Audio gate when an input is retargeted during native playback', async () => {
        trackStore.set({
            tracks: [createTrack({ id: 'mic', inputMonitoring: 'on' })],
            selectedTrackId: null,
            ghostClips: [],
        });
        vi.mocked(readSettledDefaultMonitorTrackIds).mockReturnValue(['mic']);
        const engineIncarnation = '12345678-1234-4234-8234-123456789abc:1';
        mocks.applyGraphCommands.mockResolvedValueOnce({ ...APPLIED, engineIncarnation, admittedBatch: 5 });
        vi.mocked(getEngineTransportPosition).mockResolvedValue({
            ...rollingReading(0),
            playing: false,
            engineIncarnation,
            batchesApplied: 10,
            inputMonitorReady: true,
        });

        await startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });
        expect(mocks.setNativeCarriedTracks).toHaveBeenLastCalledWith(new Set(['mic']));
        const previousDevices = audioDeviceStore.value;
        try {
            mocks.applyGraphCommands.mockResolvedValueOnce({ ...APPLIED, engineIncarnation, admittedBatch: 8 });
            setInputDevice('another-microphone');
            await nativeLiveGraphSession.pending;
            expect(nativeLiveGraphSession.inputMonitorTrackIds).toEqual([]);
            expect(mocks.setNativeCarriedTracks).toHaveBeenLastCalledWith(new Set());
        } finally {
            audioDeviceStore.set(previousDevices);
        }
    });

    it('releases only the retargeted carrier after monitoring was turned off', async () => {
        const playback = PLAYING_PROGRAMME.playbacksByStripId.get('audio-1')?.[0];
        if (!playback) {
            throw new Error('the programme fixture must expose its audio playback');
        }
        mocks.programmeOverride = {
            ...PLAYING_PROGRAMME,
            playbacksByStripId: new Map([
                ['mic', [{ ...playback, trackId: 'mic' }]],
                ['other', [{ ...playback, trackId: 'other' }]],
            ]),
        };
        trackStore.set({
            tracks: [createTrack({ id: 'mic', inputMonitoring: 'on' }), createTrack({ id: 'other' })],
            selectedTrackId: null,
            ghostClips: [],
        });
        vi.mocked(readSettledDefaultMonitorTrackIds).mockReturnValue(['mic']);
        const engineIncarnation = '12345678-1234-4234-8234-123456789abc:1';
        const engine = {
            ...rollingReading(0),
            playing: false,
            engineIncarnation,
            batchesApplied: 10,
            inputMonitorReady: true,
        };
        mocks.applyGraphCommands.mockResolvedValueOnce({ ...APPLIED, engineIncarnation, admittedBatch: 5 });
        vi.mocked(getEngineTransportPosition).mockResolvedValue(engine);
        await startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });
        expect(mocks.setNativeCarriedTracks).toHaveBeenLastCalledWith(new Set(['mic', 'other']));

        stopTrackInputMonitoring('mic');
        await nativeLiveGraphSession.pending;
        expect(nativeLiveGraphSession.inputMonitorTrackIds).toEqual([]);
        expect(appliedBatches().at(-1)?.commands).toEqual([
            { kind: 'set-track-input-monitoring', trackId: 'mic', enabled: false },
        ]);
        expect(mocks.setNativeCarriedTracks).toHaveBeenLastCalledWith(new Set(['mic', 'other']));

        const callback = Promise.withResolvers<EngineTransportPosition>();
        const requestedCallback = Promise.withResolvers<void>();
        vi.mocked(getEngineTransportPosition).mockImplementationOnce(() => {
            requestedCallback.resolve();
            return callback.promise;
        });
        mocks.applyGraphCommands.mockResolvedValueOnce({ ...APPLIED, engineIncarnation, admittedBatch: 8 });
        retireNativeInputMonitoring('mic', 'retarget');
        await vi.waitFor(() =>
            expect(appliedBatches().at(-1)?.commands).toEqual([{ kind: 'release-track-input-carrier', trackId: 'mic' }])
        );
        await requestedCallback.promise;
        expect(mocks.setNativeCarriedTracks).toHaveBeenLastCalledWith(new Set(['mic', 'other']));
        callback.resolve(engine);
        await nativeLiveGraphSession.pending;
        expect(mocks.setNativeCarriedTracks).toHaveBeenLastCalledWith(new Set(['other']));
        expect(nativeLiveGraphSession.inputMonitorTrackIds).toEqual([]);
    });

    it.each([false, true])('hands a default On grant back after Off (pending: %s)', async (offPending) => {
        const playback = PLAYING_PROGRAMME.playbacksByStripId.get('audio-1')?.[0];
        if (!playback) {
            throw new Error('the programme fixture must expose its audio playback');
        }
        mocks.programmeOverride = {
            ...PLAYING_PROGRAMME,
            playbacksByStripId: new Map([
                ['mic', [{ ...playback, trackId: 'mic' }]],
                ['other', [{ ...playback, trackId: 'other' }]],
            ]),
        };
        trackStore.set({
            tracks: [createTrack({ id: 'mic', inputMonitoring: 'on' }), createTrack({ id: 'other' })],
            selectedTrackId: null,
            ghostClips: [],
        });
        setInputMonitoringProjectAccess({
            captureRootIdentity: () => 'root',
            hasTrack: () => false,
            readTrack: () => null,
            subscribe: () => () => undefined,
        });
        vi.mocked(readSettledDefaultMonitorTrackIds).mockReturnValue(['mic']);
        const engineIncarnation = '12345678-1234-4234-8234-123456789abc:1';
        const engine = {
            ...rollingReading(0),
            playing: false,
            engineIncarnation,
            batchesApplied: 10,
            inputMonitorReady: true,
        };
        mocks.applyGraphCommands.mockResolvedValueOnce({ ...APPLIED, engineIncarnation, admittedBatch: 5 });
        vi.mocked(getEngineTransportPosition).mockResolvedValue(engine);
        await startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });
        expect(mocks.setNativeCarriedTracks).toHaveBeenLastCalledWith(new Set(['mic', 'other']));
        const batchCount = appliedBatches().length;
        vi.mocked(startInputMonitoringRepo).mockResolvedValueOnce(true);
        expect(await startInputMonitoring('mic', null)).toBe(true);
        await nativeLiveGraphSession.pending;
        expect(appliedBatches()).toHaveLength(batchCount);
        const offReply = Promise.withResolvers<typeof APPLIED>();
        const offRequested = Promise.withResolvers<void>();
        if (offPending) {
            mocks.applyGraphCommands.mockImplementationOnce(() => {
                offRequested.resolve();
                return offReply.promise;
            });
        }
        stopTrackInputMonitoring('mic');
        if (offPending) {
            await offRequested.promise;
        } else {
            await nativeLiveGraphSession.pending;
        }
        expect(nativeLiveGraphSession.inputMonitorTrackIds).toEqual(offPending ? ['mic'] : []);
        expect(mocks.setNativeCarriedTracks).toHaveBeenLastCalledWith(new Set(['mic', 'other']));
        vi.mocked(startInputMonitoringRepo).mockResolvedValueOnce(false);
        expect(await startInputMonitoring('mic', null)).toBe(false);
        const staleGrant = Promise.withResolvers<boolean>();
        vi.mocked(startInputMonitoringRepo).mockReturnValueOnce(staleGrant.promise);
        const stale = startInputMonitoring('mic', null);
        stopTrackInputMonitoring('mic');
        staleGrant.resolve(true);
        expect(await stale).toBe(true);
        expect(mocks.setNativeCarriedTracks).toHaveBeenLastCalledWith(new Set(['mic', 'other']));
        const callback = Promise.withResolvers<EngineTransportPosition>();
        const requested = Promise.withResolvers<void>();
        vi.mocked(getEngineTransportPosition).mockImplementationOnce(() => {
            requested.resolve();
            return callback.promise;
        });
        mocks.applyGraphCommands.mockResolvedValueOnce({ ...APPLIED, engineIncarnation, admittedBatch: 8 });
        vi.mocked(startInputMonitoringRepo).mockResolvedValueOnce(true);
        expect(await startInputMonitoring('mic', null)).toBe(true);
        if (offPending) {
            offReply.resolve(APPLIED);
        }
        await vi.waitFor(() =>
            expect(appliedBatches().at(-1)?.commands).toEqual([{ kind: 'release-track-input-carrier', trackId: 'mic' }])
        );
        await requested.promise;
        expect(mocks.setNativeCarriedTracks).toHaveBeenLastCalledWith(new Set(['mic', 'other']));
        callback.resolve(engine);
        await nativeLiveGraphSession.pending;
        expect(mocks.setNativeCarriedTracks).toHaveBeenLastCalledWith(new Set(['other']));
    });

    it('keeps the Web input when readiness belongs to a different native engine', async () => {
        trackStore.set({
            tracks: [createTrack({ id: 'mic', inputMonitoring: 'on' })],
            selectedTrackId: null,
            ghostClips: [],
        });
        vi.mocked(readSettledDefaultMonitorTrackIds).mockReturnValue(['mic']);
        mocks.applyGraphCommands.mockResolvedValueOnce({
            ...APPLIED,
            engineIncarnation: '12345678-1234-4234-8234-123456789abc:1',
            admittedBatch: 5,
        });
        vi.mocked(getEngineTransportPosition).mockResolvedValueOnce({
            ...rollingReading(0),
            playing: false,
            engineIncarnation: '12345678-1234-4234-8234-123456789abc:2',
            batchesApplied: 5,
            inputMonitorReady: true,
        });

        const result = await startHeldSession({
            positionSeconds: 0,
            transportMaps: FLAT_MAPS,
            sampleRate: SAMPLE_RATE,
        });
        expect(result.outcome).toBe('started');
        expect(appliedBatches()[1]?.replaceTopology).toBe(true);
        expect(appliedBatches()[1]?.commands).not.toContainEqual({
            kind: 'set-track-input-monitoring',
            trackId: 'mic',
            enabled: true,
        });
        expect(mocks.setNativeCarriedTracks).toHaveBeenLastCalledWith(new Set());
        expect(nativeLiveGraphSession.inputMonitorTrackIds).toEqual([]);
    });

    it('releases staged native input when the fallback topology is refused', async () => {
        trackStore.set({
            tracks: [createTrack({ id: 'mic', inputMonitoring: 'on' })],
            selectedTrackId: null,
            ghostClips: [],
        });
        vi.mocked(readSettledDefaultMonitorTrackIds).mockReturnValue(['mic']);
        mocks.applyGraphCommands
            .mockResolvedValueOnce({
                ...APPLIED,
                engineIncarnation: '12345678-1234-4234-8234-123456789abc:1',
                admittedBatch: 5,
            })
            .mockResolvedValueOnce({
                acceptance: 'rejected',
                application: 'not-applied',
                reason: 'fallback topology refused',
            });
        vi.mocked(getEngineTransportPosition).mockResolvedValueOnce({
            ...rollingReading(0),
            playing: false,
            engineIncarnation: '12345678-1234-4234-8234-123456789abc:2',
            batchesApplied: 5,
            inputMonitorReady: true,
        });

        const result = await startHeldSession({
            positionSeconds: 0,
            transportMaps: FLAT_MAPS,
            sampleRate: SAMPLE_RATE,
        });
        expect(result).toEqual({ outcome: 'declined', reason: 'fallback topology refused' });
        expect(appliedBatches()).toHaveLength(3);
        expect(appliedBatches()[0]?.commands).toContainEqual({
            kind: 'set-track-input-monitoring',
            trackId: 'mic',
            enabled: true,
        });
        expect(appliedBatches()[1]?.replaceTopology).toBe(true);
        expect(appliedBatches()[1]?.commands).not.toContainEqual({
            kind: 'set-track-input-monitoring',
            trackId: 'mic',
            enabled: true,
        });
        expect(appliedBatches()[2]?.commands).toEqual([
            { kind: 'set-track-input-monitoring', trackId: 'mic', enabled: false },
        ]);
        expect(mocks.setNativeCarriedTracks).toHaveBeenLastCalledWith(new Set());
        expect(nativeLiveGraphSession.inputMonitorTrackIds).toEqual([]);
        expect(nativeLiveGraphSession.backend).toBeNull();
        expect(mocks.openedBackends.map((backend) => backend.disposed)).toEqual([true]);
    });

    it('retains refused staged input cleanup until the orphan park succeeds', async () => {
        trackStore.set({
            tracks: [createTrack({ id: 'mic', inputMonitoring: 'on' })],
            selectedTrackId: null,
            ghostClips: [],
        });
        vi.mocked(readSettledDefaultMonitorTrackIds).mockReturnValue(['mic']);
        const busy = { acceptance: 'rejected', application: 'not-applied', reason: 'busy' };
        mocks.applyGraphCommands
            .mockResolvedValueOnce({
                ...APPLIED,
                engineIncarnation: '12345678-1234-4234-8234-123456789abc:1',
                admittedBatch: 5,
            })
            .mockResolvedValueOnce({ ...busy, reason: 'fallback refused' })
            .mockResolvedValueOnce(busy)
            .mockResolvedValueOnce(busy)
            .mockResolvedValueOnce(APPLIED);
        vi.mocked(getEngineTransportPosition).mockResolvedValueOnce({
            ...rollingReading(0),
            playing: false,
            engineIncarnation: '12345678-1234-4234-8234-123456789abc:2',
            batchesApplied: 5,
            inputMonitorReady: true,
        });
        const result = await startHeldSession({
            positionSeconds: 0,
            transportMaps: FLAT_MAPS,
            sampleRate: SAMPLE_RATE,
        });
        expect(result).toEqual({ outcome: 'declined', reason: 'fallback refused' });
        expect(nativeLiveGraphSession.backend).toBeNull();
        expect(nativeLiveGraphSession.orphanedBackend).not.toBeNull();
        expect(nativeLiveGraphSession.inputMonitorTrackIds).toEqual(['mic']);
        expect(mocks.setNativeCarriedTracks).toHaveBeenLastCalledWith(new Set());
        expect(mocks.openedBackends.map((backend) => backend.disposed)).toEqual([false]);
        expect(mocks.startLivenessWatch).toHaveBeenCalled();
        await parkOrphanedNativeEngine();
        expect(appliedBatches().at(-1)?.commands).toEqual([
            { kind: 'release-live-holds' },
            { kind: 'set-transport', playing: false, positionSeconds: 0 },
            { kind: 'set-track-input-monitoring', trackId: 'mic', enabled: false },
        ]);
        expect(nativeLiveGraphSession.orphanedBackend).not.toBeNull();
        expect(mocks.openedBackends.map((backend) => backend.disposed)).toEqual([false]);
        await parkOrphanedNativeEngine();
        expect(nativeLiveGraphSession.orphanedBackend).toBeNull();
        expect(nativeLiveGraphSession.inputMonitorTrackIds).toEqual([]);
        expect(mocks.openedBackends.map((backend) => backend.disposed)).toEqual([true]);
        expect(mocks.setNativeCarriedTracks).toHaveBeenLastCalledWith(new Set());
    });

    it('releases a monitor introduced by the rebound topology when its NAM drain fails', async () => {
        attachReportedInstancesInStore();
        trackStore.set({
            tracks: [createTrack({ id: 'mic', inputMonitoring: 'on' })],
            selectedTrackId: null,
            ghostClips: [],
        });
        vi.mocked(readSettledDefaultMonitorTrackIds).mockReturnValue(['mic']);
        const receipt = {
            trackId: 'mic',
            deviceId: 'd-nam',
            engineId: '1',
            targetGeneration: '42',
            requestId: 'rebound',
            contentHash: 'a'.repeat(64),
        };
        let projections = 0;
        mocks.onTopologyProjection.mockImplementation(() => {
            projections += 1;
            if (projections === 1) {
                mocks.topologyOverride = [{ ...CARRIED_STRIP, trackId: 'mic' }];
            } else {
                mocks.topologyOverride = [
                    {
                        ...CARRIED_STRIP,
                        trackId: 'mic',
                        devices: [
                            {
                                id: 'd-nam',
                                name: 'Grinder',
                                type: 'grinder',
                                bypassed: false,
                                parameterValues: {},
                                grinderModel: {
                                    requestId: 'rebound',
                                    modelJson:
                                        '{"architecture":"Linear","config":{"receptive_field":1,"bias":false},"weights":[0.5]}',
                                },
                            },
                        ],
                    },
                    { kind: 'set-track-input-monitoring', trackId: 'mic', enabled: true },
                ];
            }
        });
        mocks.applyGraphCommands
            .mockResolvedValueOnce({ ...APPLIED, attachedPlugins: [{ instanceId: 'i1' }] })
            .mockResolvedValueOnce({ ...APPLIED, admittedBatch: 7, engineId: '1', grinderModels: [receipt] });
        vi.mocked(getEngineTransportPosition).mockResolvedValueOnce({
            ...rollingReading(0),
            running: false,
            engineId: '1',
        });
        const result = await startHeldSession({
            positionSeconds: 0,
            transportMaps: FLAT_MAPS,
            sampleRate: SAMPLE_RATE,
        });
        expect(result).toEqual({ outcome: 'declined', reason: 'Native NAM engine changed or stopped during drain' });
        expect(appliedBatches()[0]?.commands).not.toContainEqual({
            kind: 'set-track-input-monitoring',
            trackId: 'mic',
            enabled: true,
        });
        expect(appliedBatches()[1]?.commands).toContainEqual({
            kind: 'set-track-input-monitoring',
            trackId: 'mic',
            enabled: true,
        });
        expect(appliedBatches()[2]?.commands).toEqual([
            { kind: 'set-track-input-monitoring', trackId: 'mic', enabled: false },
        ]);
        expect(nativeLiveGraphSession.backend).toBeNull();
        expect(nativeLiveGraphSession.inputMonitorTrackIds).toEqual([]);
        expect(mocks.openedBackends.map((backend) => backend.disposed)).toEqual([true]);
        expect(mocks.setNativeCarriedTracks).toHaveBeenLastCalledWith(new Set());
    });

    it('retains staged input when a NAM drain fails after topology application', async () => {
        trackStore.set({
            tracks: [createTrack({ id: 'mic', inputMonitoring: 'on' })],
            selectedTrackId: null,
            ghostClips: [],
        });
        vi.mocked(readSettledDefaultMonitorTrackIds).mockReturnValue(['mic']);
        const receipt = {
            trackId: 'mic',
            deviceId: 'd-nam',
            engineId: '1',
            targetGeneration: '42',
            requestId: 'drain',
            contentHash: 'a'.repeat(64),
        };
        mocks.topologyOverride = [
            {
                ...CARRIED_STRIP,
                trackId: 'mic',
                devices: [
                    {
                        id: 'd-nam',
                        name: 'Grinder',
                        type: 'grinder',
                        bypassed: false,
                        parameterValues: {},
                        grinderModel: {
                            requestId: 'drain',
                            modelJson:
                                '{"architecture":"Linear","config":{"receptive_field":1,"bias":false},"weights":[0.5]}',
                        },
                    },
                ],
            },
            { kind: 'set-track-input-monitoring', trackId: 'mic', enabled: true },
        ];
        mocks.applyGraphCommands
            .mockResolvedValueOnce({ ...APPLIED, admittedBatch: 7, engineId: '1', grinderModels: [receipt] })
            .mockResolvedValueOnce({ acceptance: 'rejected', application: 'not-applied', reason: 'busy' });
        vi.mocked(getEngineTransportPosition).mockResolvedValueOnce({
            ...rollingReading(0),
            running: false,
            engineId: '1',
        });
        const result = await startHeldSession({
            positionSeconds: 0,
            transportMaps: FLAT_MAPS,
            sampleRate: SAMPLE_RATE,
        });
        expect(result).toEqual({ outcome: 'declined', reason: 'Native NAM engine changed or stopped during drain' });
        expect(appliedBatches()[1]?.commands).toEqual([
            { kind: 'set-track-input-monitoring', trackId: 'mic', enabled: false },
        ]);
        expect(nativeLiveGraphSession.backend).toBeNull();
        expect(nativeLiveGraphSession.orphanedBackend).not.toBeNull();
        expect(nativeLiveGraphSession.inputMonitorTrackIds).toEqual(['mic']);
        expect(mocks.openedBackends.map((backend) => backend.disposed)).toEqual([false]);
        expect(mocks.setNativeCarriedTracks).toHaveBeenLastCalledWith(new Set());
    });

    it('declines a parked start when its native input release is refused', async () => {
        trackStore.set({
            tracks: [createTrack({ id: 'mic', inputMonitoring: 'on' })],
            selectedTrackId: null,
            ghostClips: [],
        });
        vi.mocked(readSettledDefaultMonitorTrackIds).mockReturnValue(['mic']);
        const engineIncarnation = '12345678-1234-4234-8234-123456789abc:1';
        vi.mocked(getEngineTransportPosition).mockResolvedValue({
            ...rollingReading(0),
            playing: false,
            engineIncarnation,
            batchesApplied: 10,
            inputMonitorReady: true,
        });
        mocks.applyGraphCommands
            .mockResolvedValueOnce({ ...APPLIED, engineIncarnation, admittedBatch: 5 })
            .mockResolvedValueOnce({ acceptance: 'rejected', application: 'not-applied', reason: 'roll refused' })
            .mockResolvedValueOnce({ acceptance: 'rejected', application: 'not-applied', reason: 'busy' });
        expect(
            await startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE })
        ).toEqual({ outcome: 'declined', reason: 'roll refused' });
        expect(nativeLiveGraphSession.backend).toBeNull();
        expect(nativeLiveGraphSession.orphanedBackend).not.toBeNull();
        expect(nativeLiveGraphSession.inputMonitorTrackIds).toEqual(['mic']);
        expect(mocks.startPlayheadFeed).not.toHaveBeenCalled();
        expect(mocks.openedBackends.map((backend) => backend.disposed)).toEqual([false]);
        expect(mocks.setNativeCarriedTracks).toHaveBeenLastCalledWith(new Set());
    });

    it('keeps revoking native capture after a busy reply to monitoring Off', async () => {
        trackStore.set({
            tracks: [createTrack({ id: 'mic', inputMonitoring: 'on' })],
            selectedTrackId: null,
            ghostClips: [],
        });
        vi.mocked(readSettledDefaultMonitorTrackIds).mockReturnValue(['mic']);
        const engineIncarnation = '12345678-1234-4234-8234-123456789abc:1';
        mocks.applyGraphCommands.mockResolvedValueOnce({ ...APPLIED, engineIncarnation, admittedBatch: 5 });
        vi.mocked(getEngineTransportPosition).mockResolvedValue({
            ...rollingReading(0),
            playing: false,
            engineIncarnation,
            batchesApplied: 10,
            inputMonitorReady: true,
        });
        await startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });
        mocks.applyGraphCommands
            .mockResolvedValueOnce({ acceptance: 'rejected', application: 'not-applied', reason: 'transport busy' })
            .mockResolvedValueOnce({ ...APPLIED, engineIncarnation, admittedBatch: 8 });
        stopTrackInputMonitoring('mic');
        await vi.waitFor(() => expect(nativeLiveGraphSession.inputMonitorTrackIds).toEqual([]));
        const revocations = appliedBatches().filter((batch) =>
            batch.commands.some((command) => command.kind === 'set-track-input-monitoring' && !command.enabled)
        );
        expect(revocations).toHaveLength(2);
        expect(mocks.setNativeCarriedTracks).toHaveBeenLastCalledWith(new Set(['mic']));
    });

    it('leaves an armed track on auto monitoring open, because auto is monitoring while it is armed', async () => {
        // `auto` is the default a track ships with, so a session reading only
        // `inputMonitoring === 'on'` would gate every armed track shut. The live
        // input reaches the Web Audio strip and nothing else, and an overdub is
        // exactly the take where the musician has to hear themselves.
        mocks.programmeOverride = PLAYING_PROGRAMME;
        trackStore.set({
            tracks: [createTrack({ id: 'audio-1', inputMonitoring: 'auto', armed: true })],
            selectedTrackId: null,
            ghostClips: [],
        });

        await startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });

        // The optimistic claim and the restatement behind it, both empty.
        expect(mocks.carriedClaims.map((claim) => claim.ids)).toEqual([[], []]);
    });

    it('claims nothing for a shadowed session, which has no strip to take over', async () => {
        mocks.programmeOverride = PLAYING_PROGRAMME;

        await startHeldSession({
            positionSeconds: 0,
            transportMaps: FLAT_MAPS,
            sampleRate: SAMPLE_RATE,
            monitor: 'shadowed',
        });

        // Gating a strip out of Web Audio for an engine that writes true zeros
        // at the device is silence with no carrier at all.
        expect(mocks.carriedClaims.map((claim) => claim.ids)).toEqual([[]]);
    });

    it('restates the claim against the topology the engine actually bound', async () => {
        // Binding an instance moves its strip from web to native, and the
        // optimistic claim was made before the engine held it — so a session
        // that never restated would leave that strip sounding twice.
        attachReportedInstancesInStore();
        mocks.programmeOverride = PLAYING_PROGRAMME;
        trackStore.set({
            tracks: [createTrack({ id: 'audio-1', devices: [externalPluginDevice('i1')] })],
            selectedTrackId: null,
            ghostClips: [],
        });
        mocks.applyGraphCommands
            .mockResolvedValueOnce({ ...APPLIED, attachedPlugins: [{ instanceId: 'i1' }] })
            .mockResolvedValueOnce({ ...APPLIED, runtimeRevision: 2 });

        await startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });

        expect(mocks.carriedClaims).toEqual([
            { ids: [], appliesBefore: 0 },
            { ids: ['audio-1'], appliesBefore: 2 },
        ]);
        // A plugin the engine took is a plugin the musician will hear, so there
        // is nothing to warn about.
        expect(mocks.notifyUser).not.toHaveBeenCalled();
    });

    it('reopens every gate when the first topology is left half applied, and says why', async () => {
        mocks.programmeOverride = PLAYING_PROGRAMME;
        mocks.applyGraphCommands.mockResolvedValue({
            acceptance: 'accepted',
            application: 'needs-reconcile',
            compensation: 'failed',
            reason: 'the graph could not be restored',
            runtimeRevision: 1,
            reports: [],
        });

        await startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });

        // A gate left shut for an engine that never sounded anything is a track
        // that plays on neither carrier, and silence is the one outcome no
        // fallback recovers from.
        expect(mocks.carriedClaims).toEqual([
            { ids: ['audio-1'], appliesBefore: 0 },
            { ids: [], appliesBefore: 1 },
        ]);
        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'Native audio engine did not start: the graph could not be restored. ' +
                'Playing through Web Audio; external plugins are silent until it starts.',
            'warning'
        );
    });

    it('reopens every gate when the attach re-send is left half applied', async () => {
        attachReportedInstancesInStore();
        mocks.programmeOverride = PLAYING_PROGRAMME;
        trackStore.set({
            tracks: [createTrack({ id: 'audio-1', devices: [externalPluginDevice('i1')] })],
            selectedTrackId: null,
            ghostClips: [],
        });
        mocks.applyGraphCommands
            .mockResolvedValueOnce({ ...APPLIED, attachedPlugins: [{ instanceId: 'i1' }] })
            .mockResolvedValueOnce({
                acceptance: 'accepted',
                application: 'needs-reconcile',
                compensation: 'not-attempted',
                reason: 'strip audio-1 was rebuilt without its chain',
                runtimeRevision: 2,
                reports: [],
            });

        await startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });

        // The release is the second claim, made after both batches — the
        // optimistic one alone would leave this path with nothing to reopen.
        expect(mocks.carriedClaims).toHaveLength(2);
        expect(mocks.carriedClaims.at(-1)).toEqual({ ids: [], appliesBefore: 2 });
        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'Native audio engine did not start: strip audio-1 was rebuilt without its chain. ' +
                'Playing through Web Audio; external plugins are silent until it starts.',
            'warning'
        );
    });

    it('tells the musician about a decline once, not once per play', async () => {
        mocks.applyGraphCommands.mockResolvedValue({
            acceptance: 'rejected',
            application: 'not-applied',
            reason: 'engine-not-running: no default output device',
        });

        await startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });
        await startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });

        // A desktop engine that cannot start fails the same way on every play,
        // and a musician who pressed play twice does not need telling twice.
        expect(mocks.notifyUser).toHaveBeenCalledTimes(1);
    });

    it('says nothing at all in a browser build, where there is no engine to miss', async () => {
        mocks.availability = { available: false, reason: 'no desktop bridge (browser runtime)', runtime: 'browser' };

        await startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });

        expect(mocks.notifyUser).not.toHaveBeenCalled();
    });

    it('names every plugin it cannot sound, and why, rather than logging it', async () => {
        // Only the native engine hosts an external plugin; the Web Audio device
        // standing in its place passes audio through untouched. A musician
        // hitting play hears the track without the plugin and has no other way
        // to learn that is what happened.
        mocks.programmeOverride = PLAYING_PROGRAMME;
        trackStore.set({
            tracks: [createTrack({ id: 'audio-1', devices: [externalPluginDevice('i1')] })],
            selectedTrackId: null,
            ghostClips: [],
        });

        await startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });

        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'Plugins silent until the native engine can host their tracks:\n' +
                '"device-i1" on "Track 1": plugin "device-i1" is not attached to the engine',
            'warning'
        );
    });

    it('names them once, not once per play, while nothing about them changes', async () => {
        mocks.programmeOverride = PLAYING_PROGRAMME;
        trackStore.set({
            tracks: [createTrack({ id: 'audio-1', devices: [externalPluginDevice('i1')] })],
            selectedTrackId: null,
            ghostClips: [],
        });

        await startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });
        await startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });

        expect(mocks.notifyUser).toHaveBeenCalledTimes(1);
    });

    it('declines on desktop when the addon cannot answer the graph surface', async () => {
        mocks.availability = {
            available: false,
            reason: 'native graph commands unavailable: command not exposed',
            runtime: 'desktop',
        };

        const result = await startHeldSession({
            positionSeconds: 0,
            transportMaps: FLAT_MAPS,
            sampleRate: SAMPLE_RATE,
        });

        expect(result).toEqual({
            outcome: 'declined',
            reason: 'native graph commands unavailable: command not exposed',
        });
        expect(mocks.applyGraphCommands).not.toHaveBeenCalled();
    });

    it('declines with the native reason when the engine refuses the topology, and keeps no session', async () => {
        mocks.applyGraphCommands.mockResolvedValue({
            acceptance: 'rejected',
            application: 'not-applied',
            reason: 'engine-not-running: no default output device',
        });

        const result = await startHeldSession({
            positionSeconds: 0,
            transportMaps: FLAT_MAPS,
            sampleRate: SAMPLE_RATE,
        });

        expect(result).toEqual({
            outcome: 'declined',
            reason: 'engine-not-running: no default output device',
        });
        expect(nativeLiveGraphSession.backend).toBeNull();
    });

    // A refusal does not undo a Crumbs attach (#4204). The native attach pass
    // runs before the batch is mapped, so a batch the ring or the mapper then
    // refuses has still taken those instances — and names them. This is the
    // only report of that attach the Play will get: dropping it would leave the
    // sampler on Web Audio while the engine holds it, which is exactly the
    // state a refusal makes a producer resend against.
    it('records the Crumbs instances a refused topology batch attached anyway', async () => {
        trackStore.set({
            tracks: [createTrack({ id: 'audio-1', devices: [crumbsDevice('d-crumbs')] })],
            selectedTrackId: null,
            ghostClips: [],
        });
        mocks.applyGraphCommands.mockResolvedValue({
            acceptance: 'rejected',
            application: 'not-applied',
            reason: 'engine-not-running: no default output device',
            attachedCrumbs: [{ instanceId: 'd-crumbs' }],
        });

        const result = await startHeldSession({
            positionSeconds: 0,
            transportMaps: FLAT_MAPS,
            sampleRate: SAMPLE_RATE,
        });

        expect(result).toEqual({
            outcome: 'declined',
            reason: 'engine-not-running: no default output device',
        });
        expect([...readAttachedCrumbsInstanceIds()]).toEqual(['d-crumbs']);
    });

    it('reads the project as it stands when the batch is sent, not when the gesture happened', async () => {
        mocks.onProbe.mockImplementation(() => {
            trackStore.set({
                tracks: [createTrack({ id: 'audio-1' }), createTrack({ id: 'audio-2' })],
                selectedTrackId: null,
                ghostClips: [],
            });
        });

        await startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });

        expect(appliedBatches()[0]?.commands.filter((command) => command.kind === 'create-track-strip')).toHaveLength(
            2
        );
    });

    // A built-in instrument alone gives the carrier law nothing to object to:
    // it has a native body, and the engine sounds its notes through
    // `schedule-midi` rather than through the audio programme. The batch
    // carries the strip, so the writer is allowed to address it.
    it('sends schedule-midi to a MIDI strip the batch carries with a built-in instrument alone', async () => {
        offlinePpqEndpointProjectorState.project = projectPpqEndpoints;
        offlinePpqEndpointProjectorState.resolveTempoAtBeat = () => 120;
        trackStore.set({
            tracks: [
                createTrack({
                    id: 'midi-1',
                    kind: 'midi',
                    devices: [
                        { id: 'ferm-1', name: 'Fermenter', type: 'fermenter', bypassed: false, parameterValues: {} },
                    ],
                    clips: [midiClip('clip-1', 'midi-1')],
                }),
            ],
            selectedTrackId: null,
            ghostClips: [],
        });

        await startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });

        expect(scheduledMidiTargets()).toEqual([{ trackId: 'midi-1', deviceId: 'ferm-1' }]);
    });

    // A second device with no native body fails the carrier law's own chain
    // check, whatever instrument sits ahead of it, so the batch leaves this
    // strip on Web Audio — and a strip the batch does not carry gets no notes
    // at all, or Web Audio and the engine would both voice its instrument.
    it('sends no schedule-midi to a MIDI strip the carrier law leaves on Web Audio', async () => {
        offlinePpqEndpointProjectorState.project = projectPpqEndpoints;
        offlinePpqEndpointProjectorState.resolveTempoAtBeat = () => 120;
        trackStore.set({
            tracks: [
                createTrack({
                    id: 'midi-1',
                    kind: 'midi',
                    devices: [
                        { id: 'ferm-1', name: 'Fermenter', type: 'fermenter', bypassed: false, parameterValues: {} },
                        {
                            id: 'flanger-1',
                            name: 'Flanger',
                            type: 'builtin-flanger',
                            bypassed: false,
                            parameterValues: {},
                        },
                    ],
                    clips: [midiClip('clip-1', 'midi-1')],
                }),
            ],
            selectedTrackId: null,
            ghostClips: [],
        });

        await startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });

        expect(scheduledMidiTargets()).toEqual([]);
    });

    /**
     * Every body this batch builds comes up with its pedals raised, and the
     * engine never lifts one — so the damper the player is standing on has to
     * ride the batch itself, behind the command that builds the body it names.
     * Behind it because the mapper registers a strip's chain as it maps that
     * command, and refuses the whole batch over a controller naming a device it
     * does not yet hold.
     *
     * Sent after the batch instead, the pedal queues behind the task that
     * installed the session and the engine renders at least one bridge round
     * trip with the foot lifted: a clip note at the play position is struck
     * with the hammers at full travel under a held una corda, because stiffness
     * is baked at `note_on`, and a sostenuto edge inside that window captures
     * nothing.
     */
    it('carries the remembered pedal inside the topology batch that builds its body', async () => {
        trackStore.set({
            tracks: [createTrack({ id: 'midi-1', kind: 'midi', devices: [GRAND_BOULE_DEVICE] })],
            selectedTrackId: null,
            ghostClips: [],
        });
        pressRememberedDamper({ trackId: 'midi-1', deviceId: 'gb-1' });

        await startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });

        const commands = topologyWireCommands();
        expect(commands.filter((command) => command.kind === 'send-midi-control')).toEqual([
            {
                kind: 'send-midi-control',
                trackId: 'midi-1',
                deviceId: 'gb-1',
                controller: CC_SUSTAIN_PEDAL,
                value: 127,
                channel: 0,
            },
        ]);
        expect(commands.findIndex((command) => command.kind === 'send-midi-control')).toBeGreaterThan(
            commands.findIndex((command) => command.kind === 'create-track-strip' && command.trackId === 'midi-1')
        );
    });

    // A pedal is remembered whether or not the engine holds a body for it, so
    // the record outlives the device it names. Carried anyway, the controller
    // would name a device the registry does not hold and the mapper would
    // refuse the whole topology — a play button that starts no engine at all.
    it('carries no pedal for a device the topology builds no body for', async () => {
        trackStore.set({
            tracks: [createTrack({ id: 'midi-1', kind: 'midi', devices: [GRAND_BOULE_DEVICE] })],
            selectedTrackId: null,
            ghostClips: [],
        });
        pressRememberedDamper({ trackId: 'midi-1', deviceId: 'gb-absent' });

        await startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });

        expect(topologyWireCommands().filter((command) => command.kind === 'send-midi-control')).toEqual([]);
    });

    // The note pass is armed from the batch the engine actually rebuilt
    // contributing, never from the session's own claimed set — and a shadowed
    // monitor claims nothing on Web Audio while the engine still builds every
    // contributing strip. A carried Fermenter strip's notes are therefore owed
    // to the engine whether or not the monitor is open: shadowing mutes the
    // output, not the note store.
    it('still schedules notes to a carried Fermenter strip under a shadowed monitor', async () => {
        offlinePpqEndpointProjectorState.project = projectPpqEndpoints;
        offlinePpqEndpointProjectorState.resolveTempoAtBeat = () => 120;
        trackStore.set({
            tracks: [
                createTrack({
                    id: 'midi-1',
                    kind: 'midi',
                    devices: [
                        { id: 'ferm-1', name: 'Fermenter', type: 'fermenter', bypassed: false, parameterValues: {} },
                    ],
                    clips: [midiClip('clip-1', 'midi-1')],
                }),
            ],
            selectedTrackId: null,
            ghostClips: [],
        });

        await startHeldSession({
            positionSeconds: 0,
            transportMaps: FLAT_MAPS,
            sampleRate: SAMPLE_RATE,
            monitor: 'shadowed',
        });

        expect(scheduledMidiTargets()).toEqual([{ trackId: 'midi-1', deviceId: 'ferm-1' }]);
        // The shadowed half of the same rule: nothing is claimed on Web Audio,
        // because the note store is not what a monitor gates.
        expect(mocks.carriedClaims.map((claim) => claim.ids)).toEqual([[]]);
    });

    // #3635: a stall is a fact about the engine whether this session is
    // parked or rolling, so the watch starts on every session the same way.
    it('starts the liveness watch on a started session, with no notice shown yet', async () => {
        await startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });

        expect(mocks.startLivenessWatch).toHaveBeenCalledTimes(1);
        expect(mocks.notifyUser).not.toHaveBeenCalled();
    });
});

async function setupDenseLoopScenario(
    followup:
        | 'shrink'
        | 'undo'
        | 'unknown'
        | 'no-echo'
        | 'retired-root'
        | 'locate'
        | 'freshness-throw'
        | 'read-throw'
        | 'seek-during-material'
        | 'root-during-material'
        | 'capacity'
        | 'capacity-stale'
        | 'capacity-unknown'
        | 'capacity-seek'
        | 'source-replaced'
        | 'preflight-stale'
        | 'preflight-read'
        | 'external-busy'
        | 'external-during-material'
        | 'external-missing'
) {
    const identity = 'dc0f62d1-dc26-4c5c-81db-36130c1466e4:1';
    const bufferRead = vi.spyOn(audioBufferCache, 'get').mockReturnValue(MATERIAL);
    const previousTransport = transportStore.value;
    const previousAutomation = automationStore.value;
    const previousRecordingStart = recordingStartStore.value;
    try {
        let blockMaterial = false;
        let materialEntered = () => {};
        let releaseMaterial = () => {};
        const preparing = new Promise<void>((resolve) => {
            materialEntered = resolve;
        });
        const materialReady = new Promise<void>((resolve) => {
            releaseMaterial = resolve;
        });
        const lifecycle = transport.timelineSampleLifecycle;
        if (!lifecycle) {
            throw new Error('the protocol fixture must expose timeline leases');
        }
        const timelineSampleLifecycle = async (request: Parameters<typeof lifecycle>[0]) => {
            const answer = await lifecycle(request);
            if (blockMaterial && request.action === 'prepare') {
                blockMaterial = false;
                materialEntered();
                await materialReady;
            }
            return answer;
        };
        mocks.availability = { available: true, transport: { ...transport, timelineSampleLifecycle } };
        automationStore.set({ lanes: [] });
        transportStore.set({
            ...defaultTransportState,
            tempo: 120,
            isPlaying: true,
            isLooping: true,
            loopStart: 0,
            loopEnd: 8,
        });
        const tracks = Array.from({ length: 48 }, (_, index) => {
            const id = `stock-${index}`;
            const clips: Track['clips'] = Array.from({ length: 64 }, (_, clipIndex) => ({
                id: `${id}-${clipIndex}`,
                trackId: id,
                name: 'clip',
                type: 'audio',
                audioBufferId: 'sample-1',
                startBeat: clipIndex * 4,
                endBeat: clipIndex * 4 + 2,
                fadeInBeats: 0,
                fadeOutBeats: 0,
                gain: 1,
                color: '#fff',
                locked: false,
                muted: false,
            }));
            return createTrack({ id, clips, alternatives: [{ id: 'alt-1', name: 'Alternative 1', clips }] });
        });
        const empty = createTrack({ id: 'empty' });
        const master = createTrack({ id: 'master', kind: 'bus' });
        trackStore.set({ tracks: [...tracks, empty, master], selectedTrackId: null, ghostClips: [] });
        offlinePpqEndpointProjectorState.project = ({ startPpq, endPpq, sampleRate, defaultTempo }) => {
            const startSamples = Math.round(((startPpq * 60) / defaultTempo) * sampleRate);
            const endSamples = Math.round(((endPpq * 60) / defaultTempo) * sampleRate);
            return {
                startSamples,
                endSamples,
                durationSamples: endSamples - startSamples,
                startSeconds: startSamples / sampleRate,
                endSeconds: endSamples / sampleRate,
                durationSeconds: (endSamples - startSamples) / sampleRate,
            };
        };
        offlinePpqEndpointProjectorState.resolveTempoAtBeat = () => transportStore.value?.tempo ?? 120;
        const oldLoop = {
            enabled: true,
            startSeconds: 0,
            endSeconds: 4,
            authoredBounds: { startBeat: 0, endBeat: 8 },
        };
        mocks.setEngineTransportMaps.mockResolvedValueOnce({
            outcome: 'applied',
            applied: {
                sampleRate: SAMPLE_RATE,
                tempoSegments: 1,
                timeSignatureSegments: 1,
                loopEnabled: true,
                authoredLoopFramesMatch: true,
                admittedBatch: 1,
            },
        });
        const started = await startHeldSession({
            positionSeconds: 0,
            transportMaps: { ...FLAT_MAPS, loopRegion: oldLoop },
            sampleRate: SAMPLE_RATE,
            monitor: 'audible',
        });
        expect(started).toMatchObject({ outcome: 'started' });
        expect(nativeLiveGraphSession.clipProgrammeSource?.scheduledStripIds.size).toBe(48);
        expect(nativeLiveGraphSession.carriedStripIds.size).toBeGreaterThanOrEqual(48);
        expect(nativeLiveGraphSession.loopProjection).toBe('exact');
        const promoted = tracks.map((track) => {
            const clips = track.clips.map((clip) => ({
                ...clip,
                audioOffsetSeconds: 0,
                audioUnwrappedOffsetSeconds: 0,
            }));
            return { ...track, clips, alternatives: [{ id: 'alt-1', name: 'Alternative 1', clips }] };
        });
        trackStore.set({ tracks: [...promoted, empty, master], selectedTrackId: null, ghostClips: [] });
        const reading = { ...rollingReading(3.75), engineIncarnation: identity, batchesApplied: 2 };
        nativeEnginePlayheadFeed.reading = reading;
        vi.mocked(getEngineTransportPosition).mockResolvedValue(reading);
        transportStore.set({ ...transportStore.value!, tempo: 140 });
        const next = {
            ...FLAT_MAPS,
            tempo: [{ startSeconds: 0, beatsPerMinute: 140 }],
            loopRegion: { ...oldLoop, endSeconds: (8 * 60) / 140 },
        };
        let superseded = false;
        let freshnessThrows = 0;
        let rootCurrent = true;
        let externalCurrent = followup !== 'external-busy';
        const priorSource = nativeLiveGraphSession.clipProgrammeSource;
        let locate: ReturnType<typeof repositionNativeLiveGraphSession> | undefined;
        mocks.applyGraphCommands.mockImplementationOnce(async () => {
            if (
                followup === 'capacity' ||
                followup === 'capacity-stale' ||
                followup === 'capacity-unknown' ||
                followup === 'capacity-seek'
            ) {
                if (followup === 'capacity-stale' || followup === 'capacity-seek') {
                    blockMaterial = true;
                }
                if (followup === 'capacity-unknown') {
                    mocks.applyGraphCommands.mockRejectedValueOnce(new Error('fallback reply lost'));
                } else {
                    mocks.applyGraphCommands.mockResolvedValueOnce({
                        ...APPLIED,
                        admittedBatch: 3,
                        engineIncarnation: identity,
                        loopEnabled: true,
                        phaseContinuityQualified: false,
                    });
                }
                return {
                    acceptance: 'rejected',
                    application: 'not-applied',
                    reason: 'capacity',
                    phaseFallback: 'capacity',
                    phaseFallbackFence: 2,
                };
            }
            if (followup === 'freshness-throw') {
                superseded = true;
                return {
                    acceptance: 'rejected',
                    application: 'not-applied',
                    reason: 'refused',
                };
            }
            const edited = promoted.map((track, index) => {
                if (index !== 0) {
                    return track;
                }
                let gain = track.gain;
                if (followup !== 'shrink' && followup !== 'undo') {
                    gain = 0.75;
                }
                return { ...track, name: 'Renamed during dispatch', gain };
            });
            trackStore.set({ tracks: [...edited, empty, master], selectedTrackId: null, ghostClips: [] });
            if (followup === 'source-replaced' && nativeLiveGraphSession.clipProgrammeSource) {
                nativeLiveGraphSession.clipProgrammeSource = {
                    ...nativeLiveGraphSession.clipProgrammeSource,
                    flatTempoBpm: null,
                };
            }
            if (followup === 'unknown') {
                throw new Error('prepared IPC response lost');
            }
            if (followup === 'retired-root') {
                rootCurrent = false;
            }
            if (followup === 'locate') {
                locate = repositionNativeLiveGraphSession({ positionSeconds: 9 });
            }
            if (followup === 'shrink' || followup === 'undo') {
                transportStore.set({ ...transportStore.value!, tempo: followup === 'shrink' ? 160 : 120 });
                superseded = true;
            }
            vi.mocked(getEngineTransportPosition).mockResolvedValue({
                ...rollingReading(154_286 / SAMPLE_RATE),
                engineIncarnation: identity,
                batchesApplied: followup === 'no-echo' ? 2 : 3,
            });
            if (followup === 'read-throw') {
                vi.mocked(getEngineTransportPosition).mockRejectedValue(new Error('position unavailable'));
            }
            const accepted = {
                acceptance: 'accepted',
                application: 'applied',
                runtimeRevision: 2,
                admittedBatch: 3,
                engineIncarnation: identity,
                loopEnabled: true,
                reports: [],
            };
            if (followup === 'seek-during-material') {
                return accepted;
            }
            return { ...accepted, phaseContinuityQualified: true };
        });
        const ordinaryBefore = mocks.setEngineTransportMaps.mock.calls.length;
        const graphBefore = mocks.applyGraphCommands.mock.calls.length;
        const captureOwner = { identity: 'test-root', isCurrent: () => rootCurrent };
        const recordingGeometry = {
            secondsAtBeat: (beat: number) => (beat * 60) / 140,
            beatAtSeconds: (seconds: number) => (seconds * 140) / 60,
            isLooping: true,
            loopStart: 0,
            loopEnd: 8,
        };
        let preflightReceipt: { result: PromiseSettledResult<unknown>; dispatches: number } | null = null;
        if (followup === 'preflight-stale' || followup === 'preflight-read') {
            if (followup === 'preflight-read') {
                vi.mocked(getEngineTransportPosition).mockRejectedValueOnce(
                    new Error('preflight position unavailable')
                );
            }
            const [preflight] = await Promise.allSettled([
                updateNativeLiveGraphSessionTransportMaps({
                    transportMaps: next,
                    preparedExternalEligibility: () => true,
                    preparedAdmission: () => {
                        if (followup === 'preflight-stale') {
                            throw new Error('preflight maps superseded');
                        }
                        return 'eligible';
                    },
                    recordingOwner: captureOwner,
                    recordingGeometry,
                }),
            ] as const);
            preflightReceipt = { result: preflight, dispatches: mocks.applyGraphCommands.mock.calls.length };
        }
        const stale = await updateNativeLiveGraphSessionTransportMaps({
            transportMaps: next,
            preparedExternalEligibility: () => true,
            preparedAdmission: () => 'eligible',
            recordingOwner: { identity: 'retired-root', isCurrent: () => false },
        });
        expect(stale.outcome).toBe('declined');
        expect(mocks.applyGraphCommands).toHaveBeenCalledTimes(graphBefore);
        expect(mocks.setEngineTransportMaps).toHaveBeenCalledTimes(ordinaryBefore);
        blockMaterial =
            followup === 'seek-during-material' ||
            followup === 'root-during-material' ||
            followup === 'external-during-material';
        const pending = updateNativeLiveGraphSessionTransportMaps({
            transportMaps: next,
            preparedExternalEligibility: followup === 'external-missing' ? undefined : () => externalCurrent,
            preparedAdmission: () => {
                if (superseded) {
                    freshnessThrows++;
                    throw new Error('Transport maps changed during prepared loop admission');
                }
                return locate ? 'notApplicable' : 'eligible';
            },
            recordingOwner: captureOwner,
            recordingGeometry,
        });
        if (blockMaterial || followup === 'capacity-stale' || followup === 'capacity-seek') {
            await preparing;
            if (followup === 'seek-during-material' || followup === 'capacity-seek') {
                locate = repositionNativeLiveGraphSession({ positionSeconds: 9 });
            } else if (followup === 'external-during-material') {
                externalCurrent = false;
            } else {
                rootCurrent = false;
            }
            releaseMaterial();
        }
        const result = await pending;
        return {
            result,
            preflightReceipt,
            freshnessThrows,
            priorSource,
            next,
            ordinaryBefore,
            graphBefore,
            locate,
            tracks,
            oldLoop,
            identity,
            captureOwner,
            holdMaterial: () => {
                blockMaterial = true;
            },
            preparing,
            releaseMaterial,
            cleanup: () => {
                disarmNativeLiveAutomationWriter();
                disarmNativeLiveMidiWriter();
                transportStore.set(previousTransport);
                automationStore.set(previousAutomation);
                recordingStartStore.set(previousRecordingStart);
                bufferRead.mockRestore();
            },
        };
    } catch (error) {
        disarmNativeLiveAutomationWriter();
        disarmNativeLiveMidiWriter();
        transportStore.set(previousTransport);
        automationStore.set(previousAutomation);
        recordingStartStore.set(previousRecordingStart);
        bufferRead.mockRestore();
        throw error;
    }
}

describe('updateNativeLiveGraphSessionTransportMaps', () => {
    it.each(['external-busy', 'external-during-material', 'external-missing'] as const)(
        'uses ordinary maps when external activity blocks prepared admission: %s',
        async (scenario) => {
            const { result, graphBefore, cleanup } = await setupDenseLoopScenario(scenario);
            try {
                expect(result.outcome).toBe('updated');
                const wire = mocks.applyGraphCommands.mock.calls[graphBefore]?.[0].batch as NativeGraphWireBatch;
                expect(wire.commands[0]).not.toHaveProperty('phaseContinuity');
            } finally {
                cleanup();
            }
        }
    );

    it('keeps a held successor from dispatching while external activity is present', async () => {
        const { result, oldLoop, graphBefore, cleanup } = await setupDenseLoopScenario('undo');
        try {
            expect(result.outcome).toBe('updated');
            const successor = await updateNativeLiveGraphSessionTransportMaps({
                transportMaps: { ...FLAT_MAPS, loopRegion: oldLoop },
                preparedAdmission: () => 'eligible',
                preparedExternalEligibility: () => false,
                recordingOwner: { identity: 'test-root', isCurrent: () => true },
            });
            expect(successor.outcome).toBe('declined');
            expect(mocks.applyGraphCommands).toHaveBeenCalledTimes(graphBefore + 1);
            expect(nativeLiveGraphSession.preparedLoopHold).toBe(true);
        } finally {
            cleanup();
        }
    });

    it.each(['preflight-stale', 'preflight-read'] as const)(
        'preserves forward capture after %s before dispatch and a later accepted map',
        async (scenario) => {
            const { result, preflightReceipt, graphBefore, captureOwner, identity, cleanup } =
                await setupDenseLoopScenario(scenario);
            try {
                expect(preflightReceipt).toMatchObject({
                    result: {
                        status: 'rejected',
                        reason: expect.objectContaining({ message: expect.stringContaining('preflight') }),
                    },
                    dispatches: graphBefore,
                });
                expect(result.outcome).toBe('updated');
                const clock = createNativeRecordingCaptureClock(captureOwner);
                nativeRecordingCaptureClockState.observe(
                    {
                        ...rollingReading(154_286 / SAMPLE_RATE),
                        engineIncarnation: identity,
                        batchesApplied: 3,
                        captureClock: {
                            epoch: 1,
                            streamEpoch: 1,
                            sampleRate: SAMPLE_RATE,
                            presentationSeconds: 20.1,
                            quality: 'estimated',
                            uncertaintySeconds: null,
                        },
                        captureClockQuery: { epoch: 1, enteredSeconds: 20.001, leavingSeconds: 20.003 },
                    },
                    100,
                    100.004
                );
                expect(clock.admission).not.toBeNull();
            } finally {
                cleanup();
            }
        }
    );

    it('holds and invalidates a source replaced during an admitted phase batch', async () => {
        const { result, next, graphBefore, priorSource, cleanup } = await setupDenseLoopScenario('source-replaced');
        try {
            expect(priorSource?.flatTempoBpm).toBe(120);
            expect(result.outcome).toBe('declined');
            expect(nativeLiveGraphSession.loopFence).toBe(3);
            expect(nativeLiveGraphSession.clipProgrammeSource).toBeNull();
            expect(nativeLiveGraphSession.loopProjection).toBe('unknown');
            expect(nativeLiveGraphSession.preparedLoopHold).toBe(true);
            expect(nativeLiveAutomationWriter.pass).toBeNull();
            expect(nativeLiveMidiWriter.pass).toBeNull();
            expect(mocks.notifyUser).toHaveBeenCalled();
            const blocked = await updateNativeLiveGraphSessionTransportMaps({ transportMaps: next });
            expect(blocked.outcome).toBe('declined');
            expect(mocks.applyGraphCommands).toHaveBeenCalledTimes(graphBefore + 1);
        } finally {
            cleanup();
        }
    });

    it('keeps native authored proof after an ordinary undo for the next shortening', async () => {
        const { result, oldLoop, identity, graphBefore, cleanup } = await setupDenseLoopScenario('undo');
        try {
            expect(result.outcome).toBe('updated');
            mocks.applyGraphCommands.mockImplementationOnce(async () => {
                vi.mocked(getEngineTransportPosition).mockResolvedValue({
                    ...rollingReading(154_414 / SAMPLE_RATE),
                    engineIncarnation: identity,
                    batchesApplied: 4,
                });
                return {
                    ...APPLIED,
                    admittedBatch: 4,
                    engineIncarnation: identity,
                    loopEnabled: true,
                    authoredLoopFramesMatch: true,
                };
            });
            const owner = { identity: 'test-root', isCurrent: () => true };
            const undo = await updateNativeLiveGraphSessionTransportMaps({
                transportMaps: { ...FLAT_MAPS, loopRegion: oldLoop },
                preparedExternalEligibility: () => true,
                preparedAdmission: () => 'eligible',
                recordingOwner: owner,
            });
            expect(undo.outcome).toBe('updated');
            expect(nativeLiveGraphSession.preparedLoopHold).toBe(false);
            expect(nativeLiveGraphSession.loopProjection).toBe('exact');
            transportStore.set({ ...transportStore.value!, tempo: 160 });
            mocks.applyGraphCommands.mockImplementationOnce(async () => {
                vi.mocked(getEngineTransportPosition).mockResolvedValue({
                    ...rollingReading(135_000 / SAMPLE_RATE),
                    engineIncarnation: identity,
                    batchesApplied: 5,
                });
                return {
                    ...APPLIED,
                    admittedBatch: 5,
                    engineIncarnation: identity,
                    loopEnabled: true,
                    authoredLoopFramesMatch: true,
                    phaseContinuityQualified: true,
                };
            });
            const next = await updateNativeLiveGraphSessionTransportMaps({
                transportMaps: {
                    ...FLAT_MAPS,
                    tempo: [{ startSeconds: 0, beatsPerMinute: 160 }],
                    loopRegion: { ...oldLoop, endSeconds: 3 },
                },
                preparedExternalEligibility: () => true,
                preparedAdmission: () => 'eligible',
                recordingOwner: owner,
            });
            expect(next.outcome).toBe('updated');
            const wire = mocks.applyGraphCommands.mock.calls[graphBefore + 2]?.[0].batch as NativeGraphWireBatch;
            expect(wire.commands[0]).toHaveProperty('phaseContinuity');
        } finally {
            cleanup();
        }
    });

    it('uses the ordinary map fallback only after typed no-push capacity', async () => {
        const { result, graphBefore, cleanup } = await setupDenseLoopScenario('capacity');
        try {
            expect(result.outcome).toBe('updated');
            expect(mocks.applyGraphCommands).toHaveBeenCalledTimes(graphBefore + 2);
            const first = mocks.applyGraphCommands.mock.calls[graphBefore]?.[0].batch as NativeGraphWireBatch;
            const fallback = mocks.applyGraphCommands.mock.calls[graphBefore + 1]?.[0].batch as NativeGraphWireBatch;
            expect(first.commands[0]).toHaveProperty('phaseContinuity');
            expect(fallback.commands).toHaveLength(1);
            expect(fallback.commands[0]).toMatchObject({ kind: 'set-transport-maps' });
            expect(fallback.commands[0]).toHaveProperty('phaseContinuity.recoveryFence', 2);
            expect(nativeLiveGraphSession.preparedLoopHold).toBe(false);
        } finally {
            cleanup();
        }
    });

    it('refuses a retired project while preparing the capacity fallback', async () => {
        const { result, graphBefore, priorSource, cleanup } = await setupDenseLoopScenario('capacity-stale');
        try {
            expect(result.outcome).toBe('declined');
            expect(mocks.applyGraphCommands).toHaveBeenCalledTimes(graphBefore + 1);
            expect(nativeLiveGraphSession.clipProgrammeSource).toBe(priorSource);
            expect(nativeLiveGraphSession.preparedLoopHold).toBe(false);
        } finally {
            cleanup();
        }
    });

    it('holds an unknown capacity fallback without another map send', async () => {
        const { result, graphBefore, next, cleanup } = await setupDenseLoopScenario('capacity-unknown');
        try {
            expect(result.outcome).toBe('declined');
            expect(nativeLiveGraphSession.loopProjection).toBe('unknown');
            expect(nativeLiveGraphSession.preparedLoopHold).toBe(true);
            expect(nativeLiveAutomationWriter.pass).toBeNull();
            expect(nativeLiveMidiWriter.pass).toBeNull();
            expect(mocks.notifyUser).toHaveBeenCalled();
            expect((await updateNativeLiveGraphSessionTransportMaps({ transportMaps: next })).outcome).toBe('declined');
            expect(mocks.applyGraphCommands).toHaveBeenCalledTimes(graphBefore + 2);
        } finally {
            cleanup();
        }
    });

    it('orders an explicit seek after a still-current capacity fallback', async () => {
        const { result, graphBefore, locate, cleanup } = await setupDenseLoopScenario('capacity-seek');
        try {
            expect(result.outcome).toBe('updated');
            expect(await locate).toEqual({ outcome: 'repositioned' });
            const fallback = mocks.applyGraphCommands.mock.calls[graphBefore + 1]?.[0].batch as NativeGraphWireBatch;
            expect(fallback.commands).toHaveLength(1);
            expect(fallback.commands[0]).toHaveProperty('phaseContinuity.recoveryFence', 2);
            expect(appliedBatches().at(-1)?.commands).toEqual([
                { kind: 'set-transport', playing: true, positionSeconds: 9 },
            ]);
        } finally {
            cleanup();
        }
    });

    it('holds a superseded programme when its undo root retires during material preparation', async () => {
        const { result, oldLoop, graphBefore, holdMaterial, preparing, releaseMaterial, cleanup } =
            await setupDenseLoopScenario('undo');
        try {
            expect(result.outcome).toBe('updated');
            expect(nativeLiveGraphSession.preparedLoopHold).toBe(true);
            const acceptedSource = nativeLiveGraphSession.clipProgrammeSource;
            let rootCurrent = true;
            holdMaterial();
            const undo = updateNativeLiveGraphSessionTransportMaps({
                transportMaps: { ...FLAT_MAPS, loopRegion: oldLoop },
                preparedExternalEligibility: () => true,
                preparedAdmission: () => 'eligible',
                recordingOwner: { identity: 'test-root', isCurrent: () => rootCurrent },
            });
            await preparing;
            rootCurrent = false;
            releaseMaterial();
            expect((await undo).outcome).toBe('declined');
            expect(mocks.applyGraphCommands).toHaveBeenCalledTimes(graphBefore + 1);
            expect(nativeLiveGraphSession.clipProgrammeSource).toBe(acceptedSource);
            expect(nativeLiveGraphSession.preparedLoopHold).toBe(true);
        } finally {
            cleanup();
        }
    });

    it('drops the phase marker when an explicit seek arrives during material preparation', async () => {
        const { result, graphBefore, locate, cleanup } = await setupDenseLoopScenario('seek-during-material');
        try {
            expect(result.outcome).toBe('updated');
            expect(await locate).toEqual({ outcome: 'repositioned' });
            const wire = mocks.applyGraphCommands.mock.calls[graphBefore]?.[0].batch as NativeGraphWireBatch;
            const maps = wire.commands.find((command) => command.kind === 'set-transport-maps');
            expect(maps).toBeDefined();
            expect(maps).not.toHaveProperty('phaseContinuity');
            expect(appliedBatches().at(-1)?.commands).toEqual([
                { kind: 'set-transport', playing: true, positionSeconds: 9 },
            ]);
        } finally {
            cleanup();
        }
    });

    it('refuses a retired project during material preparation before dispatch', async () => {
        const { result, graphBefore, priorSource, cleanup } = await setupDenseLoopScenario('root-during-material');
        try {
            expect(result.outcome).toBe('declined');
            expect(mocks.applyGraphCommands).toHaveBeenCalledTimes(graphBefore);
            expect(nativeLiveGraphSession.clipProgrammeSource).toBe(priorSource);
            expect(nativeLiveGraphSession.preparedLoopHold).toBe(false);
        } finally {
            cleanup();
        }
    });

    it('keeps the previous source when freshness throws after a confirmed no-push', async () => {
        const { result, freshnessThrows, priorSource, next, ordinaryBefore, graphBefore, cleanup } =
            await setupDenseLoopScenario('freshness-throw');
        try {
            expect(freshnessThrows).toBe(1);
            expect(result.outcome).toBe('declined');
            expect(nativeLiveGraphSession.clipProgrammeSource).toBe(priorSource);
            expect(nativeLiveGraphSession.preparedLoopHold).toBe(false);
            expect(mocks.notifyUser).not.toHaveBeenCalled();
            expect(mocks.setEngineTransportMaps).toHaveBeenCalledTimes(ordinaryBefore);
            expect(mocks.applyGraphCommands).toHaveBeenCalledTimes(graphBefore + 1);
            const nextResult = await updateNativeLiveGraphSessionTransportMaps({
                transportMaps: next,
                preparedExternalEligibility: () => true,
                preparedAdmission: () => 'notApplicable',
            });
            expect(nextResult.outcome).toBe('updated');
            expect(mocks.setEngineTransportMaps).toHaveBeenCalledTimes(ordinaryBefore);
            expect(mocks.applyGraphCommands).toHaveBeenCalledTimes(graphBefore + 2);
        } finally {
            cleanup();
        }
    });

    it('holds the accepted source when callback position reading throws', async () => {
        const { result, priorSource, next, ordinaryBefore, graphBefore, tracks, cleanup } =
            await setupDenseLoopScenario('read-throw');
        try {
            expect(result).toEqual({ outcome: 'updated', admittedBatch: 3 });
            expect(nativeLiveGraphSession.clipProgrammeSource).not.toBe(priorSource);
            expect(nativeLiveGraphSession.clipProgrammeSource?.scheduledStripIds.size).toBe(48);
            expect(trackStore.value?.tracks[0]?.gain).toBe(0.75);
            expect(nativeLiveGraphSession.clipProgrammeSource?.stripTracks[0]?.gain).toBe(tracks[0]?.gain);
            expect(nativeLiveGraphSession.loopFence).toBe(3);
            expect(nativeLiveGraphSession.loopProjection).toBe('acceptedPending');
            expect(nativeLiveGraphSession.preparedLoopHold).toBe(true);
            expect(nativeLiveAutomationWriter.pass).toBeNull();
            expect(nativeLiveMidiWriter.pass).toBeNull();
            expect(mocks.notifyUser).toHaveBeenCalled();
            const nextResult = await updateNativeLiveGraphSessionTransportMaps({ transportMaps: next });
            expect(nextResult.outcome).toBe('declined');
            expect(mocks.applyGraphCommands).toHaveBeenCalledTimes(graphBefore + 1);
            expect(mocks.setEngineTransportMaps).toHaveBeenCalledTimes(ordinaryBefore);
        } finally {
            cleanup();
        }
    });
    it.each(['unknown', 'no-echo', 'retired-root'] as const)(
        'submits the 48-track 64-clip native programme, then %s',
        async (scenario) => {
            const followup = scenario;
            const { result, next, ordinaryBefore, graphBefore, cleanup } = await setupDenseLoopScenario(followup);
            try {
                expect(result.outcome).toBe(followup === 'unknown' ? 'declined' : 'updated');
                expect(nativeLiveGraphSession.loopProjection).toBe(
                    followup === 'unknown' ? 'unknown' : 'acceptedPending'
                );
                expect(nativeLiveGraphSession.clipProgrammeSource === null).toBe(followup === 'unknown');
                expect(nativeLiveGraphSession.preparedLoopHold).toBe(true);
                expect(nativeLiveAutomationWriter.pass).toBeNull();
                expect(nativeLiveMidiWriter.pass).toBeNull();
                const blocked = await updateNativeLiveGraphSessionTransportMaps({
                    transportMaps: next,
                    preparedExternalEligibility: () => true,
                    preparedAdmission: () => 'eligible',
                    recordingOwner: { identity: 'test-root', isCurrent: () => true },
                });
                expect(blocked.outcome).toBe('declined');
                expect(mocks.applyGraphCommands).toHaveBeenCalledTimes(graphBefore + 1);
                expect(mocks.setEngineTransportMaps).toHaveBeenCalledTimes(ordinaryBefore);
            } finally {
                cleanup();
            }
        }
    );
    it.each(['locate'] as const)('submits the 48-track 64-clip native programme, then %s', async (scenario) => {
        const { result, ordinaryBefore, locate, cleanup } = await setupDenseLoopScenario(scenario);
        try {
            expect(result).toEqual({ outcome: 'updated', admittedBatch: 3 });
            expect(await locate).toEqual({ outcome: 'repositioned' });
            expect(appliedBatches().at(-1)?.commands).toEqual([
                { kind: 'set-transport', playing: true, positionSeconds: 9 },
            ]);
            expect(mocks.setEngineTransportMaps).toHaveBeenCalledTimes(ordinaryBefore);
        } finally {
            cleanup();
        }
    });
    it.each(['shrink', 'undo'] as const)('submits the 48-track 64-clip native programme, then %s', async (scenario) => {
        const followup = scenario;
        const { result, next, ordinaryBefore, graphBefore, tracks, oldLoop, identity, cleanup } =
            await setupDenseLoopScenario(followup);
        try {
            expect(result).toEqual({ outcome: 'updated', admittedBatch: 3 });
            expect(nativeLiveGraphSession.clipProgrammeSource?.stripTracks[0]?.name).toBe(tracks[0]?.name);
            expect(nativeLiveGraphSession.clipProgrammeSource?.stripTracks[0]?.gain).toBe(tracks[0]?.gain);
            expect(nativeLiveGraphSession.loopProjection).toBe('exact');
            expect(nativeLiveGraphSession.preparedLoopHold).toBe(true);
            expect(mocks.applyGraphCommands).toHaveBeenCalledTimes(graphBefore + 1);
            const wire = mocks.applyGraphCommands.mock.calls[graphBefore]?.[0].batch as {
                commands: { kind: string }[];
            };
            expect(wire.commands.filter((command) => command.kind === 'clear-clips')).toHaveLength(48);
            expect(wire.commands.filter((command) => command.kind === 'schedule-clip')).toHaveLength(3072);
            expect(mocks.setEngineTransportMaps).toHaveBeenCalledTimes(ordinaryBefore);
            let later = { ...next, tempo: [{ startSeconds: 0, beatsPerMinute: 120 }], loopRegion: oldLoop };
            if (followup === 'shrink') {
                later = {
                    ...next,
                    tempo: [{ startSeconds: 0, beatsPerMinute: 160 }],
                    loopRegion: { ...oldLoop, endSeconds: 3 },
                };
            }
            if (followup === 'shrink') {
                mocks.applyGraphCommands.mockImplementationOnce(async () => {
                    vi.mocked(getEngineTransportPosition).mockResolvedValue({
                        ...rollingReading(135_000 / SAMPLE_RATE),
                        engineIncarnation: identity,
                        batchesApplied: 4,
                    });
                    return {
                        acceptance: 'accepted',
                        application: 'applied',
                        runtimeRevision: 3,
                        admittedBatch: 4,
                        engineIncarnation: identity,
                        loopEnabled: true,
                        phaseContinuityQualified: true,
                        reports: [],
                    };
                });
            } else {
                mocks.applyGraphCommands.mockImplementationOnce(async () => {
                    vi.mocked(getEngineTransportPosition).mockResolvedValue({
                        ...rollingReading(154_414 / SAMPLE_RATE),
                        engineIncarnation: identity,
                        batchesApplied: 4,
                    });
                    return {
                        ...APPLIED,
                        engineIncarnation: identity,
                        admittedBatch: 4,
                        loopEnabled: true,
                        authoredLoopFramesMatch: true,
                    };
                });
            }
            const second = await updateNativeLiveGraphSessionTransportMaps({
                transportMaps: later,
                preparedExternalEligibility: () => true,
                preparedAdmission: () => 'eligible',
                recordingOwner: { identity: 'test-root', isCurrent: () => true },
            });
            expect(second.outcome).toBe('updated');
            const recut = mocks.applyGraphCommands.mock.calls[graphBefore + 1]?.[0].batch as NativeGraphWireBatch;
            const firstClip = recut.commands.find(
                (command) => command.kind === 'schedule-clip' && command.playback.trackId === 'stock-0'
            );
            expect(firstClip).toMatchObject({
                kind: 'schedule-clip',
                playback: { startTime: 0, sourceOffsetSeconds: 0, durationSeconds: followup === 'shrink' ? 0.75 : 1 },
            });
            expect(nativeLiveGraphSession.preparedLoopHold).toBe(false);
            expect(nativeLiveAutomationWriter.pass?.entrySeconds).toBe(
                (followup === 'shrink' ? 135_000 : 154_414) / SAMPLE_RATE
            );
            expect(mocks.applyGraphCommands).toHaveBeenCalledTimes(graphBefore + 2);
            expect(mocks.setEngineTransportMaps).toHaveBeenCalledTimes(ordinaryBefore);
            recordingStartStore.set(true);
            transportStore.set({ ...transportStore.value!, tempo: 180 });
            const recordingMap = {
                ...next,
                tempo: [{ startSeconds: 0, beatsPerMinute: 180 }],
                loopRegion: { ...oldLoop, endSeconds: 8 / 3 },
            };
            await updateNativeLiveGraphSessionTransportMaps({
                transportMaps: recordingMap,
                preparedExternalEligibility: () => true,
                preparedAdmission: () => 'eligible',
                recordingOwner: { identity: 'test-root', isCurrent: () => true },
            });
            expect(mocks.applyGraphCommands).toHaveBeenCalledTimes(graphBefore + 3);
            expect(mocks.setEngineTransportMaps).toHaveBeenCalledTimes(ordinaryBefore);
            const recording = mocks.applyGraphCommands.mock.calls[graphBefore + 2]?.[0].batch as NativeGraphWireBatch;
            expect(recording.commands[0]).not.toHaveProperty('phaseContinuity');
        } finally {
            cleanup();
        }
    });

    it('retains capture geometry at real start, tempo-only maps and locate fences without an automation pass', async () => {
        const owner = { identity: 'native-session-fixture-root', isCurrent: () => true };
        const geometry = {
            secondsAtBeat: (beat: number) => beat / 2,
            beatAtSeconds: (seconds: number) => seconds * 2,
            isLooping: false,
            loopStart: 0,
            loopEnd: 0,
        };
        mocks.applyGraphCommands.mockResolvedValueOnce(APPLIED).mockResolvedValueOnce({ ...APPLIED, admittedBatch: 6 });
        await startHeldSession({
            positionSeconds: 2.5,
            transportMaps: FLAT_MAPS,
            sampleRate: SAMPLE_RATE,
            recordingGeometry: geometry,
            recordingOwner: owner,
        });
        expect(nativeLiveGraphSession.captureAdmissions.at(-1)).toMatchObject({
            admittedBatch: 6,
            located: true,
            geometry,
        });
        nativeLiveAutomationWriter.pass = null;
        const edited = {
            ...geometry,
            secondsAtBeat: (beat: number) => beat,
            beatAtSeconds: (seconds: number) => seconds,
        };
        mocks.applyGraphCommands.mockResolvedValueOnce({ ...APPLIED, admittedBatch: 7, loopEnabled: false });
        expect(
            await updateNativeLiveGraphSessionTransportMaps({
                transportMaps: { ...FLAT_MAPS, tempo: [{ startSeconds: 0, beatsPerMinute: 60 }] },
                recordingGeometry: edited,
                recordingOwner: owner,
            })
        ).toEqual({ outcome: 'updated', admittedBatch: 7 });
        const admitted = nativeLiveGraphSession.captureAdmissions.at(-1)!;
        expect(admitted).toMatchObject({ admittedBatch: 7, located: false, geometry: edited });
        expect(admitted.geometry!.secondsAtBeat(12)).toBe(12);
        expect(nativeLiveAutomationWriter.pass).toBeNull();
        mocks.applyGraphCommands.mockResolvedValueOnce({
            acceptance: 'rejected',
            application: 'not-applied',
            reason: 'queue full',
        });
        await updateNativeLiveGraphSessionTransportMaps({ transportMaps: LOOPED_MAPS, recordingGeometry: geometry });
        expect(nativeLiveGraphSession.captureAdmissions.at(-1)).toBe(admitted);
        mocks.applyGraphCommands.mockResolvedValueOnce({ ...APPLIED, admittedBatch: 9 });
        await repositionNativeLiveGraphSession({ positionSeconds: 3 });
        expect(nativeLiveGraphSession.captureAdmissions.at(-1)).toMatchObject({
            admittedBatch: 9,
            located: true,
            geometry: edited,
        });
        expect(nativeLiveAutomationWriter.pass).toBeNull();
    });

    it('declines when no session ever started, which is the browser-build answer', async () => {
        const result = await updateNativeLiveGraphSessionTransportMaps({ transportMaps: LOOPED_MAPS });

        expect(result).toEqual({ outcome: 'declined', reason: 'no live native graph session' });
        expect(mocks.setEngineTransportMaps).not.toHaveBeenCalled();
        expect(mocks.applyGraphCommands).not.toHaveBeenCalled();
    });

    it('installs the edited region on a rolling session without touching its topology or its transport', async () => {
        await startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });
        mocks.setEngineTransportMaps.mockClear();
        const batchesBefore = appliedBatches().length;

        const result = await updateNativeLiveGraphSessionTransportMaps({ transportMaps: LOOPED_MAPS });

        expect(result).toEqual({ outcome: 'updated' });
        expect(mocks.setEngineTransportMaps).not.toHaveBeenCalled();
        // Sent as one graph batch carrying set-transport-maps without
        // set-transport or replaceTopology: where the playhead stands and
        // whether it is moving did not change.
        const added = appliedBatches().slice(batchesBefore);
        expect(added).toHaveLength(1);
        expect(added[0]?.replaceTopology).toBeUndefined();
        expect(added[0]?.commands[0]).toEqual({ kind: 'set-transport-maps', maps: LOOPED_MAPS });
        expect(added[0]?.commands.some((command) => command.kind === 'set-transport')).toBe(false);
    });

    it('re-arms the pass from where the engine stands when the install changes the region', async () => {
        await startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });
        const epochAtStart = nativeLiveAutomationWriter.epoch;
        expect(nativeLiveAutomationWriter.pass?.entrySeconds).toBe(0);

        // The pass was written for the region that is about to go away. The
        // feed has read the engine since the start, so its snapshot is where
        // the re-armed pass begins; the install's own fence is what its
        // snapshots are dated against, because the region is not the engine's
        // until that batch has drained.
        nativeEnginePlayheadFeed.reading = rollingReading(3.25);
        mocks.applyGraphCommands.mockResolvedValueOnce({ ...APPLIED, loopEnabled: true, admittedBatch: 7 });

        const result = await updateNativeLiveGraphSessionTransportMaps({ transportMaps: LOOPED_MAPS });

        expect(result).toEqual({ outcome: 'updated' });
        expect(nativeLiveAutomationWriter.epoch).toBeGreaterThan(epochAtStart);
        expect(nativeLiveAutomationWriter.pass).toMatchObject({
            entrySeconds: 3.25,
            provenAfterBatch: 7,
            looping: true,
        });
    });

    it('replaces the stale pair on a session parked by declined maps, and still does not roll it', async () => {
        mocks.setEngineTransportMaps.mockResolvedValueOnce({ outcome: 'declined', reason: 'malformed maps' });
        await startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });
        mocks.setEngineTransportMaps.mockClear();
        const batchesBefore = appliedBatches().length;

        const result = await updateNativeLiveGraphSessionTransportMaps({ transportMaps: LOOPED_MAPS });

        // The park exists to keep the *previous* take's tempo map and loop seam
        // unreachable, and this write is what replaces them — so it is welcome
        // here. What would not be is a transport command: `playing: true` would
        // set that engine rendering, which is the whole thing the park prevents.
        expect(result).toEqual({ outcome: 'updated' });
        expect(mocks.setEngineTransportMaps).not.toHaveBeenCalled();
        const added = appliedBatches().slice(batchesBefore);
        expect(added).toHaveLength(1);
        expect(added[0]?.commands).toEqual([{ kind: 'set-transport-maps', maps: LOOPED_MAPS }]);
    });

    it('keeps the session when the engine refuses the maps', async () => {
        await startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });
        mocks.applyGraphCommands.mockResolvedValueOnce({
            acceptance: 'rejected',
            application: 'not-applied',
            reason: 'no native engine is running',
        });

        const result = await updateNativeLiveGraphSessionTransportMaps({ transportMaps: LOOPED_MAPS });

        // A refused maps write says nothing about the topology or the handle it
        // was sent through; the engine simply keeps the pair it already held.
        expect(result).toEqual({ outcome: 'declined', reason: 'no native engine is running' });
        expect(nativeLiveGraphSession.backend).not.toBeNull();
    });

    it('never overtakes a start that is still in flight', async () => {
        let releaseStart = (): void => undefined;
        const startApplied = new Promise<void>((resolve) => {
            releaseStart = () => {
                resolve();
            };
        });
        mocks.applyGraphCommands.mockImplementationOnce(() => startApplied.then(() => APPLIED));

        const start = startHeldSession({
            positionSeconds: 0,
            transportMaps: FLAT_MAPS,
            sampleRate: SAMPLE_RATE,
        });
        const update = updateNativeLiveGraphSessionTransportMaps({ transportMaps: LOOPED_MAPS });
        releaseStart();
        await start;

        // Admitted ahead of the start, this would find no session to update and
        // decline — and then the start would install the region the musician had
        // already changed, leaving the engine looping at the old seam.
        expect(await update).toEqual({ outcome: 'updated' });
        expect(mocks.setEngineTransportMaps.mock.calls).toEqual([[FLAT_MAPS]]);
        expect(appliedBatches().at(-1)?.commands[0]).toEqual({ kind: 'set-transport-maps', maps: LOOPED_MAPS });
    });

    it('leaves a burst of loop edits settled on the region issued last, not the one that resolved last', async () => {
        await startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });
        mocks.applyGraphCommands.mockClear();

        // Dragging a loop brace commits a region per gesture, and the engine
        // keeps whichever pair reached it *last*. Round trips that resolve out
        // of order are the hazard: here the earliest edit is the slowest, so
        // issuing all three at once without the session chain would land the
        // 4-second region last and leave the engine wrapping two seconds before
        // the brace the musician let go of.
        const settleMs = new Map([
            [4, 30],
            [8, 10],
            [12, 0],
        ]);
        const reached: number[] = [];
        const settleByRegion = (input: { batch: unknown }): Promise<unknown> => {
            const batch = input.batch as NativeGraphWireBatch;
            const mapsCommand = batch.commands.find((command) => command.kind === 'set-transport-maps');
            const endSeconds =
                mapsCommand?.kind === 'set-transport-maps' ? (mapsCommand.maps.loopRegion?.endSeconds ?? 0) : 0;
            return new Promise((resolve) => {
                setTimeout(
                    () => {
                        reached.push(endSeconds);
                        resolve({ ...APPLIED, loopEnabled: true, admittedBatch: 1 });
                    },
                    settleMs.get(endSeconds) ?? 0
                );
            });
        };
        mocks.applyGraphCommands
            .mockImplementationOnce(settleByRegion)
            .mockImplementationOnce(settleByRegion)
            .mockImplementationOnce(settleByRegion);

        await Promise.all(
            [4, 8, 12].map((endSeconds) =>
                updateNativeLiveGraphSessionTransportMaps({
                    transportMaps: { ...LOOPED_MAPS, loopRegion: { enabled: true, startSeconds: 0, endSeconds } },
                })
            )
        );

        expect(reached).toEqual([4, 8, 12]);
    });
});

describe('stopNativeLiveGraphSession', () => {
    it('declines when no session ever started, which is the browser-build answer', async () => {
        const result = await stopNativeLiveGraphSession({ positionSeconds: 0 });

        expect(result).toEqual({ outcome: 'declined', reason: 'no live native graph session' });
        expect(mocks.applyGraphCommands).not.toHaveBeenCalled();
    });

    it('reopens every carrier gate with no session at all, and sends nothing to do it', async () => {
        // A stopped transport plays no timeline, so nothing the native engine
        // was carrying is being sounded — while a strip whose input a musician
        // is monitoring has to be heard *precisely* now. Gated behind a session
        // that does not exist, it would stay shut for good.
        await stopNativeLiveGraphSession({ positionSeconds: 0 });

        expect(mocks.carriedClaims).toEqual([{ ids: [], appliesBefore: 0 }]);
    });

    it('reopens the gates before the park command rather than behind its round trip', async () => {
        mocks.programmeOverride = PLAYING_PROGRAMME;
        await startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });
        const appliesAtStop = mocks.applyGraphCommands.mock.calls.length;
        mocks.carriedClaims = [];

        await stopNativeLiveGraphSession({ positionSeconds: 8 });

        // Released behind the apply, the monitored strip stays silent for a
        // whole bridge round trip after the musician stopped the transport.
        expect(mocks.carriedClaims).toEqual([{ ids: [], appliesBefore: appliesAtStop }]);
    });

    it('tells a started engine that playback stopped, and where the playhead came to rest', async () => {
        await startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });

        const result = await stopNativeLiveGraphSession({ positionSeconds: 8 });

        expect(result).toEqual({ outcome: 'stopped' });
        expect(appliedBatches().at(-1)?.commands).toEqual([
            { kind: 'set-transport', playing: false, positionSeconds: 8 },
        ]);
        // A stop that replaced would tear the graph down and take the plugin
        // runtimes standing on it with it; a stop is not a project close.
        expect(appliedBatches().at(-1)?.replaceTopology).toBeUndefined();
    });

    // A stop is a batch like any other, and an instance loaded while the
    // transport was rolling is taken by whichever batch comes next. When that
    // batch is the stop, nothing else follows it until the next start, so a
    // correction dropped here leaves the device reporting a plugin that
    // processes no audio while the engine has been rendering it all along.
    it('forwards the instances the stop’s batch took over', async () => {
        await startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });
        mocks.markExternalPluginEngineAttached.mockClear();
        mocks.applyGraphCommands.mockResolvedValueOnce({
            ...APPLIED,
            attachedPlugins: [{ instanceId: 'inst-stopped' }],
        });

        await stopNativeLiveGraphSession({ positionSeconds: 8 });

        expect(mocks.markExternalPluginEngineAttached.mock.calls).toEqual([[{ instanceId: 'inst-stopped' }]]);
    });

    it('keeps the session when the engine refuses the stop, so a playing engine stays reachable', async () => {
        await startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });
        mocks.applyGraphCommands.mockResolvedValue({
            acceptance: 'rejected',
            application: 'not-applied',
            reason: 'command-queue-full',
        });

        const result = await stopNativeLiveGraphSession({ positionSeconds: 8 });

        expect(result).toEqual({ outcome: 'declined', reason: 'command-queue-full' });
        expect(nativeLiveGraphSession.backend).not.toBeNull();
        // The feed polls the engine every animation frame. A refused stop must
        // still close it, or a stopped transport keeps a request in flight for
        // the rest of the session.
        expect(mocks.stopPlayheadFeed).toHaveBeenCalled();
    });

    // #3635: a refusal saying the engine no longer renders is the one
    // exception to keeping the session — the graph a kept handle would
    // strand is one nothing renders any more, so dropping it strands nothing.
    it('abandons the session when the stop is refused because the engine stopped rendering', async () => {
        await startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });
        mocks.applyGraphCommands.mockResolvedValue({
            acceptance: 'rejected',
            application: 'not-applied',
            reason:
                'engine-not-rendering: the output stream stopped calling back after reporting DeviceChanged; ' +
                'the engine refuses batches until rendering resumes',
        });

        const result = await stopNativeLiveGraphSession({ positionSeconds: 8 });

        expect(result).toEqual({
            outcome: 'declined',
            reason:
                'engine-not-rendering: the output stream stopped calling back after reporting DeviceChanged; ' +
                'the engine refuses batches until rendering resumes',
        });
        expect(nativeLiveGraphSession.backend).toBeNull();
        // Orphaned, not disposed: the engine behind this handle kept the
        // topology and the `playing` flag this session left it, and only a
        // resumed stream — `parkOrphanedNativeEngine.ts` — can still stop it.
        expect(mocks.openedBackends.map((backend) => backend.disposed)).toEqual([false]);
        expect(nativeLiveGraphSession.orphanedBackend).not.toBeNull();
        expect(mocks.notifyUser).toHaveBeenCalledTimes(1);
        expect(mocks.notifyUser.mock.calls[0]?.[1]).toBe('warning');
        // The notice a musician reads carries the prose, not the machine
        // prefix `isEngineNotRenderingRefusal` matches on.
        const [message] = mocks.notifyUser.mock.calls[0] as [string, string];
        expect(message).not.toContain('engine-not-rendering:');
        expect(message).toContain('the output stream stopped calling back after reporting DeviceChanged');
    });

    it('keeps the session on an ordinary standing refusal, and shows no abandon notice', async () => {
        await startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });
        mocks.applyGraphCommands.mockResolvedValue({
            acceptance: 'rejected',
            application: 'not-applied',
            reason: 'automation-queue-capacity — the mixer strip queue is full',
        });

        const result = await stopNativeLiveGraphSession({ positionSeconds: 8 });

        expect(result).toEqual({
            outcome: 'declined',
            reason: 'automation-queue-capacity — the mixer strip queue is full',
        });
        expect(nativeLiveGraphSession.backend).not.toBeNull();
        expect(mocks.notifyUser).not.toHaveBeenCalled();
    });

    it('never overtakes a start that is still in flight', async () => {
        let releaseStart = (): void => undefined;
        const startApplied = new Promise<void>((resolve) => {
            releaseStart = () => {
                resolve();
            };
        });
        mocks.applyGraphCommands.mockImplementationOnce(() => startApplied.then(() => APPLIED));

        const start = startHeldSession({
            positionSeconds: 0,
            transportMaps: FLAT_MAPS,
            sampleRate: SAMPLE_RATE,
        });
        const stop = stopNativeLiveGraphSession({ positionSeconds: 4 });
        releaseStart();
        await start;
        const stopResult = await stop;

        expect(stopResult).toEqual({ outcome: 'stopped' });
        // Topology, then the roll the start owns, and only then the stop. A
        // stop admitted between the two would park an engine the start is
        // about to set rolling, and the session would play with no transport.
        expect(appliedBatches()).toHaveLength(3);
        expect(appliedBatches()[0]?.commands[0]).toEqual({ kind: 'set-monitor-shadow', shadowed: false });
        expect(appliedBatches()[1]?.commands).toEqual([
            { kind: 'set-transport', playing: true, positionSeconds: 0, locate: false },
        ]);
        expect(appliedBatches()[2]?.commands).toEqual([{ kind: 'set-transport', playing: false, positionSeconds: 4 }]);
    });
});

describe('repositionNativeLiveGraphSession', () => {
    it('declines when no session ever started, which is the browser-build answer', async () => {
        const result = await repositionNativeLiveGraphSession({ positionSeconds: 4 });

        expect(result).toEqual({ outcome: 'declined', reason: 'no live native graph session' });
        expect(mocks.applyGraphCommands).not.toHaveBeenCalled();
    });

    it('locates a rolling engine with the transport alone, re-sending neither topology nor maps', async () => {
        await startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });
        mocks.setEngineTransportMaps.mockClear();

        const result = await repositionNativeLiveGraphSession({ positionSeconds: 12.5 });

        expect(result).toEqual({ outcome: 'repositioned' });
        // The loop region and the tempo and meter maps are owned by their own
        // engine commands and survive a locate untouched, so a reposition that
        // re-sent them would be re-stating what the engine already holds.
        expect(mocks.setEngineTransportMaps).not.toHaveBeenCalled();
        expect(appliedBatches().at(-1)?.commands).toEqual([
            { kind: 'set-transport', playing: true, positionSeconds: 12.5 },
        ]);
        // A locate that replaced would tear down the topology the plugin
        // runtimes are standing on to move the playhead a few beats.
        expect(appliedBatches().at(-1)?.replaceTopology).toBeUndefined();
    });

    // The fader is a smoother the engine advances per sample, holding no frame
    // for the seek to invalidate, so a locate leaves the master level exactly
    // where it stands and a restate here would carry no work.
    it('leaves the master level alone, because a locate cannot reach the fader', async () => {
        await startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });
        masterGainState.gain = 0.6;

        await repositionNativeLiveGraphSession({ positionSeconds: 12.5 });

        expect(appliedBatches().at(-1)?.commands).toEqual([
            { kind: 'set-transport', playing: true, positionSeconds: 12.5 },
        ]);
    });

    // Every route that applies a batch carries the correction, because any
    // batch may be the one that finds an instance parked: a plugin loaded while
    // the session was already rolling is taken by whatever batch comes next,
    // and a locate is a batch.
    it('forwards the instances a locate’s batch took over', async () => {
        await startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });
        mocks.markExternalPluginEngineAttached.mockClear();
        mocks.applyGraphCommands.mockResolvedValueOnce({
            ...APPLIED,
            attachedPlugins: [{ instanceId: 'inst-located' }],
        });

        await repositionNativeLiveGraphSession({ positionSeconds: 12.5 });

        expect(mocks.markExternalPluginEngineAttached.mock.calls).toEqual([[{ instanceId: 'inst-located' }]]);
    });

    it('refuses to roll an engine the session parked because its maps were declined', async () => {
        mocks.setEngineTransportMaps.mockResolvedValueOnce({ outcome: 'declined', reason: 'malformed maps' });
        await startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });
        const batchesBefore = appliedBatches().length;

        const result = await repositionNativeLiveGraphSession({ positionSeconds: 12.5 });

        // `playing: true` would set that engine rolling under the *previous*
        // take's tempo map and loop seam — the exact state the park exists to
        // keep unreachable — while Web Audio plays straight through it.
        expect(result).toEqual({ outcome: 'declined', reason: 'native transport is parked' });
        expect(appliedBatches()).toHaveLength(batchesBefore);
    });

    it('sends nothing to an engine a stop already parked', async () => {
        await startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });
        await stopNativeLiveGraphSession({ positionSeconds: 8 });
        const batchesBefore = appliedBatches().length;

        const result = await repositionNativeLiveGraphSession({ positionSeconds: 12.5 });

        expect(result).toEqual({ outcome: 'declined', reason: 'native transport is parked' });
        expect(appliedBatches()).toHaveLength(batchesBefore);
    });

    it('keeps the session when the engine refuses the locate', async () => {
        await startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });
        mocks.applyGraphCommands.mockResolvedValue({
            acceptance: 'rejected',
            application: 'not-applied',
            reason: 'command-queue-full',
        });

        const result = await repositionNativeLiveGraphSession({ positionSeconds: 12.5 });

        expect(result).toEqual({ outcome: 'declined', reason: 'command-queue-full' });
        expect(nativeLiveGraphSession.backend).not.toBeNull();
    });

    it('never overtakes a start that is still in flight', async () => {
        let releaseStart = (): void => undefined;
        const startApplied = new Promise<void>((resolve) => {
            releaseStart = () => {
                resolve();
            };
        });
        mocks.applyGraphCommands.mockImplementationOnce(() => startApplied.then(() => APPLIED));

        const start = startHeldSession({
            positionSeconds: 0,
            transportMaps: FLAT_MAPS,
            sampleRate: SAMPLE_RATE,
        });
        const reposition = repositionNativeLiveGraphSession({ positionSeconds: 12.5 });
        releaseStart();
        await start;

        // Admitted ahead of the start, this would locate the session it is
        // replacing and then be overwritten by the start's own roll at the old
        // position — the seek silently lost.
        expect(await reposition).toEqual({ outcome: 'repositioned' });
        expect(appliedBatches()[1]?.commands).toEqual([
            { kind: 'set-transport', playing: true, positionSeconds: 0, locate: false },
        ]);
        expect(appliedBatches()[2]?.commands).toEqual([
            { kind: 'set-transport', playing: true, positionSeconds: 12.5 },
        ]);
    });

    it('leaves a burst of locates settled where the gesture ended, not where the round trips resolved', async () => {
        await startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });

        // A drag-scrub emits one seek per pointer frame, and the engine keeps
        // whichever locate reached it *last*. Round trips that resolve out of
        // order are the hazard: here the earliest locate is the slowest, so
        // issuing all three at once without the session chain would land 12
        // first and 4 last, leaving the engine four seconds behind a gesture
        // that ended at twelve.
        const settleMs = new Map([
            [4, 30],
            [8, 10],
            [12, 0],
        ]);
        const reached: number[] = [];
        mocks.applyGraphCommands.mockImplementation(({ batch }) => {
            const command = (batch as AudioGraphCommandBatch).commands[0];
            const position = command?.kind === 'set-transport' ? command.positionSeconds : -1;
            return new Promise((resolve) => {
                setTimeout(
                    () => {
                        reached.push(position);
                        resolve(APPLIED);
                    },
                    settleMs.get(position) ?? 0
                );
            });
        });

        await Promise.all([4, 8, 12].map((positionSeconds) => repositionNativeLiveGraphSession({ positionSeconds })));

        expect(reached).toEqual([4, 8, 12]);
    });

    // The locate drops the sounding notes (`RampedParam::cancel_from` for
    // automation, the analogous clear on the note store), so a carried
    // strip's instrument has to be re-addressed from the position the engine
    // just moved to — not left silent until the next full session start.
    it('schedules the carried Fermenter strip again after a locate', async () => {
        // Keep one attack behind the locate and one ahead: carriage must be
        // retained without replaying the old attack after its frame passed.
        mocks.midiNoteSeconds = [0, 13];
        offlinePpqEndpointProjectorState.project = projectPpqEndpoints;
        offlinePpqEndpointProjectorState.resolveTempoAtBeat = () => 120;
        trackStore.set({
            tracks: [
                createTrack({
                    id: 'midi-1',
                    kind: 'midi',
                    devices: [
                        { id: 'ferm-1', name: 'Fermenter', type: 'fermenter', bypassed: false, parameterValues: {} },
                    ],
                    clips: [midiClip('clip-1', 'midi-1')],
                }),
            ],
            selectedTrackId: null,
            ghostClips: [],
        });
        await startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });
        mocks.applyGraphCommands.mockClear();

        await repositionNativeLiveGraphSession({ positionSeconds: 12.5 });

        expect(scheduledMidiTargets()).toEqual([{ trackId: 'midi-1', deviceId: 'ferm-1' }]);
        expect(
            mocks.applyGraphCommands.mock.calls
                .flatMap(([input]) => (input.batch as NativeGraphWireBatch).commands)
                .flatMap((command) => {
                    if (command.kind !== 'schedule-midi') {
                        return [];
                    }
                    return command.notes.map((note) => note.time);
                })
        ).toEqual([13]);
    });
});

describe('the live-hold releases the session owes the engine (#7685)', () => {
    const REFUSED = { acceptance: 'rejected', application: 'not-applied', reason: 'engine-not-running' };

    function releaseBatches(): AudioGraphCommandBatch[] {
        return appliedBatches().filter((batch) =>
            batch.commands.some((command) => command.kind === 'release-live-holds')
        );
    }

    afterEach(() => {
        clearPendingLiveHoldReleases();
    });

    it('pays a release the engine refused behind the next batch the engine applies, whoever sent it', async () => {
        await startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });
        mocks.applyGraphCommands.mockResolvedValueOnce(REFUSED);
        await releaseNativeLiveHolds({ channel: 3, holds: ['sustain'] });
        expect(releaseBatches()).toHaveLength(1);

        await repositionNativeLiveGraphSession({ positionSeconds: 12.5 });
        await nativeLiveGraphSession.pending;

        expect(releaseBatches()).toHaveLength(2);
        expect(appliedBatches().at(-1)?.commands).toEqual([
            { kind: 'release-live-holds', channel: 3, holds: ['sustain'] },
        ]);
        expect(Array.from(pendingLiveHoldMasks)).toEqual(Array.from({ length: 16 }, () => 0));
    });

    it("lets go the player's holds first when an orphaned engine is parked", async () => {
        const apply = vi.fn<AudioGraphBackend['apply']>(async () => ({
            acceptance: 'accepted',
            application: 'applied',
            runtimeRevision: 1,
            reports: [],
        }));
        nativeLiveGraphSession.orphanedBackend = { backendId: 'stub-orphan', apply, dispose: vi.fn() };

        await parkOrphanedNativeEngine();

        expect(apply).toHaveBeenCalledTimes(1);
        expect(apply.mock.calls[0]?.[0].commands[0]).toEqual({ kind: 'release-live-holds' });
        expect(nativeLiveGraphSession.orphanedBackend).toBeNull();
    });

    it('never resends a release owed to the session a new start replaces', async () => {
        pendingLiveHoldMasks[3] = 1;

        await startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });
        await nativeLiveGraphSession.pending;

        expect(releaseBatches()).toEqual([]);
        expect(Array.from(pendingLiveHoldMasks)).toEqual(Array.from({ length: 16 }, () => 0));
    });
});

describe('the chain record a rolling mirror addresses', () => {
    /**
     * The record is built from the engine's reports, never from the commands
     * the batch carried. A device the mapper degraded was asked for and is not
     * in the chain, so a record built from requests would place every later
     * insert one slot wrong.
     */
    it('is the reports of the topology batch, not the devices it asked for', async () => {
        mocks.applyGraphCommands.mockResolvedValue({
            ...APPLIED,
            reports: [
                { kind: 'track', id: 'audio-1', deviceIds: ['device-built'] },
                { kind: 'bus', id: 'bus-1', deviceIds: [] },
            ],
        });

        await startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });

        expect([...nativeLiveGraphSession.nativeChainByStripId]).toEqual([
            ['audio-1', ['device-built']],
            ['bus-1', []],
        ]);
    });

    /**
     * A topology batch tears every strip down inside its own fence, so a strip
     * the newest one does not report is a strip the engine no longer has.
     * Merging would leave a mirror addressing a chain that was replaced.
     */
    it('is replaced by the newest topology batch rather than merged into', async () => {
        mocks.applyGraphCommands.mockResolvedValue({
            ...APPLIED,
            reports: [{ kind: 'track', id: 'gone-next-time', deviceIds: ['device-a'] }],
        });
        await startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });
        mocks.applyGraphCommands.mockResolvedValue({
            ...APPLIED,
            reports: [{ kind: 'track', id: 'audio-1', deviceIds: [] }],
        });

        await startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });

        expect(nativeLiveGraphSession.nativeChainByStripId.has('gone-next-time')).toBe(false);
        expect(nativeLiveGraphSession.nativeChainByStripId.has('audio-1')).toBe(true);
    });

    /**
     * A start that threw past its topology batch leaves a record describing a
     * graph reachable through no handle. A mirror reading it would send a chain
     * edit into a session that was abandoned.
     */
    it('is cleared when a start is abandoned after its topology landed', async () => {
        mocks.applyGraphCommands.mockResolvedValueOnce({
            ...APPLIED,
            reports: [{ kind: 'track', id: 'audio-1', deviceIds: ['device-a'] }],
        });
        mocks.setEngineTransportMaps.mockImplementationOnce(() => Promise.reject(new Error('bridge dropped')));

        await expect(
            startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE })
        ).rejects.toThrow('bridge dropped');

        expect([...nativeLiveGraphSession.nativeChainByStripId]).toEqual([]);
    });

    /** Forgotten with the roll it described: the next play records its own. */
    it('is cleared once the stop the engine took has parked the transport', async () => {
        mocks.applyGraphCommands.mockResolvedValue({
            ...APPLIED,
            reports: [{ kind: 'track', id: 'audio-1', deviceIds: ['device-a'] }],
        });
        await startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });

        await stopNativeLiveGraphSession({ positionSeconds: 3 });

        expect([...nativeLiveGraphSession.nativeChainByStripId]).toEqual([]);
    });

    /**
     * A refused stop leaves a still-rolling engine, and forgetting its chains
     * would strand every later edit on "strip not built" for a session that is
     * still sounding.
     */
    it('survives a stop the engine refused', async () => {
        mocks.applyGraphCommands.mockResolvedValue({
            ...APPLIED,
            reports: [{ kind: 'track', id: 'audio-1', deviceIds: ['device-a'] }],
        });
        await startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });
        mocks.applyGraphCommands.mockResolvedValue({
            acceptance: 'rejected',
            application: 'not-applied',
            reason: 'transport busy',
        });

        await stopNativeLiveGraphSession({ positionSeconds: 3 });

        expect([...nativeLiveGraphSession.nativeChainByStripId]).toEqual([['audio-1', ['device-a']]]);
    });

    /**
     * The claim projects the chains of a batch the engine then refuses whole,
     * so an uncorrected record would name bodies nothing ever built — and the
     * held question would answer true for a device the engine has never held.
     * The empty record the stop left is the truthful one to restore.
     */
    it('is cleared when the engine refuses the first batch the claim projected', async () => {
        mocks.applyGraphCommands.mockResolvedValue({
            ...APPLIED,
            reports: [{ kind: 'track', id: 'audio-1', deviceIds: ['device-a'] }],
        });
        await startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });
        await stopNativeLiveGraphSession({ positionSeconds: 3 });

        const addedDevice: Device = {
            id: 'dev-1',
            name: 'Fermenter',
            type: 'fermenter',
            bypassed: false,
            parameterValues: {},
        };
        trackStore.set({
            tracks: [createTrack({ id: 'audio-1', devices: [addedDevice] })],
            selectedTrackId: null,
            ghostClips: [],
        });
        mocks.topologyOverride = [
            { ...CARRIED_STRIP, devices: [addedDevice] },
            { kind: 'set-transport', playing: false, positionSeconds: 0 },
        ];
        mocks.applyGraphCommands.mockResolvedValue({
            acceptance: 'rejected',
            application: 'not-applied',
            reason: 'transport busy',
        });

        await startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });

        expect(isDeviceHeldByNativeSession('audio-1', 'dev-1')).toBe(false);
    });

    /**
     * A park the engine refused keeps the session it failed to stop: the engine
     * is still rolling, and the record it kept is the only account of the graph
     * it is sounding. A later start whose first batch is refused changed
     * nothing that engine holds, so the record the start found is the one to
     * hand back — emptied, the still-sounding session loses every mirror edit
     * to "strip not built" and every held message to "no body".
     */
    it('keeps the monitored carrier when a successor topology is refused after a refused stop', async () => {
        trackStore.set({
            tracks: [createTrack({ id: 'mic', inputMonitoring: 'on' })],
            selectedTrackId: null,
            ghostClips: [],
        });
        vi.mocked(readSettledDefaultMonitorTrackIds).mockReturnValue(['mic']);
        const engineIncarnation = '12345678-1234-4234-8234-123456789abc:1';
        mocks.applyGraphCommands.mockResolvedValueOnce({ ...APPLIED, engineIncarnation, admittedBatch: 5 });
        vi.mocked(getEngineTransportPosition).mockResolvedValue({
            ...rollingReading(0),
            playing: false,
            engineIncarnation,
            batchesApplied: 10,
            inputMonitorReady: true,
        });
        await startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });
        const owner = nativeLiveGraphSession.backend;
        const routes = nativeLiveGraphSession.stripRoutes;
        const chains = nativeLiveGraphSession.nativeChainByStripId;
        expect(mocks.setNativeCarriedTracks).toHaveBeenLastCalledWith(new Set(['mic']));
        mocks.applyGraphCommands.mockResolvedValue({
            acceptance: 'rejected',
            application: 'not-applied',
            reason: 'busy',
        });
        await stopNativeLiveGraphSession({ positionSeconds: 1 });
        vi.mocked(readSettledDefaultMonitorTrackIds).mockReturnValue([]);
        trackStore.set({ tracks: [createTrack({ id: 'other' })], selectedTrackId: null, ghostClips: [] });
        mocks.topologyOverride = [{ ...CARRIED_STRIP, trackId: 'other' }];
        const before = mocks.carriedClaims.length;
        expect(
            await startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE })
        ).toEqual({ outcome: 'declined', reason: 'busy' });
        expect(mocks.carriedClaims).toHaveLength(before);
        expect(mocks.setNativeCarriedTracks).toHaveBeenLastCalledWith(new Set(['mic']));
        expect(nativeLiveGraphSession.backend).toBe(owner);
        expect(nativeLiveGraphSession.inputMonitorTrackIds).toEqual(['mic']);
        expect(nativeLiveGraphSession.stripRoutes).toBe(routes);
        expect(nativeLiveGraphSession.nativeChainByStripId).toEqual(chains);
    });

    it.each([
        { monitor: 'audible' as const, expected: new Set(['other']) },
        { monitor: 'shadowed' as const, expected: new Set<string>() },
    ])('reconciles the monitored carrier after an applied $monitor successor', async ({ monitor, expected }) => {
        trackStore.set({
            tracks: [createTrack({ id: 'mic', inputMonitoring: 'on' })],
            selectedTrackId: null,
            ghostClips: [],
        });
        vi.mocked(readSettledDefaultMonitorTrackIds).mockReturnValue(['mic']);
        const engineIncarnation = '12345678-1234-4234-8234-123456789abc:1';
        mocks.applyGraphCommands.mockResolvedValueOnce({ ...APPLIED, engineIncarnation, admittedBatch: 5 });
        vi.mocked(getEngineTransportPosition).mockResolvedValue({
            ...rollingReading(0),
            playing: false,
            engineIncarnation,
            batchesApplied: 10,
            inputMonitorReady: true,
        });
        await startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });
        const prior = nativeLiveGraphSession.backend;
        mocks.applyGraphCommands.mockResolvedValueOnce({
            acceptance: 'rejected',
            application: 'not-applied',
            reason: 'busy',
        });
        await stopNativeLiveGraphSession({ positionSeconds: 1 });
        vi.mocked(readSettledDefaultMonitorTrackIds).mockReturnValue([]);
        trackStore.set({ tracks: [createTrack({ id: 'other' })], selectedTrackId: null, ghostClips: [] });
        mocks.topologyOverride = [{ ...CARRIED_STRIP, trackId: 'other' }];
        const submitted = Promise.withResolvers<void>();
        const reply = Promise.withResolvers<unknown>();
        mocks.applyGraphCommands.mockImplementationOnce(() => {
            submitted.resolve();
            return reply.promise;
        });
        const starting = startHeldSession({
            positionSeconds: 0,
            transportMaps: FLAT_MAPS,
            sampleRate: SAMPLE_RATE,
            monitor,
        });
        await submitted.promise;
        try {
            expect(mocks.setNativeCarriedTracks).toHaveBeenLastCalledWith(new Set(['mic']));
            expect(nativeLiveGraphSession.backend).toBe(prior);
        } finally {
            reply.resolve(APPLIED);
            await starting;
        }
        expect(await starting).toMatchObject({ outcome: 'started' });
        expect(mocks.setNativeCarriedTracks).toHaveBeenLastCalledWith(expected);
        expect(nativeLiveGraphSession.backend).not.toBe(prior);
        expect(nativeLiveGraphSession.inputMonitorTrackIds).toEqual([]);
        expect(mocks.openedBackends.map((backend) => backend.disposed)).toEqual([true, false]);
    });

    it('survives a refused start that follows the park the engine refused', async () => {
        mocks.applyGraphCommands.mockResolvedValue({
            ...APPLIED,
            reports: [{ kind: 'track', id: 'audio-1', deviceIds: ['device-a'] }],
        });
        await startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });
        mocks.applyGraphCommands.mockResolvedValue({
            acceptance: 'rejected',
            application: 'not-applied',
            reason: 'transport busy',
        });

        await stopNativeLiveGraphSession({ positionSeconds: 3 });

        const addedDevice: Device = {
            id: 'dev-1',
            name: 'Fermenter',
            type: 'fermenter',
            bypassed: false,
            parameterValues: {},
        };
        trackStore.set({
            tracks: [createTrack({ id: 'audio-1', devices: [addedDevice] })],
            selectedTrackId: null,
            ghostClips: [],
        });
        mocks.topologyOverride = [
            { ...CARRIED_STRIP, devices: [addedDevice] },
            { kind: 'set-transport', playing: false, positionSeconds: 0 },
        ];

        await startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });

        expect(isDeviceHeldByNativeSession('audio-1', 'device-a')).toBe(true);
        // The survivor's record is restored, not merged with the projection:
        // the added device names a body the engine has never built.
        expect(isDeviceHeldByNativeSession('audio-1', 'dev-1')).toBe(false);
        expect([...nativeLiveGraphSession.nativeChainByStripId]).toEqual([['audio-1', ['device-a']]]);
    });
});

/**
 * #4785 — the start claims its strips before the first await but recorded the
 * engine's chains only after the apply landed, and Stop had cleared the record,
 * so the whole start window answered "not carried" to the write doors: an edit
 * made while the start was in flight was sent nowhere, and the engine rolled
 * with the value the pre-edit projection had carried until the next Play.
 */
describe('an edit issued while the start apply is pending (#4785)', () => {
    const FERMENTER_DEVICE: Device = {
        id: 'dev-1',
        name: 'Fermenter',
        type: 'fermenter',
        bypassed: false,
        parameterValues: {},
    };

    let releaseFirstApply: (value: unknown) => void = () => {};

    function heldFirstApply(): Promise<unknown> {
        return new Promise((resolve) => {
            releaseFirstApply = resolve;
        });
    }

    it('reaches the engine with a carried built-in write made during the start window', async () => {
        trackStore.set({
            tracks: [createTrack({ id: 'audio-1', devices: [FERMENTER_DEVICE] })],
            selectedTrackId: null,
            ghostClips: [],
        });
        mocks.topologyOverride = [
            { ...CARRIED_STRIP, devices: [FERMENTER_DEVICE] },
            { kind: 'set-transport', playing: false, positionSeconds: 0 },
        ];
        mocks.applyGraphCommands.mockImplementationOnce(() => heldFirstApply());

        const start = startHeldSession({ positionSeconds: 0, transportMaps: FLAT_MAPS, sampleRate: SAMPLE_RATE });

        // The optimistic claim has run and the first apply is still in flight —
        // the exact window the defect named.
        await vi.waitFor(() => expect(nativeLiveGraphSession.carriedStripIds.size).toBe(1));
        expect(mocks.applyGraphCommands).toHaveBeenCalledTimes(1);

        // The carriage both write doors read. Unfixed, the empty chain record
        // answers false here and the edit below is sent nowhere.
        expect(isDeviceCarriedByNativeSession('audio-1', 'dev-1')).toBe(true);

        updateDeviceParam('audio-1', 'dev-1', 'oscEngine', 0.75);

        releaseFirstApply({ ...APPLIED, reports: [{ kind: 'track', id: 'audio-1', deviceIds: ['dev-1'] }] });
        await start;

        // The edit queued behind the start on the session chain: the topology
        // batch, the roll, then one write carrying the moved value in the
        // body's own name. Read in the wire shape — the flattened form the
        // engine is actually handed.
        await vi.waitFor(() => {
            const writes = appliedBatches().filter((batch) =>
                batch.commands.some((command) => command.kind === 'set-device-parameters')
            );
            expect(writes).toHaveLength(1);
            expect(writes[0]!.commands).toContainEqual({
                kind: 'set-device-parameters',
                trackId: 'audio-1',
                deviceId: 'dev-1',
                values: { engine: 0.75 },
            });
        });
        expect(mocks.wireCalls).toEqual(['apply', 'apply', 'apply']);
    });
});

describe('native NAM initial ownership requires actual model drain', () => {
    const rollingJoinCheckpoints = [
        'maps',
        'roll-material',
        'roll-position',
        'roll-admission',
        'project-retirement',
        'epoch-retirement',
        'backend-retirement',
        'backend-disposal',
    ] as const;
    it.each(rollingJoinCheckpoints)(
        'keeps the NAM rolling join honest at %s after matching model readback',
        async (checkpoint) => {
            const receipt = {
                trackId: 'audio-1',
                deviceId: 'd-nam',
                engineId: '1',
                targetGeneration: '42',
                requestId: 'rolling-join',
                contentHash: 'a'.repeat(64),
            };
            mocks.topologyOverride = [
                {
                    ...CARRIED_STRIP,
                    devices: [
                        {
                            id: receipt.deviceId,
                            name: 'Grinder',
                            type: 'grinder',
                            bypassed: false,
                            parameterValues: {},
                            grinderModel: {
                                requestId: receipt.requestId,
                                modelJson:
                                    '{"architecture":"Linear","config":{"receptive_field":1,"bias":false},"weights":[0.5]}',
                            },
                        },
                    ],
                },
                {
                    ...SCHEDULED_CLIP,
                    playback: { ...SCHEDULED_CLIP.playback, source: { sourceId: 'sample-1', buffer: MATERIAL } },
                },
            ];
            let matchingReadbacks = 0;
            vi.mocked(getEngineTransportPosition).mockImplementation(async () => {
                matchingReadbacks += 1;
                return {
                    ...rollingReading(0),
                    playing: false,
                    engineId: receipt.engineId,
                    batchesApplied: 7,
                    grinderModels: [receipt],
                };
            });
            let mapsEntered!: () => void;
            const installingMaps = new Promise<void>((resolve) => {
                mapsEntered = resolve;
            });
            let releaseMaps!: (value: SetEngineTransportMapsResult) => void;
            const mapsAnswer = new Promise<SetEngineTransportMapsResult>((resolve) => {
                releaseMaps = resolve;
            });
            const appliedMaps: SetEngineTransportMapsResult = {
                outcome: 'applied',
                applied: {
                    sampleRate: SAMPLE_RATE,
                    tempoSegments: 1,
                    timeSignatureSegments: 1,
                    loopEnabled: false,
                    admittedBatch: 8,
                },
            };
            mocks.setEngineTransportMaps.mockImplementationOnce(() => {
                mapsEntered();
                return mapsAnswer;
            });
            let materialEntered!: () => void;
            const preparingRoll = new Promise<void>((resolve) => {
                materialEntered = resolve;
            });
            let releaseMaterial!: () => void;
            const materialAnswer = new Promise<void>((resolve) => {
                releaseMaterial = resolve;
            });
            const lifecycle = transport.timelineSampleLifecycle;
            if (!lifecycle) {
                throw new Error('the protocol fixture must expose timeline leases');
            }
            let preparations = 0;
            let rollLease: string | undefined;
            const timelineSampleLifecycle = vi.fn(async (request: Parameters<typeof lifecycle>[0]) => {
                const answer = await lifecycle(request);
                if (request.action === 'prepare') {
                    preparations += 1;
                    if (preparations === 2) {
                        if (
                            typeof answer !== 'object' ||
                            answer === null ||
                            !('lease' in answer) ||
                            typeof answer.lease !== 'string'
                        ) {
                            throw new TypeError('the roll must prepare its exact timeline lease');
                        }
                        rollLease = answer.lease;
                        materialEntered();
                        await materialAnswer;
                    }
                }
                return answer;
            });
            mocks.availability = { available: true, transport: { ...transport, timelineSampleLifecycle } };
            let rollEntered!: () => void;
            const sendingRoll = new Promise<void>((resolve) => {
                rollEntered = resolve;
            });
            let releaseRoll!: (value: unknown) => void;
            const rollAnswer = new Promise<unknown>((resolve) => {
                releaseRoll = resolve;
            });
            let sentRollPosition: number | undefined;
            mocks.applyGraphCommands.mockImplementation(async ({ batch }) => {
                const wire = batch as NativeGraphWireBatch;
                if (wire.replaceTopology) {
                    return {
                        ...APPLIED,
                        admittedBatch: 7,
                        engineId: receipt.engineId,
                        grinderModels: [receipt],
                        reports: [{ kind: 'track', id: 'audio-1', deviceIds: [receipt.deviceId] }],
                    };
                }
                const roll = wire.commands.find((command) => command.kind === 'set-transport' && command.playing);
                if (roll?.kind === 'set-transport') {
                    sentRollPosition = roll.positionSeconds;
                    rollEntered();
                    return rollAnswer;
                }
                return APPLIED;
            });
            mocks.contextSeconds = 10;
            const starting = startNativeLiveGraphSession({
                positionSeconds: 2.5,
                transport: { kind: 'rolling', anchoredAtContextSeconds: 10 },
                transportMaps: FLAT_MAPS,
                sampleRate: SAMPLE_RATE,
                monitor: 'audible',
            });
            try {
                await installingMaps;
                expect(matchingReadbacks).toBe(1);
                expect(sentRollPosition).toBeUndefined();
                if (checkpoint === 'maps') {
                    expect(nativeLiveGraphSession.carriedStripIds.has('audio-1')).toBe(false);
                    expect(mocks.carriedClaims.at(-1)?.ids ?? []).not.toContain('audio-1');
                    expect(nativeLiveGraphSession.audibleCarrier).toBe(false);
                }
                releaseMaps(appliedMaps);
                await preparingRoll;
                expect(preparations).toBe(2);
                expect(sentRollPosition).toBeUndefined();
                if (checkpoint === 'roll-material') {
                    expect(nativeLiveGraphSession.carriedStripIds.has('audio-1')).toBe(false);
                    expect(mocks.carriedClaims.at(-1)?.ids ?? []).not.toContain('audio-1');
                }
                if (
                    checkpoint === 'project-retirement' ||
                    checkpoint === 'epoch-retirement' ||
                    checkpoint === 'backend-retirement' ||
                    checkpoint === 'backend-disposal'
                ) {
                    if (checkpoint === 'project-retirement') {
                        trackStore.set({
                            tracks: [createTrack({ id: 'successor' })],
                            selectedTrackId: null,
                            ghostClips: [],
                        });
                    } else if (checkpoint === 'epoch-retirement') {
                        nativeLiveGraphSession.rearmEpoch += 1;
                    } else if (checkpoint === 'backend-retirement') {
                        nativeLiveGraphSession.backend = {
                            backendId: 'successor',
                            apply: vi.fn(),
                            dispose: vi.fn(),
                        };
                    } else {
                        nativeLiveGraphSession.backend?.dispose();
                    }
                    releaseMaterial();
                    await expect(starting).resolves.toMatchObject({ outcome: 'started' });
                    expect(sentRollPosition).toBeUndefined();
                    expect(mocks.applyGraphCommands).toHaveBeenCalledTimes(1);
                    expect(mocks.carriedClaims.flatMap((claim) => claim.ids)).not.toContain('audio-1');
                    expect(nativeLiveGraphSession.audibleCarrier).toBe(false);
                    expect(nativeLiveGraphSession.rolling).toBe(false);
                    expect(rollLease).toEqual(expect.any(String));
                    expect(timelineSampleLifecycle).toHaveBeenCalledWith({ action: 'release', lease: rollLease });
                    return;
                }
                // Web Audio advances while the native roll still cannot be sent.
                mocks.contextSeconds = 10.4;
                releaseMaterial();
                await sendingRoll;
                if (checkpoint === 'roll-position') {
                    expect(sentRollPosition).toBeCloseTo(2.9, 9);
                }
                if (checkpoint === 'roll-admission') {
                    expect(nativeLiveGraphSession.carriedStripIds.has('audio-1')).toBe(true);
                    expect(mocks.carriedClaims.at(-1)?.ids).toContain('audio-1');
                }
            } finally {
                releaseMaps(appliedMaps);
                releaseMaterial();
                releaseRoll({ ...APPLIED, admittedBatch: 9 });
                await starting;
            }
        }
    );

    it.each(['project', 'epoch', 'backend'] as const)(
        'refuses %s invalidation during PCM preparation before any native admission',
        async (change) => {
            const receipt = {
                trackId: 'audio-1',
                deviceId: 'd-nam',
                engineId: '1',
                targetGeneration: '42',
                requestId: 'cold',
                contentHash: 'a'.repeat(64),
            };
            mocks.topologyOverride = [
                {
                    ...CARRIED_STRIP,
                    devices: [
                        {
                            id: 'd-nam',
                            name: 'Grinder',
                            type: 'grinder',
                            bypassed: false,
                            parameterValues: {},
                            grinderModel: {
                                requestId: receipt.requestId,
                                modelJson:
                                    '{"architecture":"Linear","config":{"receptive_field":1,"bias":false},"weights":[0.5]}',
                            },
                        },
                    ],
                },
                {
                    ...SCHEDULED_CLIP,
                    playback: { ...SCHEDULED_CLIP.playback, source: { sourceId: 'sample-1', buffer: MATERIAL } },
                },
            ];
            mocks.applyGraphCommands.mockResolvedValue({
                ...APPLIED,
                admittedBatch: 7,
                engineId: receipt.engineId,
                grinderModels: [receipt],
            });
            vi.mocked(getEngineTransportPosition).mockResolvedValue({
                ...rollingReading(0),
                engineId: receipt.engineId,
                batchesApplied: 7,
                grinderModels: [receipt],
            });
            const lifecycle = transport.timelineSampleLifecycle;
            if (!lifecycle) {
                throw new Error('the protocol fixture must expose timeline leases');
            }
            let entered!: () => void;
            const preparing = new Promise<void>((resolve) => {
                entered = resolve;
            });
            let release!: () => void;
            const held = new Promise<void>((resolve) => {
                release = resolve;
            });
            let preparedLease: string | undefined;
            const timelineSampleLifecycle = vi.fn(async (request: Parameters<typeof lifecycle>[0]) => {
                const result = await lifecycle(request);
                if (request.action === 'prepare') {
                    if (typeof result !== 'object' || result === null || !('lease' in result)) {
                        throw new Error('the protocol fixture must return its prepared lease');
                    }
                    if (typeof result.lease !== 'string') {
                        throw new TypeError('the protocol fixture must return a string lease');
                    }
                    preparedLease = result.lease;
                    entered();
                    await held;
                }
                return result;
            });
            mocks.availability = { available: true, transport: { ...transport, timelineSampleLifecycle } };
            const starting = startHeldSession({
                positionSeconds: 0,
                transportMaps: FLAT_MAPS,
                sampleRate: SAMPLE_RATE,
                monitor: 'audible',
            });
            await preparing;
            try {
                if (change === 'project') {
                    trackStore.set({
                        tracks: [createTrack({ id: 'successor' })],
                        selectedTrackId: null,
                        ghostClips: [],
                    });
                } else if (change === 'epoch') {
                    nativeLiveGraphSession.rearmEpoch += 1;
                } else {
                    nativeLiveGraphSession.backend = {
                        backendId: 'successor',
                        apply: vi.fn(),
                        dispose: vi.fn(),
                    };
                }
            } finally {
                release();
            }
            const result = await starting;
            expect(mocks.applyGraphCommands).not.toHaveBeenCalled();
            expect(result).toEqual({
                outcome: 'declined',
                reason: 'Native NAM project/session changed during material preparation',
            });
            expect(preparedLease).toEqual(expect.any(String));
            expect(timelineSampleLifecycle).toHaveBeenCalledWith({ action: 'release', lease: preparedLease });
            expect(mocks.setEngineTransportMaps).not.toHaveBeenCalled();
            expect(mocks.carriedClaims.flatMap((claim) => claim.ids)).not.toContain('audio-1');
        }
    );

    it('leaves Web Audio audible until the same engine and model target cross the admitted fence', async () => {
        const receipt = {
            trackId: 'audio-1',
            deviceId: 'd-nam',
            engineId: '9007199254740993',
            targetGeneration: '42',
            requestId: 'cold',
            contentHash: 'a'.repeat(64),
        };
        const modelJson = '{"architecture":"Linear","config":{"receptive_field":1,"bias":false},"weights":[0.5]}';
        mocks.topologyOverride = [
            {
                ...CARRIED_STRIP,
                kind: 'create-track-strip',
                trackId: 'audio-1',
                name: 'Lead',
                state: { gain: 1, pan: 0, muted: false, soloGated: false, vcaMultiplier: 1 },
                devices: [
                    {
                        id: 'd-nam',
                        name: 'Grinder',
                        type: 'grinder',
                        bypassed: false,
                        parameterValues: { engineMode: 1 },
                        grinderModel: { requestId: 'cold', modelJson },
                    },
                ],
                honorMuted: true,
                contributesAudio: true,
            },
        ];
        mocks.applyGraphCommands.mockImplementation(async ({ batch }) => {
            const wire = batch as NativeGraphWireBatch;
            if (wire.replaceTopology) {
                expect(wire.schemaVersion).toBe(2);
                return {
                    ...APPLIED,
                    admittedBatch: 7,
                    engineId: receipt.engineId,
                    grinderModels: [receipt],
                    reports: [{ kind: 'track', id: 'audio-1', deviceIds: ['d-nam'] }],
                };
            }
            return APPLIED;
        });
        let observed!: () => void;
        const firstReading = new Promise<void>((resolve) => {
            observed = resolve;
        });
        let release!: (value: EngineTransportPosition) => void;
        const matching = new Promise<EngineTransportPosition>((resolve) => {
            release = resolve;
        });
        vi.mocked(getEngineTransportPosition)
            .mockImplementationOnce(async () => {
                observed();
                return { ...rollingReading(0), engineId: receipt.engineId, batchesApplied: 6, grinderModels: [] };
            })
            .mockImplementation(() => matching);
        const starting = startHeldSession({
            positionSeconds: 0,
            transportMaps: FLAT_MAPS,
            sampleRate: SAMPLE_RATE,
            monitor: 'audible',
        });
        await firstReading;
        expect(mocks.carriedClaims.flatMap((claim) => claim.ids)).not.toContain('audio-1');
        expect(nativeLiveGraphSession.backend).toBeNull();
        release({ ...rollingReading(0), engineId: receipt.engineId, batchesApplied: 7, grinderModels: [receipt] });
        await expect(starting).resolves.toMatchObject({ outcome: 'started' });
        expect(mocks.carriedClaims.flatMap((claim) => claim.ids)).toContain('audio-1');
        expect(nativeLiveGraphSession.backend).not.toBeNull();
    });

    it('refuses a model result from a successor engine at the same counter and retains the web carrier', async () => {
        const receipt = {
            trackId: 'audio-1',
            deviceId: 'd-nam',
            engineId: '1',
            targetGeneration: '42',
            requestId: 'cold',
            contentHash: 'a'.repeat(64),
        };
        mocks.topologyOverride = [
            {
                ...CARRIED_STRIP,
                kind: 'create-track-strip',
                trackId: 'audio-1',
                name: 'Lead',
                state: { gain: 1, pan: 0, muted: false, soloGated: false, vcaMultiplier: 1 },
                devices: [
                    {
                        id: 'd-nam',
                        name: 'Grinder',
                        type: 'grinder',
                        bypassed: false,
                        parameterValues: {},
                        grinderModel: {
                            requestId: 'cold',
                            modelJson:
                                '{"architecture":"Linear","config":{"receptive_field":1,"bias":false},"weights":[0.5]}',
                        },
                    },
                ],
                honorMuted: true,
                contributesAudio: true,
            },
        ];
        mocks.applyGraphCommands.mockResolvedValue({
            ...APPLIED,
            admittedBatch: 7,
            engineId: '1',
            grinderModels: [receipt],
        });
        vi.mocked(getEngineTransportPosition).mockResolvedValue({
            ...rollingReading(0),
            engineId: '2',
            batchesApplied: 7,
            grinderModels: [receipt],
        });
        await expect(
            startHeldSession({
                positionSeconds: 0,
                transportMaps: FLAT_MAPS,
                sampleRate: SAMPLE_RATE,
                monitor: 'audible',
            })
        ).resolves.toMatchObject({ outcome: 'declined', reason: expect.stringContaining('engine') });
        expect(nativeLiveGraphSession.backend).toBeNull();
        expect(mocks.carriedClaims.flatMap((claim) => claim.ids)).not.toContain('audio-1');
    });
});

describe('a hosted note sink removed during playback (#7685)', () => {
    const REMOVED_DEVICE = 'device-i-midi';

    /** Every wire command of every batch the engine was handed, in order, batch by batch. */
    function wireBatches(): NativeGraphWireBatch['commands'][] {
        return mocks.applyGraphCommands.mock.calls.map(([input]) => (input.batch as NativeGraphWireBatch).commands);
    }

    function namesRemovedDevice(commands: NativeGraphWireBatch['commands']): boolean {
        return commands.some((command) => 'deviceId' in command && command.deviceId === REMOVED_DEVICE);
    }

    function scheduledNoteTimesOn(trackId: string, commands: NativeGraphWireBatch['commands']): number[] {
        return commands.flatMap((command) => {
            if (command.kind !== 'schedule-midi' || command.trackId !== trackId) {
                return [];
            }
            return command.notes.map((note) => note.time);
        });
    }

    it('accepts a locate and keeps every other strip’s MIDI flowing after a note-sink instrument with no lanes is removed', async () => {
        // One note past the opening window, which only a pump before the locate
        // can deliver, and one past the locate.
        mocks.midiNoteSeconds = [6, 13];
        const instrumentTrack = createTrack({
            id: 'midi-1',
            kind: 'midi',
            devices: [externalPluginDevice('i-midi')],
            clips: [midiClip('clip-1', 'midi-1')],
        });
        const otherTrack = createTrack({
            id: 'midi-2',
            kind: 'midi',
            devices: [{ id: 'ferm-2', name: 'ferm-2', type: 'fermenter', bypassed: false, parameterValues: {} }],
            clips: [midiClip('clip-2', 'midi-2')],
        });
        attachReportedInstancesInStore();
        offlinePpqEndpointProjectorState.project = projectPpqEndpoints;
        offlinePpqEndpointProjectorState.resolveTempoAtBeat = () => 120;
        trackStore.set({ tracks: [instrumentTrack, otherTrack], selectedTrackId: null, ghostClips: [] });
        const reportedChains = [
            { kind: 'track', id: 'midi-1', deviceIds: [REMOVED_DEVICE] },
            { kind: 'track', id: 'midi-2', deviceIds: ['ferm-2'] },
        ];
        mocks.applyGraphCommands.mockResolvedValue({ ...APPLIED, reports: reportedChains });
        mocks.applyGraphCommands.mockResolvedValueOnce({
            ...APPLIED,
            attachedPlugins: [{ instanceId: 'i-midi' }],
            reports: reportedChains,
        });
        await startNativeLiveGraphSession({
            transport: { kind: 'held', webAudioRollingSince: () => null },
            transportMaps: FLAT_MAPS,
            sampleRate: SAMPLE_RATE,
            positionSeconds: 0,
        });
        nativeEnginePlayheadFeed.reading = rollingReading(1);
        // The graph refuses whole any batch that names the removed instrument.
        let refusals = 0;
        mocks.applyGraphCommands.mockImplementation(async ({ batch }) => {
            const commands = (batch as NativeGraphWireBatch).commands;
            const removal = commands.some((command) => command.kind === 'remove-device');
            if (!removal && namesRemovedDevice(commands)) {
                refusals += 1;
                return { acceptance: 'rejected', application: 'not-applied', reason: 'unknown device' };
            }
            if (!removal) {
                return { ...APPLIED, reports: [] };
            }
            return {
                ...APPLIED,
                reports: [
                    { kind: 'track', id: 'midi-1', deviceIds: [] },
                    { kind: 'track', id: 'midi-2', deviceIds: ['ferm-2'] },
                ],
            };
        });
        const withoutInstrument = { ...instrumentTrack, devices: [] };
        trackStore.set({ tracks: [withoutInstrument, otherTrack], selectedTrackId: null, ghostClips: [] });

        await mirrorDeviceChainDelta({ before: instrumentTrack, after: withoutInstrument });
        mocks.applyGraphCommands.mockClear();
        nativeEnginePlayheadFeed.reading = rollingReading(3);
        await pumpNativeLiveMidiWriter({ positionSeconds: 3, loopWraps: 0, writerEpoch: nativeLiveMidiWriter.epoch });

        expect(refusals).toBe(0);
        expect(scheduledNoteTimesOn('midi-2', wireBatches().flat())).toEqual([6]);

        mocks.applyGraphCommands.mockClear();
        await repositionNativeLiveGraphSession({ positionSeconds: 12.5 });
        await pumpNativeLiveMidiWriter({
            positionSeconds: 12.6,
            loopWraps: 0,
            writerEpoch: nativeLiveMidiWriter.epoch,
        });

        expect(refusals).toBe(0);
        expect(wireBatches()[0]).toEqual([{ kind: 'set-transport', playing: true, positionSeconds: 12.5 }]);
        // The note past the locate, once, and not the one the playhead passed.
        expect(scheduledNoteTimesOn('midi-2', wireBatches().flat())).toEqual([13]);
    });
});

describe('the state a hosted instrument is chased to at each edge (#7685)', () => {
    /** A MIDI strip whose only instrument is an attached hosted plugin, so its target is hosted. */
    async function startHostedSession(
        input: Partial<StartNativeLiveGraphSessionInput> & { positionSeconds: number }
    ): Promise<void> {
        attachReportedInstancesInStore();
        offlinePpqEndpointProjectorState.project = projectPpqEndpoints;
        offlinePpqEndpointProjectorState.resolveTempoAtBeat = () => 120;
        trackStore.set({
            tracks: [
                createTrack({
                    id: 'midi-1',
                    kind: 'midi',
                    devices: [externalPluginDevice('i-midi')],
                    clips: [midiClip('clip-1', 'midi-1')],
                }),
            ],
            selectedTrackId: null,
            ghostClips: [],
        });
        mocks.applyGraphCommands.mockResolvedValue({
            ...APPLIED,
            reports: [{ kind: 'track', id: 'midi-1', deviceIds: ['device-i-midi'] }],
        });
        mocks.applyGraphCommands.mockResolvedValueOnce({
            ...APPLIED,
            attachedPlugins: [{ instanceId: 'i-midi' }],
            reports: [{ kind: 'track', id: 'midi-1', deviceIds: ['device-i-midi'] }],
        });
        await startNativeLiveGraphSession({
            transport: { kind: 'held', webAudioRollingSince: () => null },
            transportMaps: FLAT_MAPS,
            sampleRate: SAMPLE_RATE,
            ...input,
        });
    }

    /** Every wire command of every batch the engine was handed, in order, batch by batch. */
    function isWireBatch(batch: unknown): batch is NativeGraphWireBatch {
        return typeof batch === 'object' && batch !== null && 'commands' in batch && Array.isArray(batch.commands);
    }

    function wireBatches(): NativeGraphWireBatch['commands'][] {
        return mocks.applyGraphCommands.mock.calls.map(([input]) => {
            if (!isWireBatch(input.batch)) {
                throw new Error('the engine was handed a batch with no commands');
            }
            return input.batch.commands;
        });
    }

    const CHASED_PEDAL = {
        kind: 'chase-midi-channel',
        trackId: 'midi-1',
        deviceId: 'device-i-midi',
        channel: 0,
        message: { kind: 'control-change', controller: 64, value: 127 },
    } as const;

    function chaseCommandCount(commands: NativeGraphWireBatch['commands']): number {
        return commands.filter((command) => command.kind === 'chase-midi-channel').length;
    }

    it('sends a play start’s chase in the roll’s own batch, after its set-transport, and in no earlier batch', async () => {
        await startHostedSession({ positionSeconds: 2.5 });

        const batches = wireBatches();
        const rollIndex = batches.findIndex((commands) =>
            commands.some((command) => command.kind === 'set-transport' && command.playing)
        );
        expect(batches[rollIndex]).toEqual([
            { kind: 'set-transport', playing: true, positionSeconds: 2.5, locate: false },
            CHASED_PEDAL,
        ]);
        expect(batches.slice(0, rollIndex).map(chaseCommandCount)).toEqual(batches.slice(0, rollIndex).map(() => 0));
    });

    it('folds a locating roll’s chase at the position the engine rolls from, not the one the start asked for', async () => {
        mocks.contextSeconds = 10;
        mocks.mapsInstallSeconds = 0.08;

        await startHostedSession({
            positionSeconds: 2.5,
            transport: { kind: 'rolling', anchoredAtContextSeconds: 10 },
        });

        const roll = wireBatches().find((commands) =>
            commands.some((command) => command.kind === 'set-transport' && command.playing)
        );
        expect(roll).toEqual([
            { kind: 'set-transport', playing: true, positionSeconds: expect.closeTo(2.58, 9) },
            CHASED_PEDAL,
        ]);
        expect(mocks.foldedAt).toEqual([expect.closeTo(2.58, 9)]);
        // The pass that renders after the roll was armed at the asked-for position, not the landed one.
        expect(mocks.foldedEntries).toEqual([{ admittedFromSeconds: 2.5, loopStartSeconds: null }]);
    });

    it('rolls with no locate when the position it lands on is the same engine frame as the one asked for', async () => {
        mocks.contextSeconds = 10;
        mocks.mapsInstallSeconds = 0;
        const asked = 2.5 + 0.3 / SAMPLE_RATE;

        await startHostedSession({
            positionSeconds: asked,
            transport: { kind: 'rolling', anchoredAtContextSeconds: 10 },
        });

        const roll = wireBatches()
            .flat()
            .find((command) => command.kind === 'set-transport' && command.playing);
        expect(roll).toEqual({
            kind: 'set-transport',
            playing: true,
            positionSeconds: expect.any(Number),
            locate: false,
        });
        expect(roll?.kind === 'set-transport' ? roll.positionSeconds : asked).not.toBe(asked);
    });

    it('hands a roll’s chase the entry and loop start of the pass it armed: the loop start only when the pass enters before the loop end', async () => {
        await startHostedSession({ positionSeconds: 1, transportMaps: LOOPED_MAPS });
        expect(mocks.foldedEntries).toEqual([{ admittedFromSeconds: 1, loopStartSeconds: 2 }]);

        mocks.foldedEntries = [];
        await startHostedSession({ positionSeconds: 4, transportMaps: LOOPED_MAPS });
        expect(mocks.foldedEntries).toEqual([{ admittedFromSeconds: 4, loopStartSeconds: null }]);
    });

    it('hands a locate into the loop from a pass armed past its end the looping pass it re-arms', async () => {
        await startHostedSession({ positionSeconds: 5, transportMaps: LOOPED_MAPS });
        mocks.foldedEntries = [];

        await repositionNativeLiveGraphSession({ positionSeconds: 3 });

        expect(mocks.foldedEntries).toEqual([{ admittedFromSeconds: 3, loopStartSeconds: 2 }]);
    });

    it('sends a locate’s chase in the locate’s own batch, right after its set-transport, and in no batch after it', async () => {
        await startHostedSession({ positionSeconds: 0 });
        mocks.applyGraphCommands.mockClear();
        mocks.foldedAt = [];
        mocks.foldedEntries = [];

        await repositionNativeLiveGraphSession({ positionSeconds: 12.5 });

        const batches = wireBatches();
        expect(batches[0]).toEqual([{ kind: 'set-transport', playing: true, positionSeconds: 12.5 }, CHASED_PEDAL]);
        expect(batches.slice(1).map(chaseCommandCount)).toEqual(batches.slice(1).map(() => 0));
        expect(mocks.foldedAt).toEqual([12.5]);
        expect(mocks.foldedEntries).toEqual([{ admittedFromSeconds: 12.5, loopStartSeconds: null }]);
    });

    /**
     * The batch each chase of the hosted chase entry table rides in
     * (`projectLiveMidiProgramme.spec.ts` owns its content): the batch that
     * moves the transport, in the chase's own order, right after the
     * `set-transport`, with nothing of it in any other batch.
     */
    const ENTRY_CHASES: readonly (readonly [name: string, chase: readonly (readonly [number, number])[]])[] = [
        ['a sustain press', [[64, 127]]],
        ['a controller write', [[1, 40]]],
        [
            'a registered parameter and its data increment',
            [
                [101, 0],
                [100, 0],
                [6, 2],
                [96, 0],
            ],
        ],
        ['nothing', []],
    ];

    function chasedBy(chase: readonly (readonly [number, number])[]): NativeGraphWireBatch['commands'] {
        return chase.map(([controller, value]) => ({
            kind: 'chase-midi-channel',
            trackId: 'midi-1',
            deviceId: 'device-i-midi',
            channel: 0,
            message: { kind: 'control-change', controller, value },
        }));
    }

    function setChase(chase: readonly (readonly [number, number])[]): void {
        mocks.hostedChase = chase.map(([controller, value]) => ({
            channel: 0,
            message: { kind: 'control-change', controller, value },
        }));
    }

    it.each(ENTRY_CHASES)('rides a play start’s batch after its set-transport: %s', async (_name, chase) => {
        setChase(chase);

        await startHostedSession({ positionSeconds: 2.5 });

        const batches = wireBatches();
        const rollIndex = batches.findIndex((commands) =>
            commands.some((command) => command.kind === 'set-transport' && command.playing)
        );
        expect(batches[rollIndex]).toEqual([
            { kind: 'set-transport', playing: true, positionSeconds: 2.5, locate: false },
            ...chasedBy(chase),
        ]);
        expect(batches.map(chaseCommandCount).reduce((sum, count) => sum + count, 0)).toBe(chase.length);
    });

    it.each(ENTRY_CHASES)('rides a locate’s batch after its set-transport: %s', async (_name, chase) => {
        await startHostedSession({ positionSeconds: 0 });
        mocks.applyGraphCommands.mockClear();
        setChase(chase);

        await repositionNativeLiveGraphSession({ positionSeconds: 12.5 });

        const batches = wireBatches();
        expect(batches[0]).toEqual([
            { kind: 'set-transport', playing: true, positionSeconds: 12.5 },
            ...chasedBy(chase),
        ]);
        expect(batches.map(chaseCommandCount).reduce((sum, count) => sum + count, 0)).toBe(chase.length);
    });

    describe('with two hosted strips', () => {
        const SECOND_PEDAL = { controller: 1, value: 40 } as const;

        async function startTwoHostedSession(positionSeconds: number): Promise<void> {
            attachReportedInstancesInStore();
            offlinePpqEndpointProjectorState.project = projectPpqEndpoints;
            offlinePpqEndpointProjectorState.resolveTempoAtBeat = () => 120;
            trackStore.set({
                tracks: [
                    createTrack({
                        id: 'midi-1',
                        kind: 'midi',
                        devices: [externalPluginDevice('i-midi')],
                        clips: [midiClip('clip-1', 'midi-1')],
                    }),
                    createTrack({
                        id: 'midi-2',
                        kind: 'midi',
                        devices: [externalPluginDevice('i-midi-2')],
                        clips: [midiClip('clip-2', 'midi-2')],
                    }),
                ],
                selectedTrackId: null,
                ghostClips: [],
            });
            const reports = [
                { kind: 'track', id: 'midi-1', deviceIds: ['device-i-midi'] },
                { kind: 'track', id: 'midi-2', deviceIds: ['device-i-midi-2'] },
            ];
            mocks.applyGraphCommands.mockResolvedValue({ ...APPLIED, reports });
            mocks.applyGraphCommands.mockResolvedValueOnce({
                ...APPLIED,
                attachedPlugins: [{ instanceId: 'i-midi' }, { instanceId: 'i-midi-2' }],
                reports,
            });
            mocks.hostedChaseByTrackId.set('midi-2', [
                { channel: 0, message: { kind: 'control-change', ...SECOND_PEDAL } },
            ]);
            await startNativeLiveGraphSession({
                transport: { kind: 'held', webAudioRollingSince: () => null },
                transportMaps: FLAT_MAPS,
                sampleRate: SAMPLE_RATE,
                positionSeconds,
            });
        }

        const SECOND_CHASE = {
            kind: 'chase-midi-channel',
            trackId: 'midi-2',
            deviceId: 'device-i-midi-2',
            channel: 0,
            message: { kind: 'control-change', ...SECOND_PEDAL },
        } as const;

        it('rides each device’s own chase in a roll’s batch, addressed to its own track and device', async () => {
            await startTwoHostedSession(2.5);

            const roll = wireBatches().find((commands) =>
                commands.some((command) => command.kind === 'set-transport' && command.playing)
            );
            expect(roll).toEqual([
                { kind: 'set-transport', playing: true, positionSeconds: 2.5, locate: false },
                CHASED_PEDAL,
                SECOND_CHASE,
            ]);
        });

        it('rides each device’s own chase in a locate’s batch, addressed to its own track and device', async () => {
            await startTwoHostedSession(0);
            mocks.applyGraphCommands.mockClear();

            await repositionNativeLiveGraphSession({ positionSeconds: 12.5 });

            expect(wireBatches()[0]).toEqual([
                { kind: 'set-transport', playing: true, positionSeconds: 12.5 },
                CHASED_PEDAL,
                SECOND_CHASE,
            ]);
        });
    });

    it('chases no device the session no longer holds in a locate, even when the MIDI pass still names it', async () => {
        await startHostedSession({ positionSeconds: 0 });
        // The engine's chain record drops the instrument with no re-arm of the pass: the stale pass on purpose.
        nativeLiveGraphSession.nativeChainByStripId = new Map([['midi-1', []]]);
        mocks.applyGraphCommands.mockClear();

        await repositionNativeLiveGraphSession({ positionSeconds: 12.5 });

        expect(wireBatches()[0]).toEqual([{ kind: 'set-transport', playing: true, positionSeconds: 12.5 }]);
    });

    it('chases nothing when a loop region edit re-arms the pass, because the playhead already holds the state', async () => {
        mocks.midiNoteSeconds = [3];
        await startHostedSession({ positionSeconds: 0 });
        mocks.applyGraphCommands.mockClear();
        mocks.foldedAt = [];
        nativeEnginePlayheadFeed.reading = rollingReading(3.25);

        await updateNativeLiveGraphSessionTransportMaps({ transportMaps: LOOPED_MAPS });

        expect(wireBatches().map(chaseCommandCount)).toEqual(wireBatches().map(() => 0));
        expect(mocks.foldedAt).toEqual([]);
        expect(
            wireBatches()
                .flat()
                .some((command) => command.kind === 'schedule-midi')
        ).toBe(true);
    });

    it('invokes held transport beforeRoll after maps install and MIDI arm, immediately before rolling', async () => {
        const order: string[] = [];
        mocks.setEngineTransportMaps.mockImplementationOnce((maps: unknown) => {
            order.push('maps');
            return Promise.resolve({
                outcome: 'applied',
                applied: {
                    sampleRate: SAMPLE_RATE,
                    tempoSegments: 1,
                    timeSignatureSegments: 1,
                    loopEnabled: (maps as EngineTransportMaps).loopRegion?.enabled === true,
                    admittedBatch: 1,
                },
            });
        });
        mocks.applyGraphCommands.mockImplementation(async ({ batch }) => {
            const wire = batch as NativeGraphWireBatch;
            if (wire.commands.some((command) => command.kind === 'schedule-midi')) {
                order.push('midi-arm');
            }
            if (wire.commands.some((command) => command.kind === 'set-transport' && command.playing)) {
                order.push('roll');
            }
            return APPLIED;
        });

        offlinePpqEndpointProjectorState.project = projectPpqEndpoints;
        offlinePpqEndpointProjectorState.resolveTempoAtBeat = () => 120;
        trackStore.set({
            tracks: [
                createTrack({
                    id: 'midi-1',
                    kind: 'midi',
                    devices: [
                        { id: 'f-1', name: 'Fermenter', type: 'fermenter', bypassed: false, parameterValues: {} },
                    ],
                    clips: [midiClip('clip-1', 'midi-1')],
                }),
            ],
            selectedTrackId: null,
            ghostClips: [],
        });

        let midiPassArmedAtBeforeRoll = false;
        const result = await startNativeLiveGraphSession({
            positionSeconds: 0,
            transport: {
                kind: 'held',
                webAudioRollingSince: () => null,
                beforeRoll: async () => {
                    midiPassArmedAtBeforeRoll = nativeLiveMidiWriter.pass !== null;
                    order.push('before-roll');
                    return true;
                },
            },
            transportMaps: FLAT_MAPS,
            sampleRate: SAMPLE_RATE,
        });

        expect(result.outcome).toBe('started');
        expect(midiPassArmedAtBeforeRoll).toBe(true);
        expect(order).toEqual(['maps', 'midi-arm', 'before-roll', 'roll']);
    });

    it('stays parked quietly without rolling when held transport beforeRoll returns false', async () => {
        mocks.topologyOverride = [
            CARRIED_STRIP,
            {
                ...SCHEDULED_CLIP,
                playback: { ...SCHEDULED_CLIP.playback, source: { sourceId: 'sample-1', buffer: MATERIAL } },
            },
        ];
        let midiPassArmedAtBeforeRoll = false;
        const result = await startNativeLiveGraphSession({
            positionSeconds: 0,
            transport: {
                kind: 'held',
                webAudioRollingSince: () => null,
                beforeRoll: async () => {
                    midiPassArmedAtBeforeRoll = nativeLiveMidiWriter.pass !== null;
                    return false;
                },
            },
            transportMaps: FLAT_MAPS,
            sampleRate: SAMPLE_RATE,
            monitor: 'audible',
        });

        expect(result).toEqual({ outcome: 'declined', reason: 'transport start cancelled' });
        expect(midiPassArmedAtBeforeRoll).toBe(true);
        expect(nativeLiveMidiWriter.pass).toBeNull();
        expect(nativeLiveGraphSession.carriedStripIds.size).toBe(0);
        expect(nativeLiveGraphSession.audibleCarrier).toBe(false);
        expect(mocks.notifyUser).not.toHaveBeenCalled();
        expect(
            appliedBatches().some((batch) =>
                batch.commands.some((command) => command.kind === 'set-transport' && command.playing)
            )
        ).toBe(false);
    });

    it('disarms the MIDI writer and does not roll when held transport beforeRoll rejects', async () => {
        const failure = new Error('beforeRoll failed');
        let midiPassArmedAtBeforeRoll = false;
        const resultPromise = startNativeLiveGraphSession({
            positionSeconds: 0,
            transport: {
                kind: 'held',
                webAudioRollingSince: () => null,
                beforeRoll: async () => {
                    midiPassArmedAtBeforeRoll = nativeLiveMidiWriter.pass !== null;
                    throw failure;
                },
            },
            transportMaps: FLAT_MAPS,
            sampleRate: SAMPLE_RATE,
        });

        await expect(resultPromise).rejects.toBe(failure);
        expect(midiPassArmedAtBeforeRoll).toBe(true);
        expect(nativeLiveMidiWriter.pass).toBeNull();
        expect(
            appliedBatches().some((batch) =>
                batch.commands.some((command) => command.kind === 'set-transport' && command.playing)
            )
        ).toBe(false);
    });
});

describe('hosted bus contributions at session start', () => {
    async function startWithBusFeeders(
        webOnly: boolean,
        options: {
            muted?: boolean;
            directOutputMuted?: boolean;
            noPlayback?: boolean;
            bypassed?: boolean;
            unreported?: boolean;
            unattached?: boolean;
            separateSilentPlugin?: boolean;
            busName?: string;
            busMuted?: boolean;
            sourceZero?: boolean;
            busZero?: boolean;
            sourceVcaZero?: boolean;
        } = {}
    ): Promise<void> {
        attachReportedInstancesInStore();
        webStrip.mockImplementation((id) => {
            if (id !== 'audio-1' && id !== 'bus-1') {
                return undefined;
            }
            return {
                outputId: id === 'bus-1' ? 'hw_out' : 'bus-1',
                muted: id === 'bus-1' ? (options.busMuted ?? false) : (options.muted ?? false),
                soloGated: false,
                directOutputMuted: options.directOutputMuted ?? false,
                nativeCarried: false,
            };
        });
        const playback = PLAYING_PROGRAMME.playbacksByStripId.get('audio-1')?.[0];
        if (!playback) {
            throw new Error('Expected a playing source');
        }
        mocks.programmeOverride = {
            ...PLAYING_PROGRAMME,
            playbacksByStripId: new Map([
                ['audio-1', options.noPlayback ? [] : [playback]],
                ['audio-2', [{ ...playback, trackId: 'audio-2' }]],
            ]),
        };
        const webDevices: Device[] = [];
        if (webOnly) {
            webDevices.push({
                id: 'flanger',
                name: 'Flanger',
                type: 'builtin-flanger',
                bypassed: false,
                parameterValues: {},
            });
        }
        if (options.separateSilentPlugin) {
            webDevices.push(externalPluginDevice('unattached-track'));
        }
        const tracks: Track[] = [
            createTrack({
                id: 'audio-1',
                name: 'Web source',
                outputId: 'bus-1',
                devices: webDevices,
                vcaGroupId: options.sourceVcaZero ? 'vca-1' : null,
                gain: options.sourceZero ? 0 : 0.8,
            }),
            createTrack({ id: 'audio-2', name: 'Native source', outputId: 'bus-1' }),
        ];
        if (options.sourceVcaZero) {
            tracks.push(createTrack({ id: 'vca-1', kind: 'vca', gain: 0 }));
        }
        tracks.push(
            createTrack({
                id: 'bus-1',
                name: options.busName ?? 'Hosted Return',
                kind: 'bus',
                muted: options.busMuted ?? false,
                gain: options.busZero ? 0 : 0.8,
                devices: [{ ...externalPluginDevice('i1'), bypassed: options.bypassed ?? false }],
            })
        );
        trackStore.set({ tracks, selectedTrackId: null, ghostClips: [] });
        mocks.applyGraphCommands
            .mockResolvedValueOnce({
                ...APPLIED,
                attachedPlugins: options.unattached ? [] : [{ instanceId: 'i1' }],
                reports: options.unreported ? [] : [{ kind: 'bus', id: 'bus-1', deviceIds: ['device-i1'] }],
            })
            .mockResolvedValueOnce({
                ...APPLIED,
                runtimeRevision: 2,
                reports: options.unreported ? [] : [{ kind: 'bus', id: 'bus-1', deviceIds: ['device-i1'] }],
            });

        const result = await startHeldSession({
            positionSeconds: 0,
            transportMaps: FLAT_MAPS,
            sampleRate: SAMPLE_RATE,
        });
        expect(result.outcome).toBe('started');
    }

    function expectInstalledBusRoutes(): void {
        const commands = topologyBatches().at(-1)?.commands;
        expect(commands?.filter((command) => command.kind === 'set-track-output')).toEqual([
            { kind: 'set-track-output', trackId: 'audio-1', target: { kind: 'bus', busId: 'bus-1' } },
            { kind: 'set-track-output', trackId: 'audio-2', target: { kind: 'bus', busId: 'bus-1' } },
            { kind: 'set-track-output', trackId: 'bus-1', target: { kind: 'master' } },
        ]);
        expect(commands).toContainEqual(
            expect.objectContaining({
                kind: 'create-bus-strip',
                busId: 'bus-1',
                contributesAudio: false,
                devices: [expect.objectContaining({ id: 'device-i1', externalInstanceId: 'i1' })],
            })
        );
        expect(mocks.markExternalPluginEngineAttached).toHaveBeenCalledWith({ instanceId: 'i1' });
    }

    it('keeps both native feeders without a missing contribution notice', async () => {
        await startWithBusFeeders(false);

        expectInstalledBusRoutes();
        expect(topologyBatches().at(-1)?.commands).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ kind: 'create-track-strip', trackId: 'audio-1', contributesAudio: true }),
                expect.objectContaining({ kind: 'create-track-strip', trackId: 'audio-2', contributesAudio: true }),
            ])
        );
        expect(mocks.carriedClaims.at(-1)?.ids).toEqual(['audio-1', 'audio-2']);
        expect(mocks.notifyUser).not.toHaveBeenCalled();
    });

    it('warns when a Web source misses hosted bus processing', async () => {
        await startWithBusFeeders(true);

        expectInstalledBusRoutes();
        expect(topologyBatches().at(-1)?.commands).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ kind: 'create-track-strip', trackId: 'audio-1', contributesAudio: false }),
                expect.objectContaining({ kind: 'create-track-strip', trackId: 'audio-2', contributesAudio: true }),
            ])
        );
        expect(mocks.carriedClaims.at(-1)?.ids).toEqual(['audio-2']);
        expect(mocks.notifyUser.mock.calls).toContainEqual([
            'When clips on "Web source" play through Web Audio, they will miss "device-i1" on "Hosted Return".',
            'warning',
        ]);
    });
    it('suppresses the same warning on a repeated session', async () => {
        await startWithBusFeeders(true);
        await startWithBusFeeders(true);
        expect(mocks.notifyUser).toHaveBeenCalledTimes(1);
    });

    it('reports a changed bus separately from an unchanged silent track plugin', async () => {
        await startWithBusFeeders(true, { separateSilentPlugin: true });
        await startWithBusFeeders(true, { separateSilentPlugin: true, busName: 'Changed Return' });
        const messages = mocks.notifyUser.mock.calls.map(([message]) => message);
        expect(messages.filter((message) => message.includes('Plugins silent until'))).toHaveLength(1);
        expect(messages.filter((message) => message.includes('play through Web Audio'))).toHaveLength(2);
        expect(messages.at(-1)).toContain('Changed Return');
    });

    it('suppresses the warning when the source VCA is zero despite a unity native strip multiplier', async () => {
        await startWithBusFeeders(true, { sourceVcaZero: true });
        expect(topologyBatches().at(-1)?.commands).toContainEqual(
            expect.objectContaining({
                kind: 'create-track-strip',
                trackId: 'audio-1',
                state: expect.objectContaining({ vcaId: 'vca-1', vcaMultiplier: 1 }),
            })
        );
        expect(mocks.notifyUser).not.toHaveBeenCalled();
    });

    it.each([
        ['muted Web source', { muted: true }],
        ['muted bus', { busMuted: true }],
        ['zero source level', { sourceZero: true }],
        ['zero bus level', { busZero: true }],
        ['muted direct output', { directOutputMuted: true }],
        ['no scheduled Web material', { noPlayback: true }],
        ['bypassed plugin', { bypassed: true }],
        ['unreported native chain', { unreported: true }],
        ['unattached plugin', { unattached: true }],
    ])('does not warn for %s', async (_name, options) => {
        await startWithBusFeeders(true, options);
        expect(mocks.notifyUser).not.toHaveBeenCalled();
    });
});
