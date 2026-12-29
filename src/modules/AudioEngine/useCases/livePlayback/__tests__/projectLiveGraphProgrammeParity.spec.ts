/**
 * The live projection against the export projection, both rendered (#3068).
 *
 * The live producer and the desktop export are two projections of one project
 * into one command vocabulary. Nothing forces them to agree: they are separate
 * files, they build their batches in different shapes, and a divergence
 * between them is inaudible until a musician bounces a mix that is not the one
 * they were monitoring. This is the check that catches that.
 *
 * ── Why the two are compared bit for bit ──────────────────────────────────
 *
 * Because only the projections differ. Both legs end in the *same* call —
 * `render_graph_offline`, which maps the batch and drives `daw-engine`'s
 * `OfflineRenderer`: the same `AudioScheduler` the live device callback
 * drives, over the same command ring, with the render loop standing in for the
 * device (`crates/daw-engine/src/offline.rs`). One renderer, one arithmetic,
 * one frame grid — so there is no resampling, no rate conversion and no
 * floating-point drift *between the legs* for a tolerance to absorb. Anything
 * but equality is a projection difference, which is the only thing this file
 * exists to find, and a null-test floor would hide the small ones.
 *
 * Three things the live batch carries that the export's does not, and why none
 * of them disturbs that:
 *
 *   - `set-monitor-shadow` is a mode the *device* callback reads
 *     (`DeviceRenderer`, #3123). `render_offline_ops` never consults it — a
 *     bounce is not a monitor — so it maps and changes no rendered frame. The
 *     equality below is the proof of that, not the claim.
 *   - **Two** `set-transport` writes, because that is what a play gesture
 *     actually sends: the topology goes out *parked* (the loop region arrives
 *     with the maps a round trip later, and an engine already rolling would
 *     render that round trip), and a roll follows it. Together they restate the
 *     preamble `render_offline_ops` already pushes — playing, from frame 0 —
 *     and neither may cancel the mix. The first is a locate and leads its
 *     batch, so every strip's writes are queued after it; the second is not a
 *     locate at all, because the engine already stands where it wants it. Both
 *     halves of that law are measured directly by the last two cases here.
 *   - The batch shape: the export applies strips, routes and programme as three
 *     batches; the live producer sends a topology batch and a roll.
 *     `render_graph_offline` maps the accumulated command list either way, so
 *     what is compared is the command *sequence*, which is the thing under
 *     test — and the live sequence is compared in the order and the shape
 *     production emits it, not a convenient single batch.
 *
 * `contributesAudio` also differs on one strip — the export marks every
 * scheduled track true, the live producer marks a track with nothing to play
 * false. It cannot reach the comparison: the flag is read only by `map_device`
 * and stored in the mapping registry, never turned into an engine op
 * (`crates/sourdaw-native/src/commands/graph.rs`), and this fixture is
 * device-free. Its own derivation is spec'd in
 * `projectLiveGraphTopology.spec.ts`.
 *
 * ── Why the harness lives here and not in Rust ────────────────────────────
 *
 * The subject is two TypeScript producers. A Rust test would have to hand-write
 * the batches they emit, which is the very step that could be wrong, and would
 * then prove only that `daw-engine` renders two identical inputs identically —
 * something `offline.rs` already asserts. Driving the real producers and the
 * built addon in one process is what makes the comparison about them.
 *
 * ── What the fixture holds, and what it deliberately does not ─────────────
 *
 * Ordinary clips (one with user fades, one looping), a frozen track, a shaped
 * bus, a track→bus send, a bus→bus send, a bus routed into a track, and the two clips whose
 * fade endpoints fall outside their own sound — a clip slipped left of its
 * material, and a clip longer than its material.
 *
 * No devices: the fixtures hold no chains at all, because this suite's parity
 * question is about clip placement, not chain admission — a device here would
 * measure the same rule `stripCarriers.spec.ts` and `nativeMidiNoteSink`'s own
 * suite already pin. No automation lanes, and `automationMode: 'off'` — writes during
 * playback are a later slice, and the export's recorder would otherwise emit
 * `write-parameter` commands the live producer has no counterpart for. Master
 * gain is unity, because the export applies it after the render, outside the
 * projection under test.
 *
 * ── The frozen leg's oracle ───────────────────────────────────────────────
 *
 * `renderOfflineWithNativeEngine` never sees a frozen track — the engine
 * selection sends those to the Web Audio renderer — so it has no frozen branch
 * to compare against. The law under test is therefore stated directly: *a
 * frozen track plays its bake as an ordinary clip, anchored at the track's
 * earliest clip start, past the device chain.* The export leg is handed that
 * clip; the live leg is handed the frozen track. Equality is the law holding.
 *
 * ── Skip law ──────────────────────────────────────────────────────────────
 *
 * Needs the built addon and skips without it, under the same three guards
 * `renderOfflineNativeParity.spec.ts` carries: the probed path is anchored to
 * the crate, presence must mean loaded, and the skip is an observable result.
 */

import { Buffer as NodeBuffer } from 'node:buffer';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import { trackStore, type Track } from '#/modules/Arrangement/stores';

import { NATIVE_ADDON_FILE } from '../../../../../../electron/native';
import { setAudioDeviceRuntimeSink } from '../../../engine/audioDeviceRuntimeSink';
import { type AudioGraphCommand } from '../../../models/AudioGraphBackend';
import { withNativeTimelineMaterialTransport } from '../../../repositories/nativeGraph/__tests__/withNativeTimelineMaterialTransport';
import { createNativeLiveGraphBackend } from '../../../repositories/nativeGraph/createNativeLiveGraphBackend';
import { deinterleaveStereoPcm } from '../../../repositories/nativeGraph/deinterleaveStereoPcm';
import {
    type NativeGraphTransport,
    type NativeTimelineMaterialDescriptor,
} from '../../../repositories/nativeGraph/nativeGraphTransport';
import { nativeTimelineMaterialLeases } from '../../../repositories/nativeGraph/nativeTimelineMaterialLeases';
import { type NativeGraphAvailability } from '../../../repositories/nativeGraph/probeNativeGraphTransport';
import { serializeAudioGraphCommandBatch } from '../../../repositories/nativeGraph/serializeAudioGraphCommandBatch';
import {
    offlinePpqEndpointProjectorState,
    type OfflinePpqEndpointProjector,
    type OfflineTempoAtBeatResolver,
} from '../../../repositories/offlineScheduler/offlinePpqEndpointProjectorState';
import { audioBufferCache, clearRuntimeAudioBufferCache } from '../../../stores/audioBufferCache';
import { renderOfflineWithNativeEngine } from '../../offlineRender/renderOfflineWithNativeEngine';
import { primeNativeTimelineSamples } from '../primeNativeTimelineSamples';
import { projectLiveGraphProgramme } from '../projectLiveGraphProgramme';
import { projectLiveGraphTopology } from '../projectLiveGraphTopology';
import { readLiveGraphProgramme } from '../readLiveGraphProgramme';

const SAMPLE_RATE = 48_000;
const TEMPO = 120;
const SECONDS_PER_BEAT = 60 / TEMPO;
/** Long enough to hold every source plus its tail. */
const RENDER_BEATS = 8;
const RENDER_SECONDS = RENDER_BEATS * SECONDS_PER_BEAT;
const FRAME_COUNT = RENDER_SECONDS * SAMPLE_RATE;

// ── The clock, shared by both legs ────────────────────────────────────────

/** Flat tempo, rounded onto the sample grid exactly as production's is. */
const projectPpqEndpoints: OfflinePpqEndpointProjector = ({ startPpq, endPpq, sampleRate }) => {
    const startSamples = Math.round(startPpq * SECONDS_PER_BEAT * sampleRate);
    const endSamples = Math.round(endPpq * SECONDS_PER_BEAT * sampleRate);
    return {
        startSamples,
        endSamples,
        durationSamples: endSamples - startSamples,
        startSeconds: startSamples / sampleRate,
        endSeconds: endSamples / sampleRate,
        durationSeconds: (endSamples - startSamples) / sampleRate,
    };
};
const resolveTempoAtBeat: OfflineTempoAtBeatResolver = () => TEMPO;

// The desktop availability seam and lanes the export must not find.
const probeNativeGraphTransport = vi.hoisted(() => vi.fn<() => Promise<NativeGraphAvailability>>());

vi.mock('../../../repositories/nativeGraph/probeNativeGraphTransport', () => ({
    probeNativeGraphTransport,
}));

vi.mock('#/modules/Automation/stores', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Automation/stores')>();
    return { ...actual, automationStore: { value: { lanes: [] } } };
});

/**
 * What the export builds its answer in, and what the fixture's material is.
 * Structural, because jsdom has no `AudioBuffer`.
 */
class StubAudioBuffer implements AudioBuffer {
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

    copyFromChannel(destination: Float32Array, channel: number, start = 0): void {
        destination.set(this.getChannelData(channel).subarray(start, start + destination.length));
    }

    copyToChannel(source: Float32Array, channel: number): void {
        this.getChannelData(channel).set(source);
    }
}

/**
 * Material a null comparison can see: a slow sine, so adjacent frames differ
 * and a one-sample placement error is a nonzero residual rather than a run of
 * equal values that hides it. The two channels differ so a swapped pair shows.
 */
function createMaterial(seconds: number, hertz: number): AudioBuffer {
    const length = Math.round(seconds * SAMPLE_RATE);
    const buffer = new StubAudioBuffer({ length, numberOfChannels: 2, sampleRate: SAMPLE_RATE });
    const left = buffer.getChannelData(0);
    const right = buffer.getChannelData(1);
    for (let frame = 0; frame < length; frame++) {
        const value = Math.sin((2 * Math.PI * hertz * frame) / SAMPLE_RATE);
        left[frame] = value * 0.5;
        right[frame] = value * -0.35;
    }
    return buffer;
}

// ── The addon, loaded exactly as the export parity spec loads it ──────────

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
    renderGraphOffline: (batch: unknown, frames: number, sampleRate: number) => Promise<Uint8Array>;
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
    '..', // livePlayback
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
 * cannot load fails the file here, before any `runIf` turns that into a skip.
 * The constructor opens no audio device — the live engine starts lazily on the
 * first `apply_graph_commands`, which neither leg issues.
 */
const nativeHost: NativeHostAddon | undefined = nativeAddonPresent
    ? (() => {
          const requireAddon = createRequire(import.meta.url);
          const loaded = requireAddon(NATIVE_ADDON_PATH) as {
              SourdawNative: new (onEvent: (...args: unknown[]) => void) => NativeHostAddon;
          };
          return new loaded.SourdawNative(() => undefined);
      })()
    : undefined;

function requireNativeHost(): NativeHostAddon {
    if (!nativeHost) {
        throw new Error('a parity leg ran without the built addon — the skip law above is broken');
    }
    return nativeHost;
}

/** The in-process transport: the production commands, minus the wire. */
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
            return host.renderGraphOffline(input.batch, input.frames, input.sampleRate);
        },
        async beginGraphOffline(input) {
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
            throw new Error('a parity leg stages no levain bank (begin_levain_bank)');
        },
        async registerLevainSample() {
            throw new Error('a parity leg stages no levain bank (register_levain_sample)');
        },
        async commitLevainBank() {
            throw new Error('a parity leg stages no levain bank (commit_levain_bank)');
        },
        async releaseLevainBank() {
            throw new Error('a parity leg stages no levain bank (release_levain_bank)');
        },
        async applyGraphCommands() {
            throw new Error('a parity leg never touches the live engine (apply_graph_commands)');
        },
    };
}

// ── Fixture ───────────────────────────────────────────────────────────────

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
        // See the header: automation is a later slice, and `off` is what keeps
        // the export's recorder from emitting writes the live batch lacks.
        automationMode: 'off',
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

function audioClip(
    overrides: Partial<Track['clips'][number]> & { id: string; trackId: string }
): Track['clips'][number] {
    return {
        name: overrides.id,
        startBeat: 0,
        endBeat: 2,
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

const BAKE_SECONDS = 1.5;
/** Where the frozen track's earliest clip sits, and therefore where its bake does. */
const BAKE_START_BEAT = 1;

/**
 * The frozen track, as each leg is handed it.
 *
 * `live` is the project's own truth. `export` is the same track with the law
 * under test written out: the bake as an ordinary clip at the track's earliest
 * clip start, running exactly as long as it was baked, past the (absent)
 * chain. Everything else about the strip — id, name, fader, pan, output — is
 * identical, so the bake is the only thing the comparison can be measuring.
 */
function frozenTrack(leg: 'live' | 'export'): Track {
    const shared = { id: 'track-frozen', name: 'Frozen', gain: 0.65, pan: -12 } as const;
    if (leg === 'live') {
        return createTrack({
            ...shared,
            frozen: true,
            freezeState: { status: 'frozen', freezeId: 'freeze-1', frozenBufferId: 'bake-1' },
            clips: [
                audioClip({
                    id: 'clip-frozen-source',
                    trackId: 'track-frozen',
                    startBeat: BAKE_START_BEAT,
                    endBeat: 5,
                    audioBufferId: 'mat-a',
                }),
            ],
        });
    }
    return createTrack({
        ...shared,
        clips: [
            audioClip({
                id: 'clip-frozen-bake',
                trackId: 'track-frozen',
                startBeat: BAKE_START_BEAT,
                endBeat: BAKE_START_BEAT + BAKE_SECONDS / SECONDS_PER_BEAT,
                audioBufferId: 'bake-1',
            }),
        ],
    });
}

/**
 * Every strip both legs build, in project order.
 *
 * - **track-a** — a clip with user fades and a clip gain, plus a pre-fader send
 *   into the shaped bus.
 * - **track-b** — a looping clip whose loop length is shorter than its
 *   material, routed into the bus rather than to master.
 * - **bus-1** — panned and faded: the shaped bus, with a post-fader send into
 *   bus-2.
 * - **bus-2** — panned the other way, fed only by bus-1's send: a bus-sourced
 *   send both producers emit (#5067).
 * - **track-c** — what the bus is routed into, which is bus→track routing, and
 *   which carries no clips of its own.
 * - **track-frozen** — see {@link frozenTrack}.
 * - **track-slipped** — the two clips whose fade endpoints fall outside their
 *   own sound: one slipped left of its material with a fade-in, one longer than
 *   its material with a fade-out. Both are ordinary edits, both used to be
 *   refused by name, and both producers now clamp them the same way
 *   (`projectNativeClipFade`) — which is only worth anything if the two
 *   renders still agree, so they are in the fixture rather than in a unit
 *   assertion alone.
 */
function fixtureTracks(leg: 'live' | 'export', extraTracks: readonly Track[] = []): Track[] {
    return [
        createTrack({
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
        }),
        createTrack({
            id: 'track-b',
            name: 'Keeper B',
            gain: 0.55,
            pan: 10,
            outputId: 'bus-1',
            clips: [
                audioClip({
                    id: 'clip-b',
                    trackId: 'track-b',
                    startBeat: 1,
                    endBeat: 5,
                    gain: 0.35,
                    loopEnabled: true,
                    loopLength: 2,
                    audioBufferId: 'mat-b',
                }),
            ],
        }),
        createTrack({
            id: 'bus-1',
            name: 'Shaped Bus',
            kind: 'bus',
            gain: 0.9,
            pan: 34,
            outputId: 'track-c',
            sends: [{ busId: 'bus-2', level: 0.45, preFader: false }] as Track['sends'],
        }),
        createTrack({ id: 'bus-2', name: 'Parallel Bus', kind: 'bus', gain: 0.85, pan: -25 }),
        createTrack({ id: 'track-c', name: 'Bus Return', gain: 0.8, pan: 0 }),
        frozenTrack(leg),
        createTrack({
            id: 'track-slipped',
            name: 'Slipped',
            gain: 0.6,
            pan: 22,
            clips: [
                // Slipped left of its own material: the sound starts one beat
                // late and the fade-in the arrangement drew is over before it.
                audioClip({
                    id: 'clip-slipped',
                    trackId: 'track-slipped',
                    startBeat: 0.5,
                    endBeat: 3,
                    fadeInBeats: 0.5,
                    audioOffsetBeats: -1,
                    audioBufferId: 'mat-b',
                }),
                // Longer than its material: the sound stops early and the
                // fade-out the arrangement drew begins after it.
                audioClip({
                    id: 'clip-truncated',
                    trackId: 'track-slipped',
                    startBeat: 4,
                    endBeat: 8,
                    fadeOutBeats: 1,
                    audioBufferId: 'mat-b',
                }),
            ],
        }),
        ...extraTracks,
    ];
}

/**
 * A track carrying a loop whose expansion needs more native clip slots than a
 * strip has, and an ordinary neighbour on the same strip.
 *
 * Eight beats at a 1/256-beat loop length is 2048 iterations against the
 * strip's 1024 slots, and the engine's answer to the 1025th `schedule-clip` is
 * to refuse the whole batch. Both producers must leave the loop out and keep
 * the neighbour, and the two renders must still agree — a ceiling honoured on
 * one leg only is a bounce that is not the mix the engineer monitored.
 */
function slotOverflowTrack(): Track {
    return createTrack({
        id: 'track-overflow',
        name: 'Overflow',
        gain: 0.5,
        pan: -6,
        clips: [
            audioClip({
                id: 'clip-overflow',
                trackId: 'track-overflow',
                startBeat: 0,
                endBeat: 8,
                loopEnabled: true,
                loopLength: 1 / 256,
                audioBufferId: 'mat-b',
            }),
            audioClip({
                id: 'clip-neighbour',
                trackId: 'track-overflow',
                startBeat: 1,
                endBeat: 3,
                audioBufferId: 'mat-a',
            }),
        ],
    });
}

/**
 * A track carrying one clip at a non-unity `playbackRate` (#3068): varispeed,
 * not stretch (`crates/daw-engine/src/timeline.rs`, `ClipPlayback` doc). The
 * clip is two beats (1.0 s) at 120 bpm, reading `mat-a` (2 s) at 1.5x — 1.5 s
 * of material, leaving 0.5 s of margin. The rate must stay below 2.0 for this
 * fixture to remain a pure rate-parity case: at or past 2.0 the read reaches
 * the end of `mat-a` and the fixture would measure material exhaustion
 * instead.
 *
 * `unity` swaps the rate back to 1 with everything else held fixed, so a
 * render of this track can be compared against its own unstretched twin: a
 * native leg that silently rounded the rate to 1 would still null against the
 * live leg (both wrong the same way) but would stop differing from `unity`.
 */
function stretchedTrack(input: { unity: boolean }): Track {
    return createTrack({
        id: 'track-stretched',
        name: 'Stretched',
        gain: 0.75,
        pan: 8,
        clips: [
            audioClip({
                id: 'clip-stretched',
                trackId: 'track-stretched',
                startBeat: 0,
                endBeat: 2,
                gain: 0.9,
                audioBufferId: 'mat-a',
                stretchMode: input.unity ? 'off' : 'repitch',
                stretchRatio: 1.5,
            }),
        ],
    });
}

/** The tracks whose programme reaches the mix — the export's own vocabulary. */
function scheduledOf(tracks: readonly Track[]): Track[] {
    return tracks.filter((track) => track.kind !== 'bus');
}

// ── The two legs ──────────────────────────────────────────────────────────

async function renderExportLeg(options?: {
    extraTracks?: readonly Track[];
    /** Collects warnings instead of failing on them, for a case that expects one. */
    onWarning?: (message: string) => void;
}): Promise<Float32Array[]> {
    const transport = inProcessNativeTransport(requireNativeHost());
    const renderableTracks = fixtureTracks('export', options?.extraTracks);
    const scheduledTracks = scheduledOf(renderableTracks);
    const result = await renderOfflineWithNativeEngine({
        transport,
        sampleRate: SAMPLE_RATE,
        frameCount: FRAME_COUNT,
        durationSeconds: RENDER_SECONDS,
        regionEndSeconds: RENDER_SECONDS,
        masterGainValue: 1,
        defaultTempo: TEMPO,
        changes: [],
        projectPpqEndpoints,
        resolveTempoAtBeat,
        renderableTracks,
        scheduledTracks,
        contributingTrackIds: new Set(scheduledTracks.map((track) => track.id)),
        soloGatedByTrackId: new Map(),
        vcaMultiplierByTrackId: new Map(),
        onWarning:
            options?.onWarning ??
            ((message) => {
                throw new Error(`the export leg degraded instead of rendering: ${message}`);
            }),
    });
    if (result.outcome !== 'rendered') {
        throw new Error(`the export leg declined: ${result.reason}`);
    }
    return [result.buffer.getChannelData(0), result.buffer.getChannelData(1)];
}

/**
 * The topology batch, exactly as `startNativeLiveGraphSession` builds it:
 * **parked**, because the loop region arrives with the maps a round trip later
 * and an engine already rolling would render that round trip.
 */
function projectLiveTopologyBatch(extraTracks: readonly Track[] = []): readonly AudioGraphCommand[] {
    const stripTracks = fixtureTracks('live', extraTracks);
    return projectLiveGraphTopology({
        stripTracks,
        projectTracks: stripTracks,
        soloGatedTrackIds: new Set(),
        vcaMultiplierByTrackId: new Map(),
        // The parity fixtures carry no externally hosted plugin, so no engine
        // attachment could change a strip in this batch.
        attachedInstanceIds: new Set(),
        transport: { playing: false, positionSeconds: 0 },
        monitor: 'shadowed',
        // Unity: the export leg this render is compared against applies the
        // project's own master level, so any other reading here would be a
        // difference in the mix rather than in the programme under test.
        masterGain: 1,
        // No fixture track monitors live input, so the carrier law leaves every
        // one of them to be judged on its chain and its routing alone.
        inputMonitoredTrackIds: new Set(),
        programme: projectLiveGraphProgramme({
            stripTracks,
            attachedInstanceIds: new Set(),
            sampleRate: SAMPLE_RATE,
            defaultTempo: TEMPO,
            changes: [],
            projectPpqEndpoints,
            resolveTempoAtBeat,
            readBuffer: (bufferId) => audioBufferCache.get(bufferId),
            compensationDelaySeconds: () => 0,
            loopRegion: null,
        }),
    });
}

/**
 * The whole sequence one play gesture sends, in the order it sends it.
 *
 * Three batches leave `startNativeLiveGraphSession`: the parked topology, the
 * transport maps, and the roll. The maps are not graph commands — they are
 * their own native call — so what a graph render sees is the first and the
 * third, concatenated. That is not a simplification of the production path but
 * the very shape of it: `update_graph` drains the whole ring at a block
 * boundary, so on the common fast path all three land before the first block is
 * rendered and the roll's ops sit directly behind the topology's.
 *
 * `locate` is a parameter because the difference between the two answers is
 * the defect this file caught: a roll that locates seeks to frame 0 and cancels
 * every fader, pan and send level the topology queued there.
 */
function projectLiveSessionCommands(options?: {
    rollLocates?: boolean;
    extraTracks?: readonly Track[];
}): readonly AudioGraphCommand[] {
    return [
        ...projectLiveTopologyBatch(options?.extraTracks),
        {
            kind: 'set-transport',
            playing: true,
            positionSeconds: 0,
            ...(options?.rollLocates === true ? {} : { locate: false }),
        },
    ];
}

async function renderLiveLeg(commands: readonly AudioGraphCommand[]): Promise<Float32Array[]> {
    const transport = inProcessNativeTransport(requireNativeHost());
    const material = nativeTimelineMaterialLeases.createConsumer(transport, undefined, 'live');
    const claim = await material.run(() => material.prepare(commands));
    await material.accept(claim);
    // Straight at the transport, not through `createNativeOfflineGraphBackend`:
    // that backend refuses `set-monitor-shadow` by name, and dropping the
    // command would render something other than the batch under test.
    const bytes = await transport.renderGraphOffline({
        batch: serializeAudioGraphCommandBatch({ schemaVersion: 1, commands }, claim),
        frames: FRAME_COUNT,
        sampleRate: SAMPLE_RATE,
    });
    material.dispose();
    const { left, right } = deinterleaveStereoPcm({ bytes, frames: FRAME_COUNT });
    return [left, right];
}

function peak(channel: Float32Array): number {
    let highest = 0;
    for (const sample of channel) {
        highest = Math.max(highest, Math.abs(sample));
    }
    return highest;
}

/** The first frame at which the two renders differ, or `-1`. */
function firstDifference(left: readonly Float32Array[], right: readonly Float32Array[]): number {
    for (let channel = 0; channel < left.length; channel++) {
        const a = left[channel]!;
        const b = right[channel]!;
        for (let frame = 0; frame < a.length; frame++) {
            if (a[frame] !== b[frame]) {
                return frame;
            }
        }
    }
    return -1;
}

describe('live and export projections render one project the same way (#3068)', () => {
    beforeEach(async () => {
        setAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
        vi.stubGlobal('AudioBuffer', StubAudioBuffer);
        // Retire the previous actual native generation before creating this
        // case's privately owned fixture material.
        await nativeTimelineMaterialLeases.retire();
        const buffers: [string, AudioBuffer][] = [
            ['mat-a', createMaterial(2, 220)],
            ['mat-b', createMaterial(1.25, 330)],
            ['bake-1', createMaterial(BAKE_SECONDS, 110)],
        ];
        for (const [id, buffer] of buffers) {
            audioBufferCache.set(id, buffer);
        }
    });

    afterEach(() => {
        vi.unstubAllGlobals();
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
        'skips the parity legs observably: no built addon at crates/sourdaw-native/sourdaw-native.node',
        () => {
            expect(nativeAddonPresent).toBe(false);
        }
    );

    it('carries the frozen track’s bake, and none of the clips it was baked from', () => {
        const scheduled = projectLiveSessionCommands().flatMap((command) =>
            command.kind === 'schedule-clip' && command.playback.trackId === 'track-frozen' ? [command.playback] : []
        );

        expect(scheduled).toHaveLength(1);
        expect(scheduled[0]?.source.sourceId).toBe('bake-1');
        expect(scheduled[0]?.startTime).toBe(BAKE_START_BEAT * SECONDS_PER_BEAT);
        expect(scheduled[0]?.durationSeconds).toBe(BAKE_SECONDS);
    });

    it.runIf(nativeAddonPresent)(
        'renders both projections of one project bit for bit identically',
        async () => {
            const commands = projectLiveSessionCommands();
            const [exportLeft, exportRight] = await renderExportLeg();
            const [liveLeft, liveRight] = await renderLiveLeg(commands);

            // A silent comparison proves nothing: the fixture has to be audible
            // before equality means the projections agree (ADR 0015 rule 4).
            expect(peak(exportLeft!)).toBeGreaterThan(0.01);
            expect(peak(exportRight!)).toBeGreaterThan(0.01);
            expect(firstDifference([exportLeft!, exportRight!], [liveLeft!, liveRight!])).toBe(-1);
        },
        30_000
    );

    it.runIf(nativeAddonPresent)(
        'drops a clip past the strip’s native clip slots on both legs, and still renders them alike',
        async () => {
            const extraTracks = [slotOverflowTrack()];
            const exportWarnings: string[] = [];
            const [exportLeft, exportRight] = await renderExportLeg({
                extraTracks,
                onWarning: (message) => exportWarnings.push(message),
            });
            const [liveLeft, liveRight] = await renderLiveLeg(projectLiveSessionCommands({ extraTracks }));

            expect(peak(exportLeft!)).toBeGreaterThan(0.01);
            expect(peak(exportRight!)).toBeGreaterThan(0.01);
            expect(firstDifference([exportLeft!, exportRight!], [liveLeft!, liveRight!])).toBe(-1);

            // And they agree by both leaving the loop out while both keep its
            // neighbour — not by both silencing a track the arrangement asks
            // for, which would satisfy the equality just as well.
            expect(exportWarnings).toEqual([expect.stringContaining('clip-overflow')]);
            const liveSources = projectLiveSessionCommands({ extraTracks }).flatMap((command) =>
                command.kind === 'schedule-clip' && command.playback.trackId === 'track-overflow'
                    ? [command.playback.source.sourceId]
                    : []
            );
            expect(liveSources).toEqual(['mat-a']);
        },
        30_000
    );

    it.runIf(nativeAddonPresent)(
        'renders a stretched clip identically on both legs, and differently from its unstretched twin (#3068)',
        async () => {
            const extraTracks = [stretchedTrack({ unity: false })];
            const [exportLeft, exportRight] = await renderExportLeg({ extraTracks });
            const [liveLeft, liveRight] = await renderLiveLeg(projectLiveSessionCommands({ extraTracks }));

            // Audible before equality means anything (ADR 0015 rule 4), and
            // equality between the two projections of the stretched fixture.
            expect(peak(exportLeft!)).toBeGreaterThan(0.01);
            expect(peak(exportRight!)).toBeGreaterThan(0.01);
            expect(firstDifference([exportLeft!, exportRight!], [liveLeft!, liveRight!])).toBe(-1);

            // And the rate itself is what is being heard: a native leg that
            // silently dropped `playbackRate` to unity would still null against
            // the (equally wrong) live leg above, but would stop differing from
            // its own unstretched twin.
            const unityTracks = [stretchedTrack({ unity: true })];
            const [unityLeft, unityRight] = await renderExportLeg({ extraTracks: unityTracks });
            expect(firstDifference([exportLeft!, exportRight!], [unityLeft!, unityRight!])).not.toBe(-1);
        },
        30_000
    );

    it.runIf(nativeAddonPresent)(
        'loses the mix when the topology’s transport is emitted after the strips, which is why it is emitted first',
        async () => {
            // The producer's ordering law *within* the topology batch, measured
            // rather than asserted about the command list. `set-transport` maps
            // to a `SeekFrames`, and a seek cancels every mixer write stamped at
            // or past its frame — so a transport that follows the strips drops
            // the fader, pan and send levels they just stated. Moving it back to
            // last must therefore change the render; if it does not, the
            // ordering the producer documents has stopped meaning anything.
            //
            // The roll stays where production puts it, at the end. Without it
            // nothing here renders at all: the topology batch goes out parked,
            // and a parked transport advances no playhead, so both sides would
            // be silence and the comparison would pass on nothing.
            const topology = projectLiveTopologyBatch();
            const roll = projectLiveSessionCommands().slice(topology.length);
            const ordered = await renderLiveLeg([...topology, ...roll]);
            const transportLast = await renderLiveLeg([
                ...topology.filter((command) => command.kind !== 'set-transport'),
                ...topology.filter((command) => command.kind === 'set-transport'),
                ...roll,
            ]);

            expect(firstDifference(ordered, transportLast)).not.toBe(-1);
        },
        30_000
    );

    it.runIf(nativeAddonPresent)(
        'loses the mix when the roll that follows the topology locates, which is why it does not',
        async () => {
            // The same law one batch later, and the reason the in-batch
            // ordering above is not enough. `rollNativeTransport` sends a
            // second `set-transport` after the topology and the maps; all three
            // normally drain into one `update_graph` before the first block, so
            // a roll that located would seek to frame 0 and cancel every fader,
            // pan and send level the topology queued there — the same wipe, one
            // batch later. `locate: false` is what stops it, and this is the
            // measurement that says so: the render must change when the roll is
            // allowed to locate.
            const rolled = await renderLiveLeg(projectLiveSessionCommands());
            const relocating = await renderLiveLeg(projectLiveSessionCommands({ rollLocates: true }));

            expect(firstDifference(rolled, relocating)).not.toBe(-1);
        },
        30_000
    );
});

const LONG_TAKE_ID = 'long-take';
const MAX_WINDOW_FRAMES = 64;
const LONG_TAKE_CASES = [
    { frames: 28_799_999, sourceRate: 48_000, channels: 1 },
    { frames: 28_800_000, sourceRate: 48_000, channels: 2 },
    { frames: 28_800_001, sourceRate: 48_000, channels: 1 },
    { frames: 28_799_999, sourceRate: 96_000, channels: 2 },
    { frames: 28_800_000, sourceRate: 96_000, channels: 1 },
    { frames: 28_800_001, sourceRate: 96_000, channels: 2 },
] as const;

function takeMarker(channel: number, frame: number): number {
    const step = (frame % 127) / 512;
    return channel === 0 ? 0.125 + step : -0.5 + step;
}

function makeVirtualTake({ frames, sourceRate, channels }: (typeof LONG_TAKE_CASES)[number]) {
    const reads: { start: number; end: number; channel: number }[] = [];
    let publishing = false;
    const buffer: AudioBuffer = {
        length: frames,
        sampleRate: sourceRate,
        numberOfChannels: channels,
        duration: frames / sourceRate,
        getChannelData() {
            // The cache makes its own persistence snapshot at publication. Its
            // storage payload is outside the native transfer tested here.
            if (publishing) {
                return new Float32Array(1);
            }
            throw new Error('native preparation read the whole virtual take');
        },
        copyFromChannel(destination, channel, start = 0) {
            const end = start + destination.length;
            if (destination.length > MAX_WINDOW_FRAMES || end > frames) {
                throw new Error('native preparation read outside a bounded source interval');
            }
            reads.push({ start, end, channel });
            for (let offset = 0; offset < destination.length; offset++) {
                destination[offset] = takeMarker(channel, start + offset);
            }
        },
        copyToChannel() {
            throw new Error('the playback fixture must not write PCM');
        },
    };
    function publish() {
        publishing = true;
        try {
            audioBufferCache.set(LONG_TAKE_ID, buffer);
        } finally {
            publishing = false;
        }
    }
    return { buffer, reads, publish };
}

function longTakeTrack(buffer: AudioBuffer, playbackRate = 1): Track {
    const start = 137;
    const nearEnd = buffer.length - (8 * buffer.sampleRate * playbackRate) / SAMPLE_RATE;
    const lengthBeats = 8 / SAMPLE_RATE / SECONDS_PER_BEAT;
    const makeRegion = (id: string, at: number, offset: number): Track['clips'][number] => {
        const clip = audioClip({
            id,
            trackId: 'long-strip',
            startBeat: at,
            endBeat: at + lengthBeats,
            audioOffsetBeats: offset / buffer.sampleRate / SECONDS_PER_BEAT,
            audioBufferId: LONG_TAKE_ID,
        });
        if (playbackRate === 1) {
            return clip;
        }
        return { ...clip, stretchMode: 'repitch', stretchRatio: playbackRate };
    };
    return createTrack({
        id: 'long-strip',
        gain: 0.5,
        clips: [makeRegion('trim', 0, start), makeRegion('repeat', 1, start), makeRegion('tail', 2, nearEnd)],
    });
}

function projectTakeCommands(
    stripTracks: readonly Track[],
    positionSeconds = 0,
    programme?: Pick<Parameters<typeof readLiveGraphProgramme>[0], 'loopRegion' | 'compensationDelaysByStripId'>
): readonly AudioGraphCommand[] {
    return projectLiveGraphTopology({
        stripTracks,
        projectTracks: stripTracks,
        soloGatedTrackIds: new Set(),
        vcaMultiplierByTrackId: new Map(),
        attachedInstanceIds: new Set(),
        inputMonitoredTrackIds: new Set(),
        transport: { playing: true, positionSeconds },
        monitor: 'shadowed',
        masterGain: 1,
        programme: readLiveGraphProgramme({
            stripTracks,
            attachedInstanceIds: new Set(),
            sampleRate: SAMPLE_RATE,
            ...programme,
        }),
    });
}

function boundedTransport(maxFrames = MAX_WINDOW_FRAMES) {
    const applyGraphCommands = vi.fn<NativeGraphTransport['applyGraphCommands']>().mockResolvedValue({
        acceptance: 'accepted',
        application: 'applied',
        runtimeRevision: 1,
        reports: [],
    });
    const native = withNativeTimelineMaterialTransport({
        applyGraphCommands,
        registerTimelineSample: vi.fn(),
        beginLevainBank: vi.fn(),
        registerLevainSample: vi.fn(),
        commitLevainBank: vi.fn(),
        releaseLevainBank: vi.fn(),
        renderGraphOffline: vi.fn(),
        beginGraphOffline: vi.fn(),
        nextGraphOfflineSection: vi.fn(),
        mapGraphBatch: vi.fn(),
    });
    const descriptors: NativeTimelineMaterialDescriptor[][] = [];
    const transport = {
        ...native,
        timelineSampleLifecycle: vi.fn<NonNullable<NativeGraphTransport['timelineSampleLifecycle']>>(
            async (request) => {
                if (request.action === 'prepare') {
                    descriptors.push([...request.materials]);
                    for (const { frames } of request.materials) {
                        if (frames > maxFrames) {
                            throw new Error(`native prepare requested ${String(frames)} frames for a short region`);
                        }
                    }
                }
                return native.timelineSampleLifecycle?.(request);
            }
        ),
        registerTimelineMaterial: vi.fn<NonNullable<NativeGraphTransport['registerTimelineMaterial']>>(async (input) =>
            native.registerTimelineMaterial?.(input)
        ),
    };
    return { transport, descriptors, applyGraphCommands };
}

function pauseOperation() {
    const reached = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    return {
        reached: reached.promise,
        release: () => resume.resolve(),
        async hold() {
            reached.resolve();
            await resume.promise;
        },
    };
}

function setLongTakeTrack(track: Track): void {
    trackStore.set({ tracks: [track], selectedTrackId: null, ghostClips: [] });
}

function scheduledClips(commands: readonly AudioGraphCommand[]) {
    return commands.filter((command) => command.kind === 'schedule-clip');
}

function disjointTrimOffsetSeconds(index: number): number {
    return (17 + 32 * index) / SAMPLE_RATE;
}

function disjointTrimTracks(sourceId: string, clipCount: number): Track[] {
    const clipsPerStrip = 1_024;
    return Array.from({ length: Math.ceil(clipCount / clipsPerStrip) }, (_, strip) => {
        const id = `${sourceId}-strip-${String(strip)}`;
        const first = strip * clipsPerStrip;
        const clips = Array.from({ length: Math.min(clipsPerStrip, clipCount - first) }, (_, local) => {
            const timelineFrame = local * 16;
            const index = first + local;
            return audioClip({
                id: `${sourceId}-clip-${String(index)}`,
                trackId: id,
                startBeat: timelineFrame / SAMPLE_RATE / SECONDS_PER_BEAT,
                endBeat: (timelineFrame + 8) / SAMPLE_RATE / SECONDS_PER_BEAT,
                audioOffsetBeats: disjointTrimOffsetSeconds(index) / SECONDS_PER_BEAT,
                audioBufferId: sourceId,
            });
        });
        return createTrack({ id, clips });
    });
}

describe('trimmed regions of a long decoded take', () => {
    beforeEach(async () => {
        await nativeTimelineMaterialLeases.retire();
        offlinePpqEndpointProjectorState.project = projectPpqEndpoints;
        offlinePpqEndpointProjectorState.resolveTempoAtBeat = resolveTempoAtBeat;
    });

    afterEach(async () => {
        await nativeTimelineMaterialLeases.retire();
        offlinePpqEndpointProjectorState.project = null;
        offlinePpqEndpointProjectorState.resolveTempoAtBeat = null;
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        clearRuntimeAudioBufferCache();
    });

    it.runIf(nativeAddonPresent).each(['prime then initial apply', 'unprimed initial apply'])(
        'admits a whole-playable take with 8,193 disjoint trims on %s',
        async (route) => {
            const frames = 270_000;
            const clipCount = 8_193;
            const sourceId = 'wide-take';
            const buffer = new StubAudioBuffer({ length: frames, numberOfChannels: 1, sampleRate: SAMPLE_RATE });
            buffer.getChannelData(0).fill(0.25);
            audioBufferCache.set(sourceId, buffer);
            const readWhole = vi.spyOn(buffer, 'getChannelData');
            const readWindow = vi.spyOn(buffer, 'copyFromChannel');
            const tracks = disjointTrimTracks(sourceId, clipCount);
            trackStore.set({ tracks, selectedTrackId: null, ghostClips: [] });
            const commands = projectTakeCommands(tracks);
            expect(scheduledClips(commands)).toHaveLength(clipCount);

            const native = inProcessNativeTransport(requireNativeHost());
            const preparations: NativeTimelineMaterialDescriptor[][] = [];
            const readsAtPrepare: number[] = [];
            const transport = {
                ...native,
                timelineSampleLifecycle: vi.fn<NonNullable<NativeGraphTransport['timelineSampleLifecycle']>>(
                    async (request) => {
                        if (request.action === 'prepare') {
                            preparations.push([...request.materials]);
                            readsAtPrepare.push(readWhole.mock.calls.length + readWindow.mock.calls.length);
                        }
                        return native.timelineSampleLifecycle!(request);
                    }
                ),
                registerTimelineMaterial: vi.fn(native.registerTimelineMaterial),
                applyGraphCommands: vi.fn<NativeGraphTransport['applyGraphCommands']>().mockResolvedValue({
                    acceptance: 'accepted',
                    application: 'applied',
                    runtimeRevision: 1,
                    reports: [],
                }),
            };
            const primed = route === 'prime then initial apply';
            probeNativeGraphTransport.mockResolvedValue({ available: true, transport });
            const primeResult = primed ? await primeNativeTimelineSamples({ sampleRate: SAMPLE_RATE }) : undefined;
            expect(preparations.map((rows) => rows.length)).toEqual(primed ? [1] : []);
            expect(primeResult).toEqual(primed ? { outcome: 'primed', sampleIds: [sourceId] } : undefined);

            const backend = createNativeLiveGraphBackend({ transport });
            const applied = await backend.apply({ schemaVersion: 1, replaceTopology: true, commands });
            expect(preparations.map((rows) => rows.length)).toEqual(primed ? [1, 1] : [1]);
            expect(applied).toMatchObject({ acceptance: 'accepted', application: 'applied' });
            const [whole] = preparations[0]!;
            expect(whole).toMatchObject({ sourceId, frames, channels: 1, sampleRate: SAMPLE_RATE });
            expect(whole?.version).toMatch(/^publication-\d+$/u);
            expect(preparations.at(-1)).toEqual([whole]);
            expect(readsAtPrepare).toEqual(primed ? [0, 1] : [0]);
            expect(readWhole).toHaveBeenCalledOnce();
            expect(readWindow).not.toHaveBeenCalled();
            expect(transport.registerTimelineMaterial).toHaveBeenCalledOnce();
            expect(transport.registerTimelineMaterial.mock.calls[0]?.[0].pcm.byteLength).toBe(frames * 4);

            const batch = transport.applyGraphCommands.mock.calls[0]?.[0].batch;
            const placed = batch?.commands.flatMap((command) =>
                command.kind === 'schedule-clip' ? [command.playback] : []
            );
            expect(placed?.map(({ source }) => source.materialVersion)).toEqual(
                Array.from({ length: clipCount }, () => whole?.version)
            );
            expect(placed?.map(({ sourceOffsetSeconds }) => sourceOffsetSeconds)).toEqual(
                scheduledClips(commands).map(({ playback }) => playback.sourceOffsetSeconds)
            );
            expect(placed?.at(-1)?.sourceOffsetSeconds).toBeCloseTo(disjointTrimOffsetSeconds(clipCount - 1), 12);
            backend.dispose();
        }
    );

    it.runIf(nativeAddonPresent)('keeps an over-ceiling source windowed at descriptor capacity', async () => {
        const take = makeVirtualTake(LONG_TAKE_CASES[2]);
        take.publish();
        const sourceId = 'short-take';
        const buffer = new StubAudioBuffer({ length: 128, numberOfChannels: 1, sampleRate: SAMPLE_RATE });
        audioBufferCache.set(sourceId, buffer);
        // The long parent has most of the rows but cannot fit one descriptor.
        // Its 8,191 trims and the three eligible trims fit only when the latter
        // are packed as one whole-source descriptor.
        const commands = projectTakeCommands([
            ...disjointTrimTracks(LONG_TAKE_ID, 8_191),
            ...disjointTrimTracks(sourceId, 3),
        ]);
        expect(scheduledClips(commands)).toHaveLength(8_194);

        const native = inProcessNativeTransport(requireNativeHost());
        let materials: readonly NativeTimelineMaterialDescriptor[] = [];
        const readsAtPrepare: number[] = [];
        const stopAfterPrepare = 'fixture stops before native PCM uploads';
        const transport = {
            ...native,
            timelineSampleLifecycle: vi.fn<NonNullable<NativeGraphTransport['timelineSampleLifecycle']>>(
                async (request) => {
                    if (request.action === 'prepare') {
                        materials = request.materials;
                        readsAtPrepare.push(take.reads.length);
                    }
                    return native.timelineSampleLifecycle!(request);
                }
            ),
            registerTimelineMaterial: vi.fn<NonNullable<NativeGraphTransport['registerTimelineMaterial']>>(async () => {
                throw new Error(stopAfterPrepare);
            }),
        };
        const backend = createNativeLiveGraphBackend({ transport });
        await expect(backend.apply({ schemaVersion: 1, replaceTopology: true, commands })).resolves.toMatchObject({
            acceptance: 'rejected',
            reason: expect.stringContaining(stopAfterPrepare),
        });

        expect(readsAtPrepare).toEqual([0]);
        const longRows = materials.filter((row) => row.sourceId === LONG_TAKE_ID);
        expect(longRows).toHaveLength(8_191);
        expect(longRows.every(({ frames }) => frames === 10)).toBe(true);
        expect(materials.filter((row) => row.sourceId === sourceId)).toEqual([
            expect.objectContaining({ version: expect.stringMatching(/^publication-\d+$/u), frames: 128 }),
        ]);
        expect(transport.registerTimelineMaterial).toHaveBeenCalledOnce();
        expect(transport.timelineSampleLifecycle).toHaveBeenCalledWith({
            action: 'release',
            lease: expect.any(String),
        });
        backend.dispose();
    });

    it.each(['prime then initial apply', 'unprimed initial apply'])(
        'plans descriptor pressure at the bridge without the native addon on %s',
        async (route) => {
            const wideSourceId = 'wide-take';
            const shortSourceId = 'short-take';
            const wideFrames = 270_000;
            const wideTrimCount = 8_193;
            const wide = new StubAudioBuffer({ length: wideFrames, numberOfChannels: 1, sampleRate: SAMPLE_RATE });
            const short = new StubAudioBuffer({ length: 128, numberOfChannels: 1, sampleRate: SAMPLE_RATE });
            audioBufferCache.set(wideSourceId, wide);
            audioBufferCache.set(shortSourceId, short);
            const long = makeVirtualTake(LONG_TAKE_CASES[2]);
            long.publish();

            // One whole source frees the required rows. The other eligible
            // source saves fewer rows and the over-ceiling source stays windowed.
            const tracks = [
                ...disjointTrimTracks(wideSourceId, wideTrimCount),
                ...disjointTrimTracks(shortSourceId, 2),
                ...disjointTrimTracks(LONG_TAKE_ID, 2),
            ];
            trackStore.set({ tracks, selectedTrackId: null, ghostClips: [] });
            const commands = projectTakeCommands(tracks);
            expect(scheduledClips(commands)).toHaveLength(wideTrimCount + 4);

            const { transport, descriptors, applyGraphCommands } = boundedTransport(wideFrames);
            const primed = route === 'prime then initial apply';
            probeNativeGraphTransport.mockResolvedValue({ available: true, transport });
            const primeResult = primed ? await primeNativeTimelineSamples({ sampleRate: SAMPLE_RATE }) : undefined;
            const primedIds = primeResult?.outcome === 'primed' ? primeResult.sampleIds.toSorted() : undefined;
            expect(primedIds).toEqual(primed ? [LONG_TAKE_ID, shortSourceId, wideSourceId] : undefined);
            expect(descriptors.map((rows) => rows.length)).toEqual(primed ? [5] : []);

            const backend = createNativeLiveGraphBackend({ transport });
            await expect(backend.apply({ schemaVersion: 1, replaceTopology: true, commands })).resolves.toMatchObject({
                acceptance: 'accepted',
                application: 'applied',
            });
            const prepared = descriptors.at(-1) ?? [];
            const whole = prepared.find(({ sourceId }) => sourceId === wideSourceId);
            expect(whole).toMatchObject({
                sourceId: wideSourceId,
                version: expect.stringMatching(/^publication-\d+$/u),
                frames: wideFrames,
                sampleRate: SAMPLE_RATE,
                channels: 1,
            });
            expect(prepared.filter(({ sourceId }) => sourceId === shortSourceId).map(({ frames }) => frames)).toEqual([
                10, 10,
            ]);
            expect(prepared.filter(({ sourceId }) => sourceId === LONG_TAKE_ID).map(({ frames }) => frames)).toEqual([
                10, 10,
            ]);
            expect(prepared).toHaveLength(5);
            expect(descriptors).toHaveLength(primed ? 2 : 1);
            expect(descriptors[0]).toEqual(expect.arrayContaining(prepared));
            expect(long.reads).toEqual([
                { channel: 0, start: 17, end: 27 },
                { channel: 0, start: 49, end: 59 },
            ]);

            const uploads = transport.registerTimelineMaterial.mock.calls.map(([upload]) => ({
                sourceId: upload.sampleId,
                version: upload.version,
                pcmBytes: upload.pcm.byteLength,
            }));
            expect(uploads).toHaveLength(5);
            expect(uploads).toEqual(
                expect.arrayContaining(
                    prepared.map(({ sourceId, version, frames, channels }) => ({
                        sourceId,
                        version,
                        pcmBytes: frames * channels * 4,
                    }))
                )
            );

            const batch = applyGraphCommands.mock.calls[0]?.[0].batch;
            const widePlacements = batch?.commands.flatMap((command) => {
                if (command.kind !== 'schedule-clip' || command.playback.source.sourceId !== wideSourceId) {
                    return [];
                }
                return [command.playback];
            });
            expect(
                widePlacements?.map(({ source, sourceOffsetSeconds }) => ({
                    materialVersion: source.materialVersion,
                    sourceOffsetSeconds,
                }))
            ).toEqual(
                scheduledClips(commands)
                    .filter(({ playback }) => playback.source.sourceId === wideSourceId)
                    .map(({ playback }) => ({
                        materialVersion: whole?.version,
                        sourceOffsetSeconds: playback.sourceOffsetSeconds,
                    }))
            );
            expect(widePlacements?.at(-1)?.sourceOffsetSeconds).toBeCloseTo(
                disjointTrimOffsetSeconds(wideTrimCount - 1),
                12
            );
            backend.dispose();
        }
    );

    it.each(LONG_TAKE_CASES)(
        'primes and reuses bounded windows from $frames frames at $sourceRate Hz',
        async (fixture) => {
            const take = makeVirtualTake(fixture);
            take.publish();
            const track = longTakeTrack(take.buffer);
            setLongTakeTrack(track);
            const { transport, descriptors, applyGraphCommands } = boundedTransport();
            probeNativeGraphTransport.mockResolvedValue({ available: true, transport });

            await expect(primeNativeTimelineSamples({ sampleRate: SAMPLE_RATE })).resolves.toEqual({
                outcome: 'primed',
                sampleIds: [LONG_TAKE_ID],
            });
            const headStart = 137;
            const sourceFrames = fixture.sourceRate === 48_000 ? 8 : 16;
            const windows = [
                { start: headStart, end: headStart + sourceFrames + 2 },
                { start: fixture.frames - sourceFrames, end: fixture.frames },
            ];
            const [primed] = descriptors;
            expect(primed?.map(({ frames }) => frames)).toEqual(windows.map(({ start, end }) => end - start));
            expect(take.reads).toEqual(
                windows.flatMap(({ start, end }) =>
                    Array.from({ length: fixture.channels }, (_, channel) => ({ start, end, channel }))
                )
            );
            const uploads = transport.registerTimelineMaterial.mock.calls.map(([upload]) => upload);
            expect(uploads).toHaveLength(2);
            for (const [index, { start, end }] of windows.entries()) {
                const upload = uploads[index]!;
                expect(upload).toMatchObject({
                    sampleId: LONG_TAKE_ID,
                    version: primed?.[index]?.version,
                    sampleRate: fixture.sourceRate,
                    channels: fixture.channels,
                });
                const { pcm } = upload;
                expect(pcm.byteLength).toBe((end - start) * fixture.channels * 4);
                const bytes = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
                const samples = Array.from({ length: pcm.byteLength / 4 }, (_, sample) =>
                    bytes.getFloat32(sample * 4, true)
                );
                expect(samples).toEqual(
                    Array.from({ length: end - start }, (_, offset) =>
                        Array.from({ length: fixture.channels }, (_, channel) => takeMarker(channel, start + offset))
                    ).flat()
                );
            }

            const backend = createNativeLiveGraphBackend({ transport });
            await expect(
                backend.apply({ schemaVersion: 1, commands: projectTakeCommands([track]) })
            ).resolves.toMatchObject({
                acceptance: 'accepted',
                application: 'applied',
            });
            expect(descriptors).toEqual([primed, primed]);
            expect(transport.registerTimelineMaterial).toHaveBeenCalledTimes(2);
            const clips = applyGraphCommands.mock.calls[0]?.[0].batch.commands
                .filter((command) => command.kind === 'schedule-clip')
                .map(({ playback }) => [playback.source.materialVersion, playback.sourceOffsetSeconds]);
            expect(clips).toEqual([
                [primed?.[0]?.version, 0],
                [primed?.[0]?.version, 0],
                [primed?.[1]?.version, 0],
            ]);
            backend.dispose();
        }
    );

    it.each(LONG_TAKE_CASES)(
        'applies bounded windows from $frames frames at $sourceRate Hz with no prime',
        async (fixture) => {
            const take = makeVirtualTake(fixture);
            take.publish();
            const { transport, descriptors, applyGraphCommands } = boundedTransport();
            const backend = createNativeLiveGraphBackend({ transport });
            const commands = projectTakeCommands([longTakeTrack(take.buffer)]);

            await expect(backend.apply({ schemaVersion: 1, commands })).resolves.toMatchObject({
                acceptance: 'accepted',
                application: 'applied',
            });
            expect(descriptors[0]?.map(({ frames }) => frames)).toEqual(
                fixture.sourceRate === 48_000 ? [10, 8] : [18, 16]
            );
            expect(applyGraphCommands).toHaveBeenCalledOnce();
            backend.dispose();
        }
    );

    it('coalesces overlapping trims and reuses the covered prime after live strips are narrowed', async () => {
        const take = makeVirtualTake(LONG_TAKE_CASES[1]);
        take.publish();
        const track = longTakeTrack(take.buffer);
        const [head, , tail] = track.clips;
        const overlapTrack = createTrack({
            id: 'overlap',
            clips: [
                {
                    ...head!,
                    id: 'overlap-trim',
                    trackId: 'overlap',
                    audioOffsetBeats: 141 / SAMPLE_RATE / SECONDS_PER_BEAT,
                },
            ],
        });
        trackStore.set({ tracks: [track, overlapTrack], selectedTrackId: null, ghostClips: [] });
        const { transport, descriptors, applyGraphCommands } = boundedTransport();
        probeNativeGraphTransport.mockResolvedValue({ available: true, transport });

        await expect(primeNativeTimelineSamples({ sampleRate: SAMPLE_RATE })).resolves.toEqual({
            outcome: 'primed',
            sampleIds: [LONG_TAKE_ID],
        });
        expect(take.reads.filter(({ channel }) => channel === 0).map(({ start, end }) => [start, end])).toEqual([
            [137, 151],
            [take.buffer.length - 8, take.buffer.length],
        ]);

        const backend = createNativeLiveGraphBackend({ transport });
        const commands = projectTakeCommands([
            { ...overlapTrack, clips: [...overlapTrack.clips, { ...tail!, trackId: 'overlap' }] },
        ]);
        await expect(backend.apply({ schemaVersion: 1, commands })).resolves.toMatchObject({ application: 'applied' });
        expect(descriptors[1]).toEqual(descriptors[0]);
        expect(transport.registerTimelineMaterial).toHaveBeenCalledTimes(2);
        const clip = applyGraphCommands.mock.calls[0]?.[0].batch.commands.find(
            (command) => command.kind === 'schedule-clip'
        );
        expect(clip?.playback).toMatchObject({
            source: { sourceId: LONG_TAKE_ID, materialVersion: descriptors[0]?.[0]?.version },
            sourceOffsetSeconds: 4 / SAMPLE_RATE,
        });
        backend.dispose();
    });

    it('uses one parent source window across a compensated loop split and preserves pass scopes on wire', async () => {
        const take = makeVirtualTake(LONG_TAKE_CASES[1]);
        take.publish();
        const all = longTakeTrack(take.buffer);
        const track = { ...all, clips: all.clips.slice(0, 1) };
        const commands = projectTakeCommands([track], 0, {
            loopRegion: { startSeconds: 0, endSeconds: 8 / SAMPLE_RATE },
            compensationDelaysByStripId: new Map([[track.id, 4 / SAMPLE_RATE]]),
        });
        const windows = scheduledClips(commands).map(({ playback }) => ({
            window: playback.window,
            passScope: playback.passScope,
        }));
        expect(windows).toEqual([
            { window: { fromFrame: 0, toFrame: 8, atFrame: 4, sampleRate: SAMPLE_RATE }, passScope: 'every-pass' },
            { window: { fromFrame: 4, toFrame: 8, atFrame: 0, sampleRate: SAMPLE_RATE }, passScope: 'after-wrap' },
        ]);
        const { transport, descriptors, applyGraphCommands } = boundedTransport();
        const backend = createNativeLiveGraphBackend({ transport });
        await expect(backend.apply({ schemaVersion: 1, commands })).resolves.toMatchObject({ application: 'applied' });

        expect(transport.registerTimelineMaterial).toHaveBeenCalledOnce();
        const clips = applyGraphCommands.mock.calls[0]?.[0].batch.commands.filter(
            (command) => command.kind === 'schedule-clip'
        );
        expect(
            clips?.map(({ playback }) => ({
                window: playback.window,
                passScope: playback.passScope,
                source: playback.source,
                sourceOffsetSeconds: playback.sourceOffsetSeconds,
            }))
        ).toEqual(
            windows.map((window) => ({
                ...window,
                source: { sourceId: LONG_TAKE_ID, materialVersion: descriptors[0]?.[0]?.version },
                sourceOffsetSeconds: 0,
            }))
        );
        backend.dispose();
    });

    it.each(['same object', 'new object'])(
        'refuses a prime when the publication changes during the probe with a %s',
        async (replacement) => {
            const take = makeVirtualTake(LONG_TAKE_CASES[1]);
            take.publish();
            setLongTakeTrack(longTakeTrack(take.buffer));
            const { transport } = boundedTransport();
            const probe = pauseOperation();
            probeNativeGraphTransport.mockImplementation(async () => {
                await probe.hold();
                return { available: true, transport };
            });
            const pending = primeNativeTimelineSamples({ sampleRate: SAMPLE_RATE });
            await probe.reached;
            (replacement === 'same object' ? take : makeVirtualTake(LONG_TAKE_CASES[1])).publish();
            probe.release();

            await expect(pending).resolves.toMatchObject({
                outcome: 'declined',
                reason: expect.stringContaining('publication changed'),
            });
            expect(transport.timelineSampleLifecycle).not.toHaveBeenCalled();
            expect(transport.registerTimelineMaterial).not.toHaveBeenCalled();
        }
    );

    it.each([false, true])('refuses replaced live publication while prepare awaits (resident %s)', async (resident) => {
        const take = makeVirtualTake(LONG_TAKE_CASES[1]);
        take.publish();
        const track = longTakeTrack(take.buffer);
        const { transport, applyGraphCommands } = boundedTransport();
        if (resident) {
            setLongTakeTrack(track);
            probeNativeGraphTransport.mockResolvedValue({ available: true, transport });
        }
        const primeResult = resident ? await primeNativeTimelineSamples({ sampleRate: SAMPLE_RATE }) : undefined;
        expect(primeResult).toEqual(resident ? { outcome: 'primed', sampleIds: [LONG_TAKE_ID] } : undefined);
        transport.registerTimelineMaterial.mockClear();

        const gate = pauseOperation();
        const lifecycle = transport.timelineSampleLifecycle.getMockImplementation()!;
        transport.timelineSampleLifecycle.mockImplementation(async (request) => {
            const result = await lifecycle(request);
            if (request.action === 'prepare') {
                await gate.hold();
            }
            return result;
        });
        const backend = createNativeLiveGraphBackend({ transport });
        const applying = backend.apply({ schemaVersion: 1, commands: projectTakeCommands([track]) });
        await gate.reached;
        (resident ? take : makeVirtualTake(LONG_TAKE_CASES[1])).publish();
        gate.release();

        await expect(applying).resolves.toMatchObject({
            application: 'not-applied',
            reason: expect.stringContaining('publication changed'),
        });
        expect(applyGraphCommands).not.toHaveBeenCalled();
        expect(transport.registerTimelineMaterial).not.toHaveBeenCalled();
        expect(transport.timelineSampleLifecycle).toHaveBeenCalledWith({
            action: 'release',
            lease: expect.any(String),
        });
        backend.dispose();
    });

    it('releases a prime claim that became stale while the previous prime lease was being released', async () => {
        const take = makeVirtualTake(LONG_TAKE_CASES[1]);
        take.publish();
        setLongTakeTrack(longTakeTrack(take.buffer));
        const { transport } = boundedTransport();
        probeNativeGraphTransport.mockResolvedValue({ available: true, transport });
        await expect(primeNativeTimelineSamples({ sampleRate: SAMPLE_RATE })).resolves.toMatchObject({
            outcome: 'primed',
        });
        transport.registerTimelineMaterial.mockClear();

        const gate = pauseOperation();
        const lifecycle = transport.timelineSampleLifecycle.getMockImplementation()!;
        transport.timelineSampleLifecycle.mockImplementation(async (request) => {
            const result = await lifecycle(request);
            if (request.action === 'release') {
                await gate.hold();
            }
            return result;
        });
        const pending = primeNativeTimelineSamples({ sampleRate: SAMPLE_RATE });
        await gate.reached;
        take.publish();
        gate.release();

        await expect(pending).resolves.toMatchObject({
            outcome: 'declined',
            reason: expect.stringContaining('publication changed'),
        });
        expect(transport.registerTimelineMaterial).not.toHaveBeenCalled();
        const releases = transport.timelineSampleLifecycle.mock.calls.flatMap(([request]) =>
            request.action === 'release' ? [request.lease] : []
        );
        expect(new Set(releases).size).toBe(2);
    });

    it.each(['republished', 'replaced', 'disposed'])(
        'fences live admission after the final upload when %s',
        async (event) => {
            const take = makeVirtualTake(LONG_TAKE_CASES[1]);
            take.publish();
            const track = longTakeTrack(take.buffer);
            const { transport, applyGraphCommands } = boundedTransport();
            const gate = pauseOperation();
            const upload = transport.registerTimelineMaterial.getMockImplementation()!;
            transport.registerTimelineMaterial
                .mockImplementationOnce(upload)
                .mockImplementationOnce(async (request) => {
                    const result = await upload(request);
                    await gate.hold();
                    return result;
                });
            const backend = createNativeLiveGraphBackend({ transport });
            const applying = backend.apply({ schemaVersion: 1, commands: projectTakeCommands([track]) });
            await gate.reached;
            if (event === 'disposed') {
                backend.dispose();
            } else {
                (event === 'republished' ? take : makeVirtualTake(LONG_TAKE_CASES[1])).publish();
            }
            gate.release();

            await expect(applying).resolves.toMatchObject({
                application: 'not-applied',
                reason: expect.stringContaining(event === 'disposed' ? 'closed' : 'publication changed'),
            });
            expect(applyGraphCommands).not.toHaveBeenCalled();
            expect(transport.timelineSampleLifecycle).toHaveBeenCalledWith({
                action: 'release',
                lease: expect.any(String),
            });
            backend.dispose();
        }
    );

    it('declines a queued buffered apply after its publication is replaced', async () => {
        const take = makeVirtualTake(LONG_TAKE_CASES[1]);
        take.publish();
        const { transport, applyGraphCommands, descriptors } = boundedTransport();
        const backend = createNativeLiveGraphBackend({ transport });
        const gate = pauseOperation();
        const apply = applyGraphCommands.getMockImplementation()!;
        applyGraphCommands.mockImplementationOnce(async (request) => {
            await gate.hold();
            return apply(request);
        });
        const blocker = backend.apply({ schemaVersion: 1, commands: [] });
        await gate.reached;
        const pending = backend.apply({
            schemaVersion: 1,
            commands: projectTakeCommands([longTakeTrack(take.buffer)]),
        });
        makeVirtualTake(LONG_TAKE_CASES[1]).publish();
        gate.release();

        await expect(blocker).resolves.toMatchObject({ application: 'applied' });
        await expect(pending).resolves.toMatchObject({
            application: 'not-applied',
            reason: expect.stringContaining('publication changed'),
        });
        expect(applyGraphCommands).toHaveBeenCalledOnce();
        expect(descriptors).toEqual([[]]);
        backend.dispose();
    });

    it('keeps a bare placement on accepted historical material but refuses another historical interval held only by prime', async () => {
        const take = makeVirtualTake(LONG_TAKE_CASES[1]);
        take.publish();
        const track = longTakeTrack(take.buffer);
        setLongTakeTrack(track);
        const { transport, applyGraphCommands, descriptors } = boundedTransport();
        probeNativeGraphTransport.mockResolvedValue({ available: true, transport });
        await expect(primeNativeTimelineSamples({ sampleRate: SAMPLE_RATE })).resolves.toMatchObject({
            outcome: 'primed',
        });

        const backend = createNativeLiveGraphBackend({ transport });
        const [head, , tail] = scheduledClips(projectTakeCommands([track]));
        await expect(
            backend.apply({
                schemaVersion: 1,
                commands: projectTakeCommands([{ ...track, clips: track.clips.slice(0, 1) }]),
            })
        ).resolves.toMatchObject({ application: 'applied' });

        const bare = (command: NonNullable<typeof head>): AudioGraphCommand => ({
            ...command,
            playback: { ...command.playback, source: { sourceId: LONG_TAKE_ID } },
        });
        makeVirtualTake(LONG_TAKE_CASES[1]).publish();
        await expect(backend.apply({ schemaVersion: 1, commands: [bare(head!)] })).resolves.toMatchObject({
            application: 'applied',
        });
        await expect(backend.apply({ schemaVersion: 1, commands: [bare(tail!)] })).resolves.toMatchObject({
            application: 'not-applied',
            reason: expect.stringContaining('outside its accepted material'),
        });
        expect(descriptors.map((rows) => rows.map(({ version }) => version))).toEqual([
            descriptors[0]?.map(({ version }) => version),
            [descriptors[0]?.[0]?.version],
            [descriptors[0]?.[0]?.version],
        ]);
        expect(transport.registerTimelineMaterial).toHaveBeenCalledTimes(2);
        expect(applyGraphCommands).toHaveBeenCalledTimes(2);
        backend.dispose();
    });

    it('rejects new bare coverage from a prime that became stale during prepare', async () => {
        const take = makeVirtualTake(LONG_TAKE_CASES[1]);
        take.publish();
        const track = longTakeTrack(take.buffer);
        setLongTakeTrack(track);
        const { transport, applyGraphCommands } = boundedTransport();
        probeNativeGraphTransport.mockResolvedValue({ available: true, transport });
        await expect(primeNativeTimelineSamples({ sampleRate: SAMPLE_RATE })).resolves.toMatchObject({
            outcome: 'primed',
        });

        const backend = createNativeLiveGraphBackend({ transport });
        const [, , tail] = scheduledClips(projectTakeCommands([track]));
        await expect(
            backend.apply({
                schemaVersion: 1,
                commands: projectTakeCommands([{ ...track, clips: track.clips.slice(0, 1) }]),
            })
        ).resolves.toMatchObject({ application: 'applied' });

        const gate = pauseOperation();
        const prepareReceipts: unknown[] = [];
        const lifecycle = transport.timelineSampleLifecycle.getMockImplementation()!;
        transport.timelineSampleLifecycle.mockImplementation(async (request) => {
            const result = await lifecycle(request);
            if (request.action === 'prepare') {
                prepareReceipts.push(result);
                await gate.hold();
            }
            return result;
        });
        const pending = backend.apply({
            schemaVersion: 1,
            commands: [{ ...tail!, playback: { ...tail!.playback, source: { sourceId: LONG_TAKE_ID } } }],
        });
        await gate.reached;
        take.publish();
        gate.release();

        await expect(pending).resolves.toMatchObject({
            application: 'not-applied',
            reason: expect.stringContaining('publication changed'),
        });
        expect(prepareReceipts).toEqual([expect.objectContaining({ missing: [] })]);
        expect(transport.registerTimelineMaterial).toHaveBeenCalledTimes(2);
        expect(applyGraphCommands).toHaveBeenCalledTimes(1);
        backend.dispose();
    });

    it('declines a batch with buffered placements from different authenticated generations', async () => {
        const take = makeVirtualTake(LONG_TAKE_CASES[1]);
        take.publish();
        const [old] = scheduledClips(projectTakeCommands([longTakeTrack(take.buffer)]));
        nativeTimelineMaterialLeases.ownSnapshot(LONG_TAKE_ID, take.buffer, take.buffer);
        const replacement = makeVirtualTake(LONG_TAKE_CASES[1]);
        replacement.publish();
        const [incoming] = scheduledClips(projectTakeCommands([longTakeTrack(replacement.buffer)]));
        const { transport, applyGraphCommands } = boundedTransport();
        const backend = createNativeLiveGraphBackend({ transport });
        await expect(backend.apply({ schemaVersion: 1, commands: [old!, incoming!] })).resolves.toMatchObject({
            application: 'not-applied',
            reason: expect.stringContaining('conflicting versions'),
        });
        expect(transport.timelineSampleLifecycle).not.toHaveBeenCalled();
        expect(applyGraphCommands).not.toHaveBeenCalled();
        backend.dispose();
    });

    it.runIf(nativeAddonPresent).each(
        LONG_TAKE_CASES.map((fixture) => ({
            fixture,
            playbackRate: fixture.sourceRate === 96_000 && fixture.frames === 28_800_001 ? 1.5 : 1,
        }))
    )(
        'renders trimmed starts, locates, fades and EOF in the native scheduler ($fixture.frames frames at $fixture.sourceRate Hz, $playbackRate×)',
        async ({ fixture, playbackRate }) => {
            const deviceRate = 96_000;
            const clipFrames = 16;
            const take = makeVirtualTake(fixture);
            take.publish();
            const sourceTrack = longTakeTrack(take.buffer, playbackRate);
            const track: Track = {
                ...sourceTrack,
                devices: [
                    {
                        id: 'native-gain',
                        name: 'Native Gain',
                        type: 'builtin-gain',
                        bypassed: false,
                        parameterValues: { 'gain-level': -6 },
                    },
                ],
                clips: sourceTrack.clips.map((clip) =>
                    clip.id === 'repeat' ? { ...clip, fadeInBeats: 4 / SAMPLE_RATE / SECONDS_PER_BEAT } : clip
                ),
            };
            const native = inProcessNativeTransport(requireNativeHost());
            const output: Uint8Array[] = [];
            const transport: NativeGraphTransport = {
                ...native,
                async applyGraphCommands({ batch }) {
                    output.push(
                        await native.renderGraphOffline({ batch, frames: clipFrames + 1, sampleRate: deviceRate })
                    );
                    return {
                        acceptance: 'accepted',
                        application: 'applied',
                        runtimeRevision: output.length,
                        reports: [],
                    };
                },
            };
            const backend = createNativeLiveGraphBackend({ transport });
            async function renderAt(positionSeconds: number) {
                const result = await backend.apply({
                    schemaVersion: 1,
                    replaceTopology: true,
                    commands: projectTakeCommands([track], positionSeconds),
                });
                expect(result).toMatchObject({ acceptance: 'accepted', application: 'applied' });
                return deinterleaveStereoPcm({ bytes: output.at(-1)!, frames: clipFrames + 1 });
            }
            const ratio = (fixture.sourceRate / deviceRate) * playbackRate;
            const gain = 0.5 * 10 ** (-6 / 20);
            // Absolute source positions, independent of the admitted wire windows.
            function expectFrame(
                pcm: Awaited<ReturnType<typeof renderAt>>,
                outputFrame: number,
                sourceStart: number,
                relativeFrame: number
            ) {
                // Every short projected clip gets the anti-click edges. The repeat
                // also authors a fade ending at the same halfway point.
                const fade = Math.min(relativeFrame, clipFrames - relativeFrame) / (clipFrames / 2);
                const position = sourceStart + relativeFrame * ratio;
                const base = Math.floor(position);
                const next = Math.min(base + 1, fixture.frames - 1);
                for (const [channel, actual] of [pcm.left, pcm.right].entries()) {
                    const markerChannel = fixture.channels === 1 ? 0 : channel;
                    const a = takeMarker(markerChannel, base);
                    const b = takeMarker(markerChannel, next);
                    expect(actual[outputFrame]).toBeCloseTo((a + (b - a) * (position - base)) * gain * fade, 6);
                }
            }
            const head = await renderAt(0);
            expectFrame(head, 0, 137, 0);
            expectFrame(head, 1, 137, 1);
            expectFrame(head, 15, 137, 15);
            expect(head.left[16]).toBe(0);
            expect(head.right[16]).toBe(0);
            const located = await renderAt(5 / deviceRate);
            expectFrame(located, 0, 137, 5);
            const repeat = await renderAt(0.5);
            expectFrame(repeat, 0, 137, 0);
            expectFrame(repeat, 4, 137, 4);
            expectFrame(repeat, 8, 137, 8);
            const eof = await renderAt(1 + 14 / deviceRate);
            const tailStart = fixture.frames - clipFrames * ratio;
            expectFrame(eof, 0, tailStart, 14);
            expectFrame(eof, 1, tailStart, 15);
            expect(eof.left[2]).toBe(0);
            expect(eof.right[2]).toBe(0);
            backend.dispose();
        }
    );
});
