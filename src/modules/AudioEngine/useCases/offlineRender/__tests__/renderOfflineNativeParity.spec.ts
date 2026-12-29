/**
 * Export parity across the D3.c.2 cutover (#2225), measured at the boundary a
 * user reaches: `renderOffline` itself, once with the native engine selected
 * and once with the Web Audio renderer, on the same multi-track project. The
 * two files must null against each other — every law the cutover carries
 * across the seam (strip state, routing, sends, the fader/VCA law, ramp and
 * step automation, user fades, clip start offsets) is inside the measured
 * region, not beside it.
 *
 * ── What each leg is ───────────────────────────────────────────────────────
 *
 * Both legs run the *production* `renderOffline`, differing only in what the
 * availability probe answers:
 *
 *   - **Native leg** — the probe answers an in-process transport over the
 *     built addon (`crates/sourdaw-native/sourdaw-native.node`), so the render
 *     goes through `selectOfflineRenderEngine` → `renderOfflineWithNativeEngine`
 *     → `createNativeOfflineGraphBackend` → the sectioned
 *     `begin_graph_offline` / `next_graph_offline_section` protocol, the exact
 *     production chain minus the Electron wire.
 *   - **Web leg** — the probe answers `available: false`, so the render takes
 *     the Web Audio path against the shared null-test harness
 *     (`{ automation: 'scheduled' }`, because the fixture's fades and lanes
 *     are exactly the envelopes a settled context collapses).
 *
 * `onWarning` throws in both legs: a degraded selection, a native decline, or
 * a missing buffer must fail the comparison loudly rather than quietly turn
 * it into web-versus-web.
 *
 * ── The off-rate leg, and why its floor is a different number ─────────────
 *
 * The same fixture is rendered a second time at 44 100 Hz from 48 kHz
 * material. That combination is not an edge case: `resolveRenderContext`
 * defaults to 44 100, so it is what the *default* desktop export does, and
 * neither engine's rate conversion is exercised at all by the equal-rate leg
 * above. Both convert by reading the material at `materialRate / renderRate`
 * source frames per rendered frame and interpolating linearly between the two
 * frames the read head falls between (`ClipSource::resampled_at` in
 * `crates/daw-engine/src/timeline.rs`; the harness's
 * `AudioBufferSourceNode`, modelling Web Audio's implicit resample).
 *
 * Same law, different arithmetic: the native side carries that ratio in
 * `ClipPlayback::playback_rate`, an `f32`, while the read head on the other
 * side is `f64` throughout. `fround(48000 / 44100)` sits 3.73e−8 below the
 * exact ratio, and the read head accumulates that every rendered frame — so
 * by the end of this two-second render the two heads are 3.3e−3 source frames
 * apart. Against material whose adjacent samples differ by ~0.08 that is a
 * ~2.6e−4 sample difference, ~−70 dBFS after the fixture's gains, which is
 * what the leg measures (−70.68 dBFS; floor −68). The profile confirms the
 * mechanism rather than assuming it: the residual grows monotonically with
 * elapsed frames, and rendering the same fixture at 24 kHz — an exactly
 * representable 2:1 ratio — drops it to −118 dBFS with no growth at all.
 *
 * The floor is therefore a property of this fixture's *length*: the divergence
 * is a relative rate error, so it scales with the render. It is bounded in the
 * only unit that matters to a listener — 3.73e−8 is under a third of a sample
 * of drift across a three-minute export, and a pitch error of 4e−6 cents —
 * which is why this is a floor and not a content gate.
 *
 * ── Fixture constraints (the null test's own, restated) ───────────────────
 *
 * Unstretched clips, device-free tracks, a plain bus, and every musical time
 * landing on an integral frame at 48 kHz — the envelope laws are provably
 * identical at frame boundaries, and a fractional time would measure the
 * harness's sub-frame interpolation rather than either backend. The gain
 * lane's ramp is gentle on purpose: the native ramp anchors one frame after
 * its predecessor (`convertRecordedAutomationEvents`), a deviation bounded by
 * `slope / sampleRate`, and the fixture keeps that far beneath the −90 dBFS
 * floor. `audioOffsetBeats` stays out of the fixture (#2217 is not this
 * change).
 *
 * ── Skip law ───────────────────────────────────────────────────────────────
 *
 * The parity leg needs the built addon and skips without it, under the same
 * three guards `liveOfflineNullTest.spec.ts` carries: the probed path is
 * anchored to the crate, presence must mean loaded, and the skip itself is an
 * observable test result.
 */

import { Buffer as NodeBuffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { types } from 'node:util';

import { describe, it, expect, beforeEach, afterEach, onTestFinished, vi } from 'vitest';

import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import { type Track, type TrackStoreState } from '#/modules/Arrangement/stores';
import { type AutomationLane } from '#/modules/Automation/stores';
import { LEGACY_MIDI_PROBABILITY_SEED, type MidiStoreState } from '#/modules/MIDI/stores';
import { type TransportState } from '#/modules/Transport/stores';

import faderParity from '../../../../../../crates/sourdaw-native/tests/fixtures/fader_parity.json';
import { createSourdawBridge } from '../../../../../../electron/bridge';
import { commandChannel } from '../../../../../../electron/commands';
import { loadNativeAddon, NATIVE_ADDON_FILE, type NativeHost } from '../../../../../../electron/native';
import { registerCommandRouter, type SenderFrameCarrier } from '../../../../../../electron/router';
import { setAudioDeviceRuntimeSink } from '../../../engine/audioDeviceRuntimeSink';
import {
    type AudioGraphApplyResult,
    type AudioGraphCommand,
    type AudioGraphParameterWrite,
    type AudioGraphStripParameterTarget,
    type AudioGraphWriteParameterCommand,
} from '../../../models/AudioGraphBackend';
import { isNativeOfflineRenderCancelled } from '../../../repositories/nativeGraph/isNativeOfflineRenderCancelled';
import {
    createDesktopNativeGraphTransport,
    type NativeGraphTransport,
} from '../../../repositories/nativeGraph/nativeGraphTransport';
import { nativeTimelineMaterialLeases } from '../../../repositories/nativeGraph/nativeTimelineMaterialLeases';
import { type NativeGraphWireBatch } from '../../../repositories/nativeGraph/serializeAudioGraphCommand';
import { serializeAudioGraphCommandBatch } from '../../../repositories/nativeGraph/serializeAudioGraphCommandBatch';
import { offlinePpqEndpointProjectorState } from '../../../repositories/offlineScheduler/offlinePpqEndpointProjectorState';
import { armNativeLiveAutomationWriter } from '../../livePlayback/armNativeLiveAutomationWriter';
import { disarmNativeLiveAutomationWriter } from '../../livePlayback/disarmNativeLiveAutomationWriter';
import {
    AUTOMATION_WINDOW_SECONDS,
    nativeLiveAutomationWriter,
} from '../../livePlayback/nativeLiveAutomationWriterState';
import { nativeLiveGraphSession } from '../../livePlayback/nativeLiveGraphSessionState';
import { pumpNativeLiveAutomationWriter } from '../../livePlayback/pumpNativeLiveAutomationWriter';
import { renderOffline } from '../../renderOffline';
import { type OfflineRenderContext } from '../resolveRenderContext';

import {
    createFixtureAudioBuffer,
    createNullTestRenderHarness,
    nullTest,
    type HarnessAudioBuffer,
    type HarnessContextOptions,
} from './nullTestRenderHarness';

registerDeviceEnginePorts();

const SAMPLE_RATE = 48_000;
/**
 * `resolveRenderContext`'s own default, and therefore the rate the *default*
 * desktop export runs at: the off-rate leg below renders 48 kHz material here.
 */
const DEFAULT_EXPORT_RATE = 44_100;
/**
 * The off-rate leg's residual floor. Derived, not chosen — see the header's
 * "Off-rate leg" section; the observed residual is −70.7 dBFS.
 */
const OFF_RATE_RESIDUAL_FLOOR_DBFS = -68;
const DURATION_BEATS = 4;
/** 120 BPM: the fixture context's one tempo law, shared by both legs. */
const SECONDS_PER_BEAT = 0.5;
const RENDER_SECONDS = DURATION_BEATS * SECONDS_PER_BEAT;
const MATERIAL_FRAMES = RENDER_SECONDS * SAMPLE_RATE;

// ── The seam mocks: what differs per leg, and nothing else ────────────────

const mocks = vi.hoisted(() => {
    const state: {
        /** The project this render resolves; assigned per test run. */
        renderContext: unknown;
        /** What `probeNativeGraphTransport` answers: the whole of the leg switch. */
        probe: { native: boolean; transport: unknown };
        /** Clip material by `audioBufferId`, replacing the IndexedDB-backed cache. */
        audioBuffers: Map<string, unknown>;
        /** The automation lanes both schedulers read. */
        lanes: unknown[];
    } = {
        renderContext: null,
        probe: { native: false, transport: null },
        audioBuffers: new Map(),
        lanes: [],
    };
    return state;
});

vi.mock('../resolveRenderContext', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../resolveRenderContext')>();
    return {
        ...actual,
        resolveRenderContext: () => mocks.renderContext as OfflineRenderContext,
    };
});

vi.mock('../../../repositories/nativeGraph/probeNativeGraphTransport', () => ({
    probeNativeGraphTransport: () =>
        Promise.resolve(
            mocks.probe.native
                ? { available: true as const, transport: mocks.probe.transport as NativeGraphTransport }
                : { available: false as const, reason: 'parity web leg', runtime: 'browser' as const }
        ),
}));

vi.mock('../../../stores/audioBufferCache', () => ({
    audioBufferCache: {
        readRuntimeMaterialPublication: () => undefined,
        get: (id: string) => mocks.audioBuffers.get(id),
        has: (id: string) => mocks.audioBuffers.has(id),
        set: () => undefined,
    },
}));

vi.mock('#/modules/Automation/stores', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Automation/stores')>();
    return {
        ...actual,
        automationStore: { value: { lanes: mocks.lanes }, subscribe: actual.automationStore.subscribe },
    };
});

// ── The addon, loaded exactly as the live/offline null test loads it ──────

/** The napi surface the in-process transport drives — `SourdawNative` in `addon/mod.rs`. */
type NativeHostAddon = {
    timelineSampleLifecycle: (request: unknown) => Promise<unknown>;
    registerTimelineMaterial: (
        lease: string,
        sampleId: string,
        version: string,
        sampleRate: number,
        channels: number,
        pcm: Uint8Array
    ) => Promise<unknown>;
    registerTimelineSample: (
        sampleId: string,
        sampleRate: number,
        channels: number,
        pcm: Uint8Array
    ) => Promise<unknown>;
    renderGraphOffline: (
        batch: unknown,
        frames: number,
        sampleRate: number,
        renderId?: string | null,
        printsCompensationHead?: boolean
    ) => Promise<Uint8Array>;
    beginGraphOffline: (
        batch: unknown,
        frames: number,
        sampleRate: number,
        renderId: string,
        printsCompensationHead?: boolean
    ) => Promise<unknown>;
    nextGraphOfflineSection: (renderId: string) => Promise<Uint8Array>;
    cancelGraphOffline: (renderId: string) => Promise<unknown>;
    mapGraphBatch: (prior: unknown, batch: unknown, sampleRate: number, session: unknown) => Promise<unknown>;
};

const NATIVE_CRATE_DIR = join(
    dirname(fileURLToPath(import.meta.url)),
    '..', // __tests__
    '..', // offlineRender
    '..', // useCases
    '..', // AudioEngine
    '..', // modules
    '..', // src
    'crates',
    'sourdaw-native'
);
const NATIVE_ADDON_PATH = join(NATIVE_CRATE_DIR, NATIVE_ADDON_FILE);
const nativeAddonPresent = existsSync(NATIVE_ADDON_PATH);

/**
 * Constructed at module scope, deliberately: an addon that exists on disk but
 * cannot load fails the file here, before any `runIf` can turn that into a
 * skip. The constructor opens no audio device — the live engine starts lazily
 * on first `apply_graph_commands`, which the offline path never issues.
 */
const nativeHost: (NativeHost & NativeHostAddon) | undefined = nativeAddonPresent
    ? (() => {
          const requireAddon = createRequire(import.meta.url);
          const loaded = loadNativeAddon({ path: NATIVE_ADDON_PATH, load: requireAddon });
          return new loaded.SourdawNative(() => undefined) as NativeHost & NativeHostAddon;
      })()
    : undefined;

function requireNativeHost(): NativeHostAddon {
    if (!nativeHost) {
        throw new Error('native leg ran without the built addon — the skip law above is broken');
    }
    return nativeHost;
}

/** What the export actually asked the engine to render, kept for the live-writer legs. */
type CapturedRender = Readonly<{
    batch: NativeGraphWireBatch;
    frames: number;
    sampleRate: number;
    printsCompensationHead: boolean;
}>;

const capturedRenders: CapturedRender[] = [];

/**
 * The in-process transport: the same commands the desktop transport carries,
 * minus the wire. `applyGraphCommands` throws because an export must never
 * touch the live engine.
 */
function inProcessNativeTransport(host: NativeHostAddon): NativeGraphTransport {
    return {
        timelineSampleLifecycle: (request) => host.timelineSampleLifecycle(request),
        registerTimelineMaterial: (input) =>
            host.registerTimelineMaterial(
                input.lease,
                input.sampleId,
                input.version,
                input.sampleRate,
                input.channels,
                NodeBuffer.from(input.pcm)
            ),
        async registerTimelineSample(input) {
            return host.registerTimelineSample(
                input.sampleId,
                input.sampleRate,
                input.channels,
                NodeBuffer.from(input.pcm)
            );
        },
        async renderGraphOffline(input) {
            capturedRenders.push({
                batch: input.batch,
                frames: input.frames,
                sampleRate: input.sampleRate,
                printsCompensationHead: input.printsCompensationHead ?? false,
            });
            return host.renderGraphOffline(
                input.batch,
                input.frames,
                input.sampleRate,
                null,
                input.printsCompensationHead ?? false
            );
        },
        async beginGraphOffline(input) {
            capturedRenders.push({
                batch: input.batch,
                frames: input.frames,
                sampleRate: input.sampleRate,
                printsCompensationHead: input.printsCompensationHead ?? false,
            });
            return host.beginGraphOffline(
                input.batch,
                input.frames,
                input.sampleRate,
                input.renderId,
                input.printsCompensationHead ?? false
            );
        },
        async nextGraphOfflineSection(input) {
            return host.nextGraphOfflineSection(input.renderId);
        },
        async cancelGraphOfflineRender(renderId) {
            await host.cancelGraphOffline(renderId);
        },
        async mapGraphBatch(input) {
            return host.mapGraphBatch(input.prior, input.batch, input.sampleRate, input.session ?? null);
        },
        async beginLevainBank() {
            throw new Error('the export parity spec stages no levain bank (begin_levain_bank)');
        },
        async registerLevainSample() {
            throw new Error('the export parity spec stages no levain bank (register_levain_sample)');
        },
        async commitLevainBank() {
            throw new Error('the export parity spec stages no levain bank (commit_levain_bank)');
        },
        async releaseLevainBank() {
            throw new Error('the export parity spec stages no levain bank (release_levain_bank)');
        },
        async applyGraphCommands() {
            throw new Error('the export parity spec never touches the live engine (apply_graph_commands)');
        },
    };
}

// ── Globals the two legs construct through ────────────────────────────────

/**
 * What `renderOfflineWithNativeEngine` builds its answer in. Structural,
 * because jsdom has no `AudioBuffer`; `instanceof` on the render result is the
 * proof the *native* path produced the file (the web leg answers the
 * harness's own rendered buffer, which is not one of these).
 */
class StubAudioBuffer {
    readonly length: number;
    readonly numberOfChannels: number;
    readonly sampleRate: number;
    readonly duration: number;
    private readonly channels: Float32Array<ArrayBuffer>[];

    constructor(options: { length: number; numberOfChannels: number; sampleRate: number }) {
        this.length = options.length;
        this.numberOfChannels = options.numberOfChannels;
        this.sampleRate = options.sampleRate;
        this.duration = options.length / options.sampleRate;
        this.channels = Array.from({ length: options.numberOfChannels }, () => new Float32Array(options.length));
    }

    getChannelData(channel: number): Float32Array<ArrayBuffer> {
        const data = this.channels[channel];
        if (!data) {
            throw new Error(`StubAudioBuffer has no channel ${String(channel)}`);
        }
        return data;
    }

    copyToChannel(source: Float32Array<ArrayBuffer>, channel: number): void {
        this.getChannelData(channel).set(source);
    }
}

// ── Fixture: the project both legs render ─────────────────────────────────

// Field-identical replica of Arrangement's TrackDummy fixture — foreign test
// fixtures have no compliant cross-module path (models are not re-exported).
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
    }),
};

const emptyMidi: NonNullable<MidiStoreState> = {
    probabilitySeed: LEGACY_MIDI_PROBABILITY_SEED,
    notesByClipId: {},
    ccByClipId: {},
    pitchBendByClipId: {},
};

function audioClip(
    overrides: Partial<Track['clips'][number]> & { id: string; trackId: string }
): Track['clips'][number] {
    return {
        name: overrides.id,
        startBeat: 0,
        endBeat: 1,
        type: 'audio',
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#00ff00',
        locked: false,
        muted: false,
        ...overrides,
    };
}

function lane(input: {
    id: string;
    trackId: string;
    parameterId: string;
    minValue: number;
    maxValue: number;
    points: { beat: number; value: number; curve: 'linear' | 'step'; tension: number }[];
}): AutomationLane {
    return {
        id: input.id,
        trackId: input.trackId,
        parameterId: input.parameterId,
        parameterName: input.parameterId,
        points: input.points,
        objects: [],
        visible: true,
        enabled: true,
        collapsed: false,
        minValue: input.minValue,
        maxValue: input.maxValue,
    };
}

/**
 * The project. Every musical time is an integral frame at 48 kHz / 120 BPM:
 *
 * - **track-a** — clip at beat 0.5–3.5 with user fades (0.25 in / 0.5 out) and
 *   clip gain 0.7; a *linear-ramp* gain lane 0.7 → 0.5 over beats 0–3 whose
 *   initial value equals the track fader (so neither leg depends on write
 *   order at frame 0); a pre-fader send to bus-1 with a *step* lane.
 * - **track-b** — clip at beat 1–4 (a start offset, no user fades, micro fades
 *   only) with clip gain 0.35; a *step* pan lane whose first point equals the
 *   track's own pan (10 project = 0.2 node), stepping to −0.4 at beat 2.
 * - **bus-1** — mute, pan and solo are native-holdable (#3103 / #3110). The
 *   default fixture stays dry (pan 0, unmuted, unsoloed); the shaped-bus
 *   cases below overlay pan, mute, or solo on this same strip.
 */
type BusShape = Readonly<{ pan?: number; muted?: boolean; soloed?: boolean }>;

function fixtureTracks(busShape: BusShape = {}, audioTrackPan?: number): Track[] {
    const trackA = TrackDummy.create({
        id: 'track-a',
        name: 'Source A',
        gain: 0.7,
        pan: -18,
        sends: [{ busId: 'bus-1', level: 0.62, preFader: true }] as Track['sends'],
        clips: [
            audioClip({
                id: 'clip-a',
                trackId: 'track-a',
                startBeat: 0.5,
                endBeat: 3.5,
                fadeInBeats: 0.25,
                fadeOutBeats: 0.5,
                gain: 0.7,
                audioBufferId: 'mat-a',
            }),
        ],
    });
    const trackB = TrackDummy.create({
        id: 'track-b',
        name: 'Keeper B',
        gain: 0.55,
        pan: 10,
        clips: [
            audioClip({
                id: 'clip-b',
                trackId: 'track-b',
                startBeat: 1,
                endBeat: 4,
                gain: 0.35,
                audioBufferId: 'mat-b',
            }),
        ],
    });
    const bus = TrackDummy.create({
        id: 'bus-1',
        name: 'Bus 1',
        kind: 'bus',
        gain: 0.9,
        pan: busShape.pan ?? 0,
        muted: busShape.muted ?? false,
        soloed: busShape.soloed ?? false,
    });
    if (audioTrackPan !== undefined) {
        return [{ ...trackA, pan: audioTrackPan }, { ...trackB, pan: audioTrackPan }, bus];
    }
    return [trackA, trackB, bus];
}

function fixtureLanes(): AutomationLane[] {
    return [
        lane({
            id: 'lane-gain-a',
            trackId: 'track-a',
            parameterId: 'gain',
            minValue: 0,
            maxValue: 1,
            points: [
                { beat: 0, value: 0.7, curve: 'linear', tension: 0 },
                { beat: 3, value: 0.5, curve: 'linear', tension: 0 },
            ],
        }),
        lane({
            id: 'lane-send-a',
            trackId: 'track-a',
            parameterId: 'send:bus-1',
            minValue: 0,
            maxValue: 1,
            points: [
                { beat: 1, value: 0.3, curve: 'step', tension: 0 },
                { beat: 2.5, value: 0.55, curve: 'step', tension: 0 },
            ],
        }),
        lane({
            id: 'lane-pan-b',
            trackId: 'track-b',
            parameterId: 'pan',
            minValue: -1,
            maxValue: 1,
            points: [
                { beat: 0, value: 0.2, curve: 'step', tension: 0 },
                { beat: 2, value: -0.4, curve: 'step', tension: 0 },
            ],
        }),
    ];
}

function fixtureRenderContext(busShape: BusShape = {}, audioTrackPan?: number): OfflineRenderContext {
    return {
        tracks: { tracks: fixtureTracks(busShape, audioTrackPan) } as unknown as TrackStoreState,
        midi: emptyMidi,
        transport: { masterGain: 80 } as TransportState,
        defaultTempo: 120,
        changes: [],
        startBeat: 0,
        durationSeconds: RENDER_SECONDS,
        regionEndSeconds: RENDER_SECONDS,
        tailSeconds: 0,
        projectMidiEvents: ({ events }) => events,
        selectMidiEventProbability: () => true,
        projectChordPitch: ({ pitch }) => pitch,
        projectPpqEndpoints: ({ startPpq, endPpq, sampleRate }) => {
            const startSeconds = startPpq * SECONDS_PER_BEAT;
            const endSeconds = endPpq * SECONDS_PER_BEAT;
            return {
                startSamples: startSeconds * sampleRate,
                endSamples: endSeconds * sampleRate,
                durationSamples: (endSeconds - startSeconds) * sampleRate,
                startSeconds,
                endSeconds,
                durationSeconds: endSeconds - startSeconds,
            };
        },
        processYeastMidi: null,
        resolveTempoAtBeat: ({ defaultTempo: tempo }) => tempo,
        evaluateAutomationValue: null,
    };
}

/** Distinct material per clip, so a cross-wired track cannot null by luck. */
function nativeAudioBuffer(material: HarnessAudioBuffer): AudioBuffer {
    const channels = Array.from({ length: material.numberOfChannels }, (_, channelIndex) => {
        const channel: Float32Array<ArrayBuffer> = new Float32Array(material.length);
        channel.set(material.getChannelData(channelIndex));
        return channel;
    });
    const getChannelData = (channelNumber: number): Float32Array<ArrayBuffer> => {
        const channel = channels[channelNumber];
        if (!channel) {
            throw new Error(`Native fixture has no channel ${String(channelNumber)}`);
        }
        return channel;
    };
    return {
        length: material.length,
        sampleRate: material.sampleRate,
        duration: material.duration,
        numberOfChannels: material.numberOfChannels,
        getChannelData,
        copyFromChannel(destination, channelNumber, bufferOffset = 0) {
            destination.set(getChannelData(channelNumber).subarray(bufferOffset, bufferOffset + destination.length));
        },
        copyToChannel(source, channelNumber, bufferOffset = 0) {
            getChannelData(channelNumber).set(source, bufferOffset);
        },
    };
}

function fixtureMaterial(): { matA: AudioBuffer; matB: AudioBuffer } {
    const matA = nativeAudioBuffer(createFixtureAudioBuffer({ frames: MATERIAL_FRAMES, sampleRate: SAMPLE_RATE }));
    const matB = nativeAudioBuffer(createFixtureAudioBuffer({ frames: MATERIAL_FRAMES, sampleRate: SAMPLE_RATE }));
    for (let channel = 0; channel < matB.numberOfChannels; channel++) {
        const data = matB.getChannelData(channel);
        const scale = channel === 0 ? -0.8 : 0.65;
        for (let frame = 0; frame < data.length; frame++) {
            data[frame] = data[frame]! * scale;
        }
    }
    return { matA, matB };
}

/**
 * The same material as one channel: what a recorded or mono-imported clip is
 * (#3773). Both engines receive a single channel, so the pan law each applies
 * to it is what the parity leg measures.
 */
function toMono(material: HarnessAudioBuffer): AudioBuffer {
    const channel = material.getChannelData(0);
    return nativeAudioBuffer({ ...material, numberOfChannels: 1, getChannelData: () => channel });
}

// ── Running one leg ────────────────────────────────────────────────────────

type LegMeasurement = {
    buffer: AudioBuffer;
    durationMs: number;
    /** `process.memoryUsage().rss` right after the render resolves. */
    rssBytes: number;
};

// ── The live automation writer, over the same project ────────────────────

/**
 * What the live writer sends the engine for the same project the export bakes
 * into its batch (#3068).
 *
 * The writer's own clock is the playhead feed's progress tick; here the pass is
 * walked by hand on half a window at a time, pumping until a position stops
 * admitting anything. That is the shape of a run of ticks, not a shortcut past
 * one: the writer admits on the engine's position, so any cadence fine enough
 * to see every window produces the same sequence, and one that only pumped once
 * per position would measure the tick rate rather than the writer.
 */
async function runLiveAutomationPass(input: { endSeconds: number }): Promise<AudioGraphWriteParameterCommand[]> {
    const sent: AudioGraphWriteParameterCommand[] = [];
    const applied: AudioGraphApplyResult = {
        acceptance: 'accepted',
        application: 'applied',
        runtimeRevision: 1,
        reports: [],
    };
    nativeLiveGraphSession.backend = {
        backendId: 'live-writer-parity',
        apply: (batch) => {
            for (const command of batch.commands) {
                if (command.kind === 'write-parameter') {
                    sent.push(command);
                }
            }
            return Promise.resolve(applied);
        },
        dispose: () => undefined,
    };
    nativeLiveGraphSession.pending = Promise.resolve();
    nativeLiveGraphSession.loopRegion = null;
    nativeLiveGraphSession.loopEnabled = false;
    // The clock the live producer binds to, set to the fixture's own projection
    // so the two paths place a beat on the same second rather than on two.
    offlinePpqEndpointProjectorState.project = fixtureRenderContext().projectPpqEndpoints;

    armNativeLiveAutomationWriter({
        stripTracks: fixtureTracks(),
        sampleRate: SAMPLE_RATE,
        programmeEndSeconds: input.endSeconds,
        positionSeconds: 0,
        provenAfterBatch: null,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    for (let at = 0; at <= input.endSeconds; at += AUTOMATION_WINDOW_SECONDS / 2) {
        let before = -1;
        while (before !== sent.length) {
            before = sent.length;
            await pumpNativeLiveAutomationWriter({
                positionSeconds: at,
                loopWraps: 0,
                batchesApplied: null,
                writerEpoch: nativeLiveAutomationWriter.epoch,
            });
            await new Promise((resolve) => setTimeout(resolve, 0));
        }
    }
    return sent;
}

function targetKey(target: AudioGraphStripParameterTarget): string {
    if (target.kind === 'track-send-level') {
        return `${target.kind}:${target.trackId}:${target.busId}`;
    }
    if (target.kind === 'vca-fader') {
        return `${target.kind}:${target.vcaId}`;
    }
    return `${target.kind}:${target.trackId}`;
}

/** Every write each parameter received, in the order it received them. */
function writesByTarget(commands: readonly AudioGraphWriteParameterCommand[]): Map<string, AudioGraphParameterWrite[]> {
    const byTarget = new Map<string, AudioGraphParameterWrite[]>();
    for (const command of commands) {
        const key = targetKey(command.target);
        const writes = byTarget.get(key) ?? [];
        writes.push(command.write);
        byTarget.set(key, writes);
    }
    return byTarget;
}

function exportWriteCommands(render: CapturedRender): AudioGraphWriteParameterCommand[] {
    return render.batch.commands.filter(
        (command): command is AudioGraphWriteParameterCommand => command.kind === 'write-parameter'
    );
}

/** The export's batch with its own automation taken out and the writer's put in. */
function withWriterAutomation(
    render: CapturedRender,
    commands: readonly AudioGraphWriteParameterCommand[]
): NativeGraphWireBatch {
    const withoutAutomation = render.batch.commands.filter((command) => command.kind !== 'write-parameter');
    // Appended rather than spliced back where the export had them: every strip
    // this batch creates is already declared above, which is the only ordering
    // the engine needs, and a stamped write lands on its own frame whatever
    // command carried it.
    return { ...render.batch, commands: [...withoutAutomation, ...commands] };
}

/**
 * The live writer's batch through the same sectioned protocol the printed-head
 * export uses. Empty sections are progress through the compensation head; a
 * reply that is not whole stereo f32 frames or that over-delivers refuses the
 * comparison. The writer's render id is its own, so cancelling it on failure
 * cannot name the export's session.
 */
async function renderWriterThroughSections(
    host: NativeHostAddon,
    render: CapturedRender,
    commands: readonly AudioGraphWriteParameterCommand[]
): Promise<Uint8Array> {
    const renderId = randomUUID();
    const pcm = new Uint8Array(render.frames * 2 * 4);
    let deliveredFrames = 0;
    let opened = false;
    try {
        await host.beginGraphOffline(
            withWriterAutomation(render, commands),
            render.frames,
            render.sampleRate,
            renderId,
            render.printsCompensationHead
        );
        opened = true;
        while (deliveredFrames < render.frames) {
            const bytes = await host.nextGraphOfflineSection(renderId);
            if (bytes.byteLength === 0) {
                continue;
            }
            if (bytes.byteLength % 8 !== 0) {
                throw new Error(
                    `the live-writer sectioned native render answered ${String(bytes.byteLength)} bytes; ` +
                        'interleaved stereo f32 frames are 8 bytes each'
                );
            }
            const replyFrames = bytes.byteLength / 8;
            if (deliveredFrames + replyFrames > render.frames) {
                throw new Error(
                    `the live-writer sectioned native render answered ${String(replyFrames)} frames ` +
                        `after ${String(deliveredFrames)} of ${String(render.frames)}`
                );
            }
            pcm.set(bytes, deliveredFrames * 2 * 4);
            deliveredFrames += replyFrames;
        }
    } catch (error: unknown) {
        if (opened) {
            try {
                await host.cancelGraphOffline(renderId);
            } catch (cancelError: unknown) {
                process.stderr.write(
                    `[live writer] cancel_graph_offline failed for ${renderId}: ${String(cancelError)}\n`
                );
            }
        }
        throw error;
    }
    return pcm;
}

/** The engine's interleaved f32 answer, as something `nullTest` can read. */
function toRenderedBuffer(pcm: Uint8Array, render: CapturedRender): StubAudioBuffer {
    // Copied rather than viewed: a napi buffer carries no alignment guarantee,
    // and `Float32Array` over an odd byte offset throws.
    const interleaved = new Float32Array(Uint8Array.from(pcm).buffer);
    const buffer = new StubAudioBuffer({ length: render.frames, numberOfChannels: 2, sampleRate: render.sampleRate });
    for (let channel = 0; channel < 2; channel++) {
        const data = buffer.getChannelData(channel);
        for (let frame = 0; frame < render.frames; frame++) {
            data[frame] = interleaved[frame * 2 + channel] ?? 0;
        }
    }
    return buffer;
}

async function runLeg(leg: 'native' | 'web', renderRate = SAMPLE_RATE): Promise<LegMeasurement> {
    mocks.probe.native = leg === 'native';
    const startedAt = Date.now();
    const buffer = await renderOffline({
        durationBeats: DURATION_BEATS,
        sampleRate: renderRate,
        onWarning: (message) => {
            throw new Error(`${leg} leg degraded instead of rendering: ${message}`);
        },
    });
    return { buffer, durationMs: Date.now() - startedAt, rssBytes: process.memoryUsage().rss };
}

describe('renderOffline — native/web export parity (#2225)', () => {
    beforeEach(() => {
        setAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
        const harness = createNullTestRenderHarness();
        // `renderOffline` constructs the three-argument browser form; the
        // harness needs `{ automation: 'scheduled' }` or every fade and lane
        // in the fixture collapses to its settled value.
        class ScheduledOfflineAudioContext {
            constructor(numberOfChannels: number, length: number, sampleRate: number) {
                const options: HarnessContextOptions = { automation: 'scheduled' };
                return new harness.OfflineAudioContext(numberOfChannels, length, sampleRate, options);
            }
        }
        vi.stubGlobal('OfflineAudioContext', ScheduledOfflineAudioContext);
        vi.stubGlobal('AudioBuffer', StubAudioBuffer);

        const { matA, matB } = fixtureMaterial();
        mocks.audioBuffers.clear();
        mocks.audioBuffers.set('mat-a', matA);
        nativeTimelineMaterialLeases.ownSnapshot('mat-a', matA);
        mocks.audioBuffers.set('mat-b', matB);
        nativeTimelineMaterialLeases.ownSnapshot('mat-b', matB);
        mocks.lanes.length = 0;
        mocks.lanes.push(...fixtureLanes());
        mocks.renderContext = fixtureRenderContext();
        mocks.probe.native = false;
        mocks.probe.transport = null;
        capturedRenders.length = 0;
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        // Module-level state the live-writer legs install: left standing it
        // would let one test's pass answer the next test's pump.
        disarmNativeLiveAutomationWriter();
        nativeLiveGraphSession.backend = null;
        offlinePpqEndpointProjectorState.project = null;
    });

    /** Skip-law guard 1: the probed path is anchored to the crate that builds the artifact. */
    it('anchors the addon probe to the crate that builds the artifact', () => {
        expect(existsSync(join(NATIVE_CRATE_DIR, 'Cargo.toml'))).toBe(true);
    });

    /** Skip-law guard 2: present on disk must mean loaded, absent must mean skipped. */
    it('holds a live host exactly when the built addon exists', () => {
        expect(nativeHost !== undefined).toBe(nativeAddonPresent);
    });

    /** Skip-law guard 3: the skip is a test result, not an absence of one. */
    it.runIf(!nativeAddonPresent)(
        'skips the parity leg observably: no built addon at crates/sourdaw-native/sourdaw-native.node',
        () => {
            expect(nativeAddonPresent).toBe(false);
        }
    );

    it.runIf(nativeAddonPresent)(
        'renders canceled device A identically to its replacement reference while VCA and B remain active',
        async () => {
            const host = requireNativeHost();
            const material = Float32Array.from({ length: 16_384 }, (_, index) => 0.2 * Math.sin(index * 0.07));
            await host.registerTimelineSample('hold-vca-source', SAMPLE_RATE, 1, NodeBuffer.from(material.buffer));
            const base: AudioGraphCommand[] = [
                {
                    kind: 'create-track-strip',
                    trackId: 'hold-track',
                    name: 'Hold',
                    state: { gain: 1, pan: 0, muted: false, soloGated: false, vcaMultiplier: 0 },
                    devices: [
                        { id: 'hold-device', name: 'Knead', type: 'knead', bypassed: false, parameterValues: {} },
                    ],
                    honorMuted: true,
                    contributesAudio: true,
                },
                {
                    kind: 'schedule-clip',
                    playback: {
                        trackId: 'hold-track',
                        source: { sourceId: 'hold-vca-source' },
                        startTime: 0,
                        sourceOffsetSeconds: 0,
                        durationSeconds: material.length / SAMPLE_RATE,
                        playbackRate: 1,
                        gain: 1,
                        fade: { microFadeSeconds: 0 },
                    },
                },
                { kind: 'set-strip-vca-multiplier', trackId: 'hold-track', multiplier: 0.5 },
                {
                    kind: 'write-parameter',
                    target: { kind: 'track-fader', trackId: 'hold-track' },
                    write: { shape: 'step', time: 0, value: 1 },
                },
            ];
            const target = {
                kind: 'device-parameter',
                trackId: 'hold-track',
                deviceId: 'hold-device',
                parameterId: 'shift_semitones',
            } as const;
            const stale: AudioGraphCommand = {
                kind: 'write-device-parameter',
                target,
                write: { shape: 'step', time: 0.04, value: 9 },
            };
            const replacement: AudioGraphCommand[] = [
                { kind: 'write-device-parameter', target, write: { shape: 'step', time: 0.02, value: 0 } },
                {
                    kind: 'write-device-parameter',
                    target: { ...target, parameterId: 'retune_speed_ms' },
                    write: { shape: 'step', time: 0.05, value: 25 },
                },
            ];
            const render = (commands: readonly AudioGraphCommand[]) =>
                host.renderGraphOffline(
                    serializeAudioGraphCommandBatch({ schemaVersion: 1, commands }),
                    material.length,
                    SAMPLE_RATE
                );
            const canceled = await render([
                ...base,
                stale,
                { kind: 'write-device-parameter', target, write: { shape: 'hold', time: 0.02 } },
                ...replacement,
            ]);
            const reference = await render([...base, ...replacement]);
            const uncanceled = await render([...base, stale, ...replacement]);
            expect(canceled).toEqual(reference);
            expect(canceled).not.toEqual(uncanceled);
            const bytes = new DataView(canceled.buffer, canceled.byteOffset, canceled.byteLength);
            expect(
                Array.from({ length: canceled.byteLength / 4 }, (_, index) => bytes.getFloat32(index * 4, true)).some(
                    (value) => Math.abs(value) > 0.001
                )
            ).toBe(true);
        },
        30_000
    );

    for (const { leg, testName } of [
        { leg: 'web', testName: 'prints shared saved master levels through the Web Audio model' },
        { leg: 'native', testName: 'prints shared saved master levels through the native addon' },
    ] as const) {
        it.runIf(leg === 'web' || nativeAddonPresent)(
            testName,
            async () => {
                if (leg === 'native') {
                    mocks.probe.transport = inProcessNativeTransport(requireNativeHost());
                }
                const setMaster = (gain: number) => {
                    mocks.renderContext = {
                        ...fixtureRenderContext(),
                        transport: { masterGain: gain * 100 } as TransportState,
                    };
                };
                setMaster(1);
                const reference = (await runLeg(leg)).buffer;
                expect(reference instanceof StubAudioBuffer, `${leg} unity backend`).toBe(leg === 'native');
                for (const [name, { input, target }] of Object.entries(faderParity.cases)) {
                    setMaster(input);
                    const rendered = (await runLeg(leg)).buffer;
                    expect(rendered instanceof StubAudioBuffer, `${leg} ${name} backend`).toBe(leg === 'native');
                    for (let channel = 0; channel < 2; channel++) {
                        const samples = reference.getChannelData(channel);
                        const actual = rendered.getChannelData(channel);
                        let peak = 0;
                        let error = 0;
                        for (let frame = 0; frame < samples.length; frame++) {
                            peak = Math.max(peak, Math.abs(samples[frame]!));
                            error = Math.max(error, Math.abs(actual[frame]! - samples[frame]! * target));
                        }
                        expect(peak, `${leg} ${name} channel ${channel} reference`).toBeGreaterThan(0.01);
                        expect(error, `${leg} ${name} channel ${channel} PCM error`).toBeLessThan(0.0001);
                    }
                }
            },
            60_000
        );
    }

    it.runIf(nativeAddonPresent)(
        'renders the same file through the native engine and through Web Audio',
        async () => {
            mocks.probe.transport = inProcessNativeTransport(requireNativeHost());

            const native = await runLeg('native');
            // The discriminating half of the leg switch: only the native path
            // constructs its answer in the stubbed `AudioBuffer`; a silent
            // fallback to Web Audio would answer the harness's buffer and
            // fail here rather than null web-against-web.
            expect(native.buffer).toBeInstanceOf(StubAudioBuffer);

            const web = await runLeg('web');
            expect(web.buffer).not.toBeInstanceOf(StubAudioBuffer);

            const result = nullTest({ a: web.buffer, b: native.buffer });
            process.stdout.write(
                `[parity] web leg: ${String(web.durationMs)} ms, rss ${String(web.rssBytes)} bytes\n` +
                    `[parity] native leg: ${String(native.durationMs)} ms, rss ${String(native.rssBytes)} bytes\n` +
                    `[parity] null: residual ${result.residualPeakDbfs.toFixed(2)} dBFS, ` +
                    `signal ${result.signalPeakDbfs.toFixed(2)} dBFS, worst frame ${String(result.worstFrame)}\n`
            );

            // The presence pin (ADR 0015 rule 4): a null against silence is not a null.
            expect(result.signalPeakDbfs).toBeGreaterThan(-30);
            expect(result.residualPeakDbfs).toBeLessThanOrEqual(-90);
        },
        30_000
    );

    it.runIf(nativeAddonPresent)(
        'renders 48 kHz material at the default 44.1 kHz export rate the same way on both engines',
        async () => {
            mocks.probe.transport = inProcessNativeTransport(requireNativeHost());

            const native = await runLeg('native', DEFAULT_EXPORT_RATE);
            // Same discriminator as the leg above, plus the rate itself: a
            // fallback would answer the harness's buffer, and a native render
            // at the material's rate would not be the off-rate measurement.
            expect(native.buffer).toBeInstanceOf(StubAudioBuffer);
            expect(native.buffer.sampleRate).toBe(DEFAULT_EXPORT_RATE);

            const web = await runLeg('web', DEFAULT_EXPORT_RATE);
            expect(web.buffer).not.toBeInstanceOf(StubAudioBuffer);
            expect(web.buffer.sampleRate).toBe(DEFAULT_EXPORT_RATE);

            const result = nullTest({ a: web.buffer, b: native.buffer });
            process.stdout.write(
                `[parity 44.1k] null: residual ${result.residualPeakDbfs.toFixed(2)} dBFS, ` +
                    `signal ${result.signalPeakDbfs.toFixed(2)} dBFS, worst frame ${String(result.worstFrame)}\n`
            );

            expect(result.signalPeakDbfs).toBeGreaterThan(-30);
            expect(result.residualPeakDbfs).toBeLessThanOrEqual(OFF_RATE_RESIDUAL_FLOOR_DBFS);
        },
        30_000
    );

    // Soloing this fixture's bus would silence both audio tracks (neither
    // `outputId`s into it — they feed it by send). The mix would be a rest and
    // fail the presence pin; selector coverage already proves a soloed bus is
    // admitted. Mixdown solo still runs through `scheduledTracks`, same as web.
    it.runIf(nativeAddonPresent).each([
        { name: 'a panned bus', bus: { pan: 25 } },
        { name: 'a muted bus', bus: { muted: true } },
    ])(
        'renders $name the same way on both engines',
        async ({ name, bus }) => {
            mocks.renderContext = fixtureRenderContext(bus);
            mocks.probe.transport = inProcessNativeTransport(requireNativeHost());

            const native = await runLeg('native');
            expect(native.buffer).toBeInstanceOf(StubAudioBuffer);

            const web = await runLeg('web');
            expect(web.buffer).not.toBeInstanceOf(StubAudioBuffer);

            const result = nullTest({ a: web.buffer, b: native.buffer });
            process.stdout.write(
                `[parity ${name}] null: residual ${result.residualPeakDbfs.toFixed(2)} dBFS, ` +
                    `signal ${result.signalPeakDbfs.toFixed(2)} dBFS, worst frame ${String(result.worstFrame)}\n`
            );

            expect(result.signalPeakDbfs).toBeGreaterThan(-30);
            expect(result.residualPeakDbfs).toBeLessThanOrEqual(-90);
        },
        30_000
    );

    // #4686: a one-channel clip reached Web Audio's StereoPannerNode as one
    // channel and took the mono law, 3.01 dB under the native engine at centre.
    // The pan lane is dropped so the stored pan stays the case's own.
    it.runIf(nativeAddonPresent).each([
        { name: 'centre', storedPan: 0 },
        { name: 'half right', storedPan: 25 },
        { name: 'half left', storedPan: -25 },
    ])(
        'renders mono clips panned $name the same way on both engines',
        async ({ name, storedPan }) => {
            const { matA, matB } = fixtureMaterial();
            const monoA = toMono(matA);
            mocks.audioBuffers.set('mat-a', monoA);
            nativeTimelineMaterialLeases.ownSnapshot('mat-a', monoA);
            const monoB = toMono(matB);
            mocks.audioBuffers.set('mat-b', monoB);
            nativeTimelineMaterialLeases.ownSnapshot('mat-b', monoB);
            mocks.lanes.length = 0;
            mocks.lanes.push(...fixtureLanes().filter((candidate) => candidate.parameterId !== 'pan'));
            mocks.renderContext = fixtureRenderContext({}, storedPan);
            mocks.probe.transport = inProcessNativeTransport(requireNativeHost());

            const native = await runLeg('native');
            expect(native.buffer).toBeInstanceOf(StubAudioBuffer);

            const web = await runLeg('web');
            expect(web.buffer).not.toBeInstanceOf(StubAudioBuffer);

            const result = nullTest({ a: web.buffer, b: native.buffer });
            process.stdout.write(
                `[parity mono ${name}] null: residual ${result.residualPeakDbfs.toFixed(2)} dBFS, ` +
                    `signal ${result.signalPeakDbfs.toFixed(2)} dBFS, worst frame ${String(result.worstFrame)}\n`
            );

            expect(result.signalPeakDbfs).toBeGreaterThan(-30);
            expect(result.residualPeakDbfs).toBeLessThanOrEqual(-90);
        },
        30_000
    );

    // ── The live writer against the same export (#3068) ───────────────────
    //
    // The export bakes the whole pass into one batch; the live writer feeds
    // the same engine a window at a time off the transport clock. Both read
    // `projectStripAutomationWrites`, so a divergence here is the *delivery*
    // — a window that drops a write, a cursor that skips one, an origin the
    // live side never added back — not the lane law, which has its own specs.

    it.runIf(nativeAddonPresent)(
        'sends each parameter the same writes the export bakes into its batch, in the same order',
        async () => {
            mocks.probe.transport = inProcessNativeTransport(requireNativeHost());
            await runLeg('native');
            const [render] = capturedRenders;
            if (!render) {
                throw new Error('the native leg rendered nothing to compare against');
            }

            const exported = writesByTarget(exportWriteCommands(render));
            const written = writesByTarget(await runLiveAutomationPass({ endSeconds: RENDER_SECONDS }));

            // The fixture automates a fader, a send and a pan, which is the
            // whole of what this writer carries: an empty comparison passes.
            expect([...exported.keys()].sort()).toEqual([
                'track-fader:track-a',
                'track-pan:track-b',
                'track-send-level:track-a:bus-1',
            ]);
            expect([...written.keys()].sort()).toEqual([...exported.keys()].sort());
            for (const [key, writes] of exported) {
                expect(written.get(key)).toEqual(writes);
            }
        },
        30_000
    );

    it.runIf(nativeAddonPresent)(
        'renders identically whether the export wrote the automation or the live writer did',
        async () => {
            // One window holds the whole pass, so the writer's first pump is
            // the entire delivery: what the engine renders can differ from the
            // export only if the writer changed the writes themselves.
            mocks.lanes.length = 0;
            mocks.lanes.push(
                lane({
                    id: 'lane-gain-a',
                    trackId: 'track-a',
                    parameterId: 'gain',
                    minValue: 0,
                    maxValue: 1,
                    points: [
                        { beat: 0, value: 0.7, curve: 'step', tension: 0 },
                        { beat: 0.1, value: 0.35, curve: 'step', tension: 0 },
                    ],
                })
            );
            const sparseEndSeconds = 0.1 * SECONDS_PER_BEAT;
            expect(sparseEndSeconds).toBeLessThan(AUTOMATION_WINDOW_SECONDS);

            const host = requireNativeHost();
            const transport = inProcessNativeTransport(host);
            const observation: {
                protocols: Array<'sectioned' | 'one-shot'>;
                oneShotCalls: number;
                sectionedBegins: number;
                sectionPulls: number;
                exportSections: Uint8Array[];
                render?: CapturedRender;
                fromWriter?: Uint8Array;
            } = {
                protocols: [],
                oneShotCalls: 0,
                sectionedBegins: 0,
                sectionPulls: 0,
                exportSections: [],
            };
            mocks.probe.transport = {
                ...transport,
                async renderGraphOffline(input: Parameters<NativeGraphTransport['renderGraphOffline']>[0]) {
                    observation.protocols.push('one-shot');
                    observation.oneShotCalls += 1;
                    return transport.renderGraphOffline(input);
                },
                async beginGraphOffline(input: Parameters<NativeGraphTransport['beginGraphOffline']>[0]) {
                    const render: CapturedRender = {
                        batch: input.batch,
                        frames: input.frames,
                        sampleRate: input.sampleRate,
                        printsCompensationHead: input.printsCompensationHead ?? false,
                    };
                    // Both renders borrow the backend's admitted lease, before
                    // renderOffline's finally disposes that backend. The writer
                    // renders before the export's native session opens, so a
                    // writer failure leaves no export session to cancel.
                    const written = await runLiveAutomationPass({ endSeconds: RENDER_SECONDS });
                    const fromWriter = await renderWriterThroughSections(host, render, written);
                    observation.render = render;
                    observation.fromWriter = fromWriter;

                    const answer = await transport.beginGraphOffline(input);
                    observation.protocols.push('sectioned');
                    observation.sectionedBegins += 1;
                    return answer;
                },
                async nextGraphOfflineSection(input: Parameters<NativeGraphTransport['nextGraphOfflineSection']>[0]) {
                    const section = await transport.nextGraphOfflineSection(input);
                    observation.sectionPulls += 1;
                    observation.exportSections.push(section);
                    return section;
                },
            };
            await runLeg('native');

            if (
                observation.render === undefined ||
                observation.fromWriter === undefined ||
                observation.sectionedBegins !== 1 ||
                observation.sectionPulls === 0
            ) {
                throw new Error(
                    'the sectioned native export comparison is incomplete: observed ' +
                        `protocols=[${observation.protocols.join(', ')}], ` +
                        `beginGraphOffline=${String(observation.sectionedBegins)}, ` +
                        `nextGraphOfflineSection=${String(observation.sectionPulls)}, ` +
                        `one-shot renderGraphOffline=${String(observation.oneShotCalls)}; ` +
                        'expected a printed-head export on beginGraphOffline then nextGraphOfflineSection'
                );
            }
            const { render, fromWriter } = observation;
            const expectedBytes = render.frames * 2 * 4;
            const fromExport = new Uint8Array(
                observation.exportSections.reduce((total, section) => total + section.byteLength, 0)
            );
            let offset = 0;
            for (const section of observation.exportSections) {
                fromExport.set(section, offset);
                offset += section.byteLength;
            }

            expect(observation.protocols).toEqual(['sectioned']);
            expect(observation.oneShotCalls).toBe(0);
            expect(render.printsCompensationHead).toBe(true);
            expect(fromExport.byteLength, 'export PCM').toBe(expectedBytes);
            expect(fromWriter.byteLength, 'writer PCM').toBe(expectedBytes);

            const result = nullTest({
                a: toRenderedBuffer(fromExport, render),
                b: toRenderedBuffer(fromWriter, render),
            });
            process.stdout.write(
                `[live writer] null: residual ${result.residualPeakDbfs.toFixed(2)} dBFS, ` +
                    `signal ${result.signalPeakDbfs.toFixed(2)} dBFS, worst frame ${String(result.worstFrame)}\n`
            );

            expect(result.signalPeakDbfs).toBeGreaterThan(-30);
            expect(result.residualPeakDbfs).toBeLessThanOrEqual(-90);
        },
        30_000
    );
});

// The Electron delivery double routes the selected channel to the registered
// handler and copies byte responses into the renderer realm as Electron does; native execution,
// positional ordering, admission and async rejections remain production code.
async function desktopGraphFixture() {
    if (!nativeHost) {
        throw new Error('native addon unexpectedly absent');
    }
    type Handler = (event: SenderFrameCarrier, ...args: readonly unknown[]) => unknown;
    const handlers = new Map<string, Handler>();
    const frame: SenderFrameCarrier = { senderFrame: { url: 'app://sourdaw/index.html' } };
    registerCommandRouter({
        ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
        native: () => nativeHost,
        isTrustedFrameUrl: (url) => url === frame.senderFrame?.url,
        createStream: () => ({ emit: () => undefined, failure: () => undefined, close: () => undefined }),
    });
    const invoke = vi.fn(async (channel: string, ...args: readonly unknown[]) => {
        const handler = handlers.get(channel);
        if (!handler) {
            throw new Error(`No registered channel: ${channel}`);
        }
        const result: unknown = await handler(frame, ...args);
        if (types.isUint8Array(result)) {
            return Uint8Array.from(new Uint8Array(result.buffer, result.byteOffset, result.byteLength));
        }
        return structuredClone(result);
    });
    const bridge = createSourdawBridge({ invoke, on: () => undefined }, 'c05', { addEventListener: () => undefined });
    vi.stubGlobal('sourdaw', bridge);
    const transport = createDesktopNativeGraphTransport();
    let owner: string | undefined;
    let lease: string | undefined;
    onTestFinished(async () => {
        try {
            if (owner && transport.timelineSampleLifecycle) {
                try {
                    if (lease) {
                        await transport.timelineSampleLifecycle({ action: 'release', lease });
                    }
                } finally {
                    await transport.timelineSampleLifecycle({ action: 'retire', owner });
                }
            }
        } finally {
            vi.unstubAllGlobals();
        }
    });
    if (!transport.timelineSampleLifecycle) {
        throw new Error('desktop transport lacks timeline lifecycle');
    }
    const lifecycle = transport.timelineSampleLifecycle;
    const opened = await lifecycle({ action: 'open' });
    if (typeof opened !== 'object' || opened === null || !('owner' in opened) || typeof opened.owner !== 'string') {
        throw new Error('timeline lifecycle returned no owner');
    }
    owner = opened.owner;
    const prepared = await lifecycle({ action: 'prepare', owner, materials: [] });
    if (
        typeof prepared !== 'object' ||
        prepared === null ||
        !('lease' in prepared) ||
        typeof prepared.lease !== 'string'
    ) {
        throw new Error('timeline lifecycle returned no lease');
    }
    lease = prepared.lease;
    return { bridge, handlers, invoke, transport, lease };
}

describe('desktop native graph IPC semantics', () => {
    const sampleRate = 32_000;

    it.runIf(nativeAddonPresent)('preserves render units, defaults, errors and cancellation identity', async () => {
        const { invoke, transport, lease } = await desktopGraphFixture();
        const batch = serializeAudioGraphCommandBatch({ schemaVersion: 1, timelineLease: lease, commands: [] });
        const frames = 137;
        const bytes = await transport.renderGraphOffline({ batch, frames, sampleRate });
        expect(bytes).toBeInstanceOf(Uint8Array);
        expect(bytes.byteLength).toBe(frames * 2 * 4);
        expect([...bytes].every((byte) => byte === 0)).toBe(true);
        const explicit = await transport.renderGraphOffline({
            batch,
            frames,
            sampleRate,
            renderId: 'c05-explicit-render',
            printsCompensationHead: true,
        });
        expect(explicit).toEqual(bytes);
        const renderCalls = invoke.mock.calls.filter(([channel]) => channel === commandChannel('render_graph_offline'));
        expect(renderCalls[0]?.[1]).toEqual([batch, frames, sampleRate, null, false]);
        expect(renderCalls[1]?.[1]).toEqual([batch, frames, sampleRate, 'c05-explicit-render', true]);
        let invalid: unknown;
        try {
            await transport.renderGraphOffline({ batch, frames, sampleRate: 0 });
            throw new Error('unexpected native success');
        } catch (error) {
            invalid = error;
        }
        expect(String(invalid)).toMatch(/sample.rate/i);
        expect(isNativeOfflineRenderCancelled(invalid)).toBe(false);
        const cancel = transport.cancelGraphOfflineRender;
        if (!cancel) {
            throw new Error('desktop transport does not expose cancellation');
        }
        await cancel('c05-cancelled-render');
        let cancelled: unknown;
        try {
            await transport.renderGraphOffline({ batch, frames, sampleRate, renderId: 'c05-cancelled-render' });
            throw new Error('unexpected native success');
        } catch (error) {
            cancelled = error;
        }
        expect(isNativeOfflineRenderCancelled(cancelled)).toBe(true);
        expect(
            (await transport.renderGraphOffline({ batch, frames, sampleRate, renderId: 'c05-sibling-render' }))
                .byteLength
        ).toBe(bytes.byteLength);
    });

    it.runIf(nativeAddonPresent)('resumes only the matching mapping revision', async () => {
        const { transport, lease } = await desktopGraphFixture();
        const strip = {
            kind: 'create-track-strip',
            trackId: 'c05-track',
            name: 'C05',
            state: { gain: 1, pan: 0, muted: false, soloGated: false, vcaMultiplier: 1 },
            devices: [],
            honorMuted: true,
            contributesAudio: true,
        } as const;
        const write = {
            kind: 'write-parameter',
            target: { kind: 'track-fader', trackId: 'c05-track' },
            write: { shape: 'step', value: 0.5, time: 0.25 },
        } as const;
        const key = 'c05-mapping-session';
        const first = serializeAudioGraphCommandBatch({ schemaVersion: 1, timelineLease: lease, commands: [strip] });
        const next = serializeAudioGraphCommandBatch({ schemaVersion: 1, timelineLease: lease, commands: [write] });
        expect(
            await transport.mapGraphBatch({
                prior: [],
                batch: first,
                sampleRate,
                session: { sessionId: key, revision: 0 },
            })
        ).toMatchObject({ acceptance: 'accepted' });
        await expect(
            transport.mapGraphBatch({ prior: [], batch: next, sampleRate, session: { sessionId: key, revision: 7 } })
        ).rejects.toThrow('mapping session unknown');
        expect(
            await transport.mapGraphBatch({
                prior: [],
                batch: next,
                sampleRate,
                session: { sessionId: key, revision: 1 },
            })
        ).toMatchObject({ acceptance: 'accepted', application: 'applied' });
    });

    it.runIf(nativeAddonPresent)('keeps the main-only renderer session command off the composed route', async () => {
        const { bridge, handlers, invoke, transport, lease } = await desktopGraphFixture();
        const batch = serializeAudioGraphCommandBatch({ schemaVersion: 1, timelineLease: lease, commands: [] });
        expect((await transport.renderGraphOffline({ batch, frames: 137, sampleRate })).byteLength).toBe(137 * 2 * 4);
        expect(typeof nativeHost?.beginRendererSession).toBe('function');
        expect(handlers.has(commandChannel('begin_renderer_session'))).toBe(false);
        const calls = invoke.mock.calls.length;
        await expect(bridge.invoke('begin_renderer_session', [])).rejects.toThrow();
        expect(invoke).toHaveBeenCalledTimes(calls);
    });
});
