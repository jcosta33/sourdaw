/**
 * The one place the offline render chooses its engine.
 *
 * As of the D3.c.2 cutover (#2225) the selection is live: a desktop export
 * whose addon answers the graph commands, and whose project the native
 * timeline can hold, renders through `native/offline`
 * (`renderOfflineWithNativeEngine`); everything else renders through
 * `web-audio/offline` (`createOfflineRenderBackend`). Degradation is
 * observable by construction — every web selection carries the reason, and
 * `renderOffline` surfaces the degraded ones on `onWarning`, the export's
 * established warning channel.
 *
 * ── The content gates ──────────────────────────────────────────────────────
 *
 * Each gate names a behaviour only the Web Audio renderer has today, so a
 * project that needs it degrades with a reason instead of exporting into a
 * native refusal:
 *
 *   - **Frozen tracks** replay a pre-rendered buffer through the web strip.
 *   - **Device chains** — a chain renders natively only when every device on
 *     it, bypassed or not, is either a built-in the engine builds a body for
 *     (`nativeBuiltinBody`, the renderer's mirror of the engine's own
 *     registry) or a loaded hosted plugin, effect or instrument, and the
 *     native render carries both families' parameter automation the way the
 *     live writer does (#3776, #4592, #6777). A loaded hosted plugin prints
 *     through an offline instance the engine builds from the live one's state
 *     (`nativeOfflineHostedDevice`, the one admission the programme shares).
 *     The exclusion: a loaded hosted plugin the scan holds no kind for,
 *     named; a device with no native body — a hosted plugin with nothing
 *     loaded (a pass-through live, kept on Web Audio as before), a Crumbs
 *     sampler (an engine-owned splice the offline mapper has no lookup for),
 *     Faust, Yeast and every Web Audio-only built-in — would be refused by
 *     name or not rendered at all; a built-in instrument
 *     (`isOfflineInstrumentDevice`), because instruments and Toaster pad
 *     routes are scheduled web-side and a native strip would print a rest;
 *     and the target of a sidechain route, because the native wire has no
 *     sidechain vocabulary and a keyed device would print unkeyed.
 *   - **MIDI programme** — a MIDI clip renders natively only when the track's
 *     note sink (`nativeOfflineInstrumentSink`, the live law's first sink in
 *     chain order) is a loaded hosted instrument: its notes ride
 *     `schedule-midi` against that device. Every other instrument renders
 *     web-side, and a native render of its clip would be a rest that reads as
 *     a correct file.
 *   - **Clip gain envelopes** — the native wire has no envelope vocabulary
 *     (#2865), so a clip carrying one bounces through the Web Audio renderer
 *     that schedules the drawn curve.
 *   - **Knead pitch edits** — the native Knead body receives the device's
 *     parameters but not its per-clip pitch schedule, so a track whose clip
 *     carries a shift the processor would apply renders through Web Audio.
 *   - **Bus → track routing** — a bus routed at an ordinary (non-master)
 *     track is still gated here. A bus whose resolved target is the master
 *     track is a mapper-accepted edge into the master strip, so the default
 *     bus output is not this gate.
 *
 * Mute, pan and solo on a bus are not a gate: the native strip holds them
 * (`SetBusMute` / `SetBusSoloGate` / `BusPan`, #3103), and the offline
 * projection already puts that shape on `create-bus-strip`. Neither is a send
 * from one bus into another: the native bus strip carries the same pre- and
 * post-fader send taps a track strip does (#5067). Mixdown still
 * omits a solo-gated track from `scheduledTracks` rather than solo-gating
 * the strip, matching the web path.
 *
 * Ahead of every content gate sits the single native limit a frame count can
 * meet: the u32 the wire carries. There is no programme-length refusal: a long
 * programme streams through `begin_graph_offline` and
 * `next_graph_offline_section`.
 *
 * The gates admit conservatively: anything they cannot prove native-renderable
 * goes web, because a wrong `web-audio/offline` answer costs speed while a
 * wrong `native/offline` answer costs a failed or unfaithful export.
 */

import {
    clipHasActiveGainEnvelope,
    type GainEnvelopeStoreState,
    type TakeLaneStoreState,
    type Track,
} from '#/modules/Arrangement/stores';
import { hasPartialFadeEndpoints } from '#/utils/clipFadeEnvelope';
import { resolveMidiOutputDestinationTrack } from '#/utils/midiOutputRouting';

import { isKneadDevice } from '../../engine/KneadNode';
import { type NativeGraphTransport } from '../../repositories/nativeGraph/nativeGraphTransport';
import {
    probeNativeGraphTransport,
    type NativeGraphAvailability,
} from '../../repositories/nativeGraph/probeNativeGraphTransport';
import { isMidiTransformDevice } from '../deviceCapabilities/isMidiTransformDevice';
import { nativeBuiltinBody } from '../livePlayback/nativeBuiltinBodies';

import { collectDisabledOutputSinks } from './collectDisabledOutputSinks';
import { expandRoutingStripIds } from './expandRoutingStripIds';
import { isOfflineInstrumentDevice } from './isOfflineInstrumentDevice';
import { classifyNativeOfflineHostedDevice, type NativeOfflineHostedRuntime } from './nativeOfflineHostedDevice';
import { nativeOfflineInstrumentSink } from './nativeOfflineInstrumentSink';
import { readNativeOfflineHostedRuntime } from './readNativeOfflineHostedRuntime';
import { requiresOfflineGrinderNeuralHydration } from './requiresOfflineGrinderNeuralHydration';
import { resolveOutputTarget } from './resolveOutputTarget';
import { resolveTrackClipsWithComping } from './resolveTrackClipsWithComping';

export type OfflineRenderEngineSelection =
    | Readonly<{ engine: 'native/offline'; transport: NativeGraphTransport }>
    | Readonly<{ engine: 'native/offline'; receipt: Extract<NativeGraphAvailability, { available: true }> }>
    | Readonly<{
          engine: 'web-audio/offline';
          reason: string;
          /**
           * True when a native engine exists here and was passed over — the
           * caller surfaces those on `onWarning`. False in a browser, where
           * the web renderer is the platform, not a degradation.
           */
          degraded: boolean;
      }>;

/** A sidechain route as the Routing store spells it — only the keyed device matters here. */
export type OfflineRenderSidechainRoute = Readonly<{ targetDeviceId: string }>;

/**
 * The modulator-rack facts the gates read, as the stores spell them. The
 * native engine carries lane automation on device parameters but has no
 * vocabulary for a modulator curve, so any enabled mapping gates to Web Audio
 * — the same conservatism as every gate below.
 */
export type OfflineRenderGateModulator = Readonly<{
    name: string;
    enabled: boolean;
    mappings: readonly unknown[];
}>;

/**
 * The adjustment-layer facts the gates read. Every layer that reaches a
 * renderable track gates to Web Audio: the native render seeds raw track gain
 * and implements no layer handling at all, steady or moving.
 */
export type OfflineRenderGateAdjustmentLayer = Readonly<{
    name: string;
    enabled: boolean;
    effectType: string;
    regions: readonly { startBeat: number; endBeat: number }[];
    affectedTrackIds: readonly string[];
    insertionIndex: number;
}>;

export type SelectOfflineRenderEngineInput = Readonly<{
    /** The frame count the render will request: `clampRenderFrameCount`'s answer, tail included. */
    frameCount: number;
    gainEnvelopes?: GainEnvelopeStoreState['envelopes'];
    /** Every sidechain route the render reads, wired or not. */
    sidechainRoutes: readonly OfflineRenderSidechainRoute[];
    /** Every track this render will build a strip for. */
    renderableTracks: readonly Track[];
    /** The tracks whose programme reaches the mix. */
    scheduledTracks: readonly Track[];
    /**
     * Tracks whose MIDI programme can reach the render even though their audio
     * strips are omitted, such as MIDI-only routed sources. They receive the
     * per-track MIDI gates; their audio clips are not gate inputs.
     */
    midiProgrammeTracks?: readonly Track[];
    modulators?: readonly OfflineRenderGateModulator[];
    adjustmentLayers?: readonly OfflineRenderGateAdjustmentLayer[];
    /**
     * Full project track list (including disabled tracks), used to detect
     * `bus -> track` edges targeting a disabled sink track.
     */
    projectTracks?: readonly Track[];
    /**
     * Every track of the project, in project order — the list live's
     * `resolveAffectedTrackIds` slices for a layer with no explicit targets.
     * An implicit layer position must resolve against it, not against the
     * renderable subset: a folder or disabled track ahead of the stack
     * shifts every index. Absent, the renderable tracks stand in (they were
     * the old, wrong list; callers that know the project pass the real one).
     */
    projectTrackIds?: readonly string[];
    /**
     * The loaded hosted instances and their kinds, as the render captured
     * them. Absent, read live.
     */
    hostedPluginRuntime?: NativeOfflineHostedRuntime;
    /** Optional region start beat; when greater than a fading clip's start, gate off native render. */
    regionStartBeat?: number;
    takeLanes?: TakeLaneStoreState | null;
}>;

/** Why this track's chain cannot render natively, or `null` when every device on it can. */
function hostedDeviceGateReason(track: Track, device: Track['devices'][number]): string {
    return `track "${track.name}" carries hosted plugin "${device.name}", which the plugin scan records no kind for`;
}

/**
 * The native render holds Knead's device parameters but has no channel for a
 * clip's pitch schedule. An edit that would shift a sounding clip therefore
 * keeps the export on Web Audio; a device that is bypassed, or a clip whose
 * blobs shift nothing, needs no schedule and stays native.
 */
function kneadPitchEditGateReason(track: Track): string | null {
    const activeKnead = track.devices.some((device) => !device.bypassed && isKneadDevice(device.type));
    if (!activeKnead) {
        return null;
    }
    const editedClip = track.clips.some(
        (clip) =>
            !clip.muted &&
            clip.kneadState?.blobs.some((blob) => {
                const original = blob.originalPitchCenterCents;
                return (
                    typeof original === 'number' &&
                    Number.isFinite(original) &&
                    Number.isFinite(blob.pitchCenterCents) &&
                    original !== blob.pitchCenterCents
                );
            })
    );
    if (!editedClip) {
        return null;
    }
    return `track "${track.name}" plays Knead pitch edits the native render does not apply`;
}

function deviceChainGateReason(
    track: Track,
    keyedDeviceIds: ReadonlySet<string>,
    hostedRuntime: NativeOfflineHostedRuntime
): string | null {
    for (const device of track.devices) {
        const hosted = classifyNativeOfflineHostedDevice(device, hostedRuntime);
        if (hosted === 'unknown') {
            return hostedDeviceGateReason(track, device);
        }
        if (hosted !== 'effect' && hosted !== 'instrument' && nativeBuiltinBody(device.type) === null) {
            return `track "${track.name}" carries device "${device.type}", which the native render has no body for`;
        }
        // A Grinder whose record carries digest words or a legacy imported
        // scalar profile is running a real imported .nam capture (#3774). The
        // native body is built from the numeric record alone and has no
        // vocabulary for a loaded network, so a native render would sound the
        // derived substitute — the exact silent substitution #3774 forbids.
        // The Web Audio render restores the library and loads the model, so
        // the project degrades to it with this reason.
        if (requiresOfflineGrinderNeuralHydration(device)) {
            return `track "${track.name}" carries device "${device.type}" running an imported neural model, which the native render cannot load`;
        }
        if (isOfflineInstrumentDevice(device.type)) {
            return `track "${track.name}" carries instrument "${device.type}", which renders through Web Audio`;
        }
        if (keyedDeviceIds.has(device.id)) {
            return `track "${track.name}" carries device "${device.type}" keyed by a sidechain, which the native render does not wire`;
        }
    }
    return null;
}

/** Live `resolveAffectedTrackIds`: the explicit list, or every track below the stack position. */
function layerAffectsRenderableTracks(
    layer: OfflineRenderGateAdjustmentLayer,
    trackIds: ReadonlySet<string>,
    allTrackIds: readonly string[]
): boolean {
    if (layer.affectedTrackIds.length > 0) {
        return layer.affectedTrackIds.some((trackId) => trackIds.has(trackId));
    }
    return allTrackIds.slice(layer.insertionIndex).some((trackId) => trackIds.has(trackId));
}

function modulatorGateReason(input: SelectOfflineRenderEngineInput): string | null {
    for (const modulator of input.modulators ?? []) {
        if (modulator.enabled && modulator.mappings.length > 0) {
            return `modulator "${modulator.name}" drives device parameters, which the native render does not carry`;
        }
    }
    return null;
}

function adjustmentLayerGateReason(input: SelectOfflineRenderEngineInput): string | null {
    const trackIds = new Set(input.renderableTracks.map((track) => track.id));
    const allTrackIds = input.projectTrackIds ?? input.renderableTracks.map((track) => track.id);
    for (const layer of input.adjustmentLayers ?? []) {
        if (!layer.enabled) {
            continue;
        }
        if (!layerAffectsRenderableTracks(layer, trackIds, allTrackIds)) {
            continue;
        }
        // The native render seeds raw track gain and has no layer vocabulary
        // at all — a steady layer would print as if it did not exist, exactly
        // the substitution the gates exist to refuse.
        if (layer.effectType === 'volume' || layer.effectType === 'pan') {
            if (layer.regions.length > 0) {
                return `adjustment layer "${layer.name}" moves across the export, which only the Web Audio render schedules`;
            }
            return `adjustment layer "${layer.name}" adjusts the mix, which the native render does not apply`;
        }
        return `adjustment layer "${layer.name}" routes DSP the native engine has no bus for`;
    }
    return null;
}

/**
 * Why the modulator rack or the adjustment-layer stack keeps this render off
 * the native engine, or `null` when neither applies. Mirrors what the Web
 * Audio render carries: a modulator's block-sampled schedule, a DSP layer's
 * bus chain, and every volume/pan layer's mix adjustment — steady or moving —
 * are all web-only.
 */
function modulationAndLayerGateReason(input: SelectOfflineRenderEngineInput): string | null {
    return modulatorGateReason(input) ?? adjustmentLayerGateReason(input);
}

/** The largest frame count the native wire's u32 carries. */
const NATIVE_FRAME_COUNT_MAX = 0xffff_ffff;

/**
 * The native frame-count limit: the u32 the wire carries. The one-shot reply
 * bound is an allocation bound, not a programme-length ceiling — a longer
 * programme streams through the sectioned render.
 */
function frameCountGateReason(frameCount: number): string | null {
    if (frameCount > NATIVE_FRAME_COUNT_MAX) {
        return `the export is ${frameCount} frames long, past the native renderer's u32 frame-count limit of ${NATIVE_FRAME_COUNT_MAX} frames`;
    }
    return null;
}

/**
 * Why this unmuted clip cannot render natively, or `null` when it can.
 *
 * A loaded hosted instrument is the one MIDI sink the native render voices:
 * its notes ride `schedule-midi` against that device. Any other sink is voiced
 * web-side. #2865 — the native wire has no envelope vocabulary, so a bounce
 * through it would print an envelope-carrying clip with no curve in it. The
 * Web Audio render applies it, so the project degrades to that renderer with
 * this reason instead. Clip ids survive comping unchanged (the resolver
 * spreads the source clip), so this raw-clips walk cannot miss a comped take's
 * envelope.
 */
function audioClipGateReason(
    track: Track,
    clip: Track['clips'][number],
    gainEnvelopes: SelectOfflineRenderEngineInput['gainEnvelopes'],
    regionStartBeat: number | undefined
): string | null {
    if (clipHasActiveGainEnvelope(clip.id, gainEnvelopes)) {
        return `track "${track.name}" plays a clip gain envelope the native render does not apply`;
    }
    if (hasPartialFadeEndpoints(clip)) {
        return `track "${track.name}" plays a clip partial fade the native render does not apply`;
    }
    if (
        regionStartBeat !== undefined &&
        regionStartBeat > clip.startBeat &&
        regionStartBeat < clip.endBeat &&
        (clip.fadeInBeats > 0 || clip.fadeOutBeats > 0)
    ) {
        return `track "${track.name}" starts a region render inside a clip fade the native render does not interpolate`;
    }
    return null;
}

function clipGateReason(input: {
    track: Track;
    clip: Track['clips'][number];
    renderableTracks: readonly Track[];
    hostedRuntime: NativeOfflineHostedRuntime;
    gainEnvelopes: SelectOfflineRenderEngineInput['gainEnvelopes'];
    regionStartBeat: number | undefined;
}): string | null {
    const { track, clip, renderableTracks, hostedRuntime, gainEnvelopes, regionStartBeat } = input;
    if (clip.type === 'midi') {
        const destinationTrack = resolveMidiOutputDestinationTrack(renderableTracks, track);
        if (!destinationTrack) {
            return null;
        }
        if (
            track.devices.some((device) => isMidiTransformDevice(device.type)) ||
            nativeOfflineInstrumentSink(destinationTrack, hostedRuntime) === null
        ) {
            return `track "${track.name}" plays MIDI programme`;
        }
        return null;
    }
    if (clip.type === 'audio') {
        return audioClipGateReason(track, clip, gainEnvelopes, regionStartBeat);
    }
    return null;
}

/** The first unmuted clip gate on `track`, or `null` when every clip can render natively. */
function trackClipGateReason(input: {
    track: Track;
    midiOnly?: boolean;
    takeLanes?: TakeLaneStoreState | null;
    renderableTracks: readonly Track[];
    hostedRuntime: NativeOfflineHostedRuntime;
    gainEnvelopes: SelectOfflineRenderEngineInput['gainEnvelopes'];
    regionStartBeat: number | undefined;
}): string | null {
    const { track, midiOnly = false, takeLanes, ...clipInput } = input;
    const clips = midiOnly ? track.clips : resolveTrackClipsWithComping(track.id, track.clips, takeLanes);
    for (const clip of clips) {
        if (clip.muted || (midiOnly && clip.type !== 'midi')) {
            continue;
        }
        const reason = clipGateReason({ ...clipInput, track, clip });
        if (reason !== null) {
            return reason;
        }
    }
    return null;
}

/** Unmuted routed-MIDI gate on non-scheduled tracks feeding a scheduled destination track. */
function routedUnscheduledClipGateReason(input: {
    renderableTracks: readonly Track[];
    scheduledTracks: readonly Track[];
    hostedRuntime: NativeOfflineHostedRuntime;
    gainEnvelopes: SelectOfflineRenderEngineInput['gainEnvelopes'];
    regionStartBeat: number | undefined;
}): string | null {
    const { renderableTracks, scheduledTracks, hostedRuntime, gainEnvelopes, regionStartBeat } = input;
    const scheduledTrackIds = new Set(scheduledTracks.map((track) => track.id));
    for (const track of renderableTracks) {
        if (scheduledTrackIds.has(track.id) || track.muted || track.freezeState.status === 'frozen') {
            continue;
        }
        const destinationTrack = resolveMidiOutputDestinationTrack(renderableTracks, track);
        if (!destinationTrack || !scheduledTrackIds.has(destinationTrack.id)) {
            continue;
        }
        const reason = trackClipGateReason({
            track,
            midiOnly: true,
            renderableTracks,
            hostedRuntime,
            gainEnvelopes,
            regionStartBeat,
        });
        if (reason !== null) {
            return reason;
        }
    }
    return null;
}

function busTrackOutputGateReason(renderableTracks: readonly Track[], projectTracks: readonly Track[]): string | null {
    const disabledSinks = collectDisabledOutputSinks(renderableTracks, projectTracks);
    const busIds = new Set(renderableTracks.filter((track) => track.kind === 'bus').map((track) => track.id));
    const trackIds = new Set(renderableTracks.filter((track) => track.kind !== 'bus').map((track) => track.id));
    const { routingBusIds, routingTrackIds } = expandRoutingStripIds(busIds, trackIds, disabledSinks);
    for (const track of renderableTracks) {
        if (track.kind !== 'bus') {
            continue;
        }
        const target = resolveOutputTarget({
            outputId: track.outputId,
            busStripIds: routingBusIds,
            trackStripIds: routingTrackIds,
        });
        if (target.kind === 'track' && target.trackId !== 'master') {
            return `bus "${track.name}" routes into a track, which the native engine refuses`;
        }
    }
    return null;
}

function renderableTrackGateReason(
    input: SelectOfflineRenderEngineInput,
    hostedRuntime: NativeOfflineHostedRuntime
): string | null {
    const keyedDeviceIds = new Set(input.sidechainRoutes.map((route) => route.targetDeviceId));
    for (const track of input.renderableTracks) {
        if (track.freezeState.status === 'frozen') {
            return `track "${track.name}" is frozen and replays a pre-rendered buffer`;
        }
        const chainGate = deviceChainGateReason(track, keyedDeviceIds, hostedRuntime);
        if (chainGate !== null) {
            return chainGate;
        }
    }
    return null;
}

function scheduledTrackGateReason(
    input: SelectOfflineRenderEngineInput,
    hostedRuntime: NativeOfflineHostedRuntime
): string | null {
    for (const track of input.scheduledTracks) {
        const kneadGate = kneadPitchEditGateReason(track);
        if (kneadGate !== null) {
            return kneadGate;
        }
        const reason = trackClipGateReason({
            track,
            takeLanes: input.takeLanes,
            renderableTracks: input.renderableTracks,
            hostedRuntime,
            gainEnvelopes: input.gainEnvelopes,
            regionStartBeat: input.regionStartBeat,
        });
        if (reason !== null) {
            return reason;
        }
    }
    return null;
}

function midiProgrammeGateReason(
    input: SelectOfflineRenderEngineInput,
    hostedRuntime: NativeOfflineHostedRuntime
): string | null {
    const { midiProgrammeTracks, scheduledTracks } = input;
    if (!midiProgrammeTracks) {
        return null;
    }
    const scheduledTrackIds = new Set(scheduledTracks.map((track) => track.id));
    for (const track of midiProgrammeTracks) {
        if (scheduledTrackIds.has(track.id) || track.kind !== 'midi' || !track.midiOutputTrackId) {
            continue;
        }
        const kneadGate = kneadPitchEditGateReason(track);
        if (kneadGate !== null) {
            return kneadGate;
        }
        const reason = trackClipGateReason({
            track,
            midiOnly: true,
            renderableTracks: midiProgrammeTracks,
            hostedRuntime,
            gainEnvelopes: input.gainEnvelopes,
            regionStartBeat: input.regionStartBeat,
        });
        if (reason !== null) {
            return reason;
        }
    }
    return null;
}

/** The first gate that holds, or `null` when the native engine can take it. */
function contentGateReason(input: SelectOfflineRenderEngineInput): string | null {
    const { renderableTracks, scheduledTracks } = input;
    const hostedRuntime = input.hostedPluginRuntime ?? readNativeOfflineHostedRuntime();
    const renderableGate = renderableTrackGateReason(input, hostedRuntime);
    if (renderableGate !== null) {
        return renderableGate;
    }
    const scheduledGate = scheduledTrackGateReason(input, hostedRuntime);
    if (scheduledGate !== null) {
        return scheduledGate;
    }
    const programmeGate = midiProgrammeGateReason(input, hostedRuntime);
    if (programmeGate !== null) {
        return programmeGate;
    }
    return (
        routedUnscheduledClipGateReason({
            renderableTracks,
            scheduledTracks,
            hostedRuntime,
            gainEnvelopes: input.gainEnvelopes,
            regionStartBeat: input.regionStartBeat,
        }) ??
        busTrackOutputGateReason(renderableTracks, input.projectTracks ?? []) ??
        modulationAndLayerGateReason(input)
    );
}

/**
 * The composition decision between the two renderers. Async because the
 * desktop half is a live question — the addon behind the bridge answers an
 * empty mapping probe, or it does not.
 */
export async function selectOfflineRenderEngine(
    input: SelectOfflineRenderEngineInput,
    probedAvailability?: NativeGraphAvailability
): Promise<OfflineRenderEngineSelection> {
    const availability = probedAvailability ?? (await probeNativeGraphTransport());
    if (!availability.available) {
        return {
            engine: 'web-audio/offline',
            reason: availability.reason,
            degraded: availability.runtime === 'desktop',
        };
    }
    const gate = frameCountGateReason(input.frameCount) ?? contentGateReason(input);
    if (gate !== null) {
        return { engine: 'web-audio/offline', reason: gate, degraded: true };
    }
    if (availability.graphCapabilities?.fractionalClipFadeIntervals || availability.engineIncarnation !== undefined) {
        return { engine: 'native/offline', receipt: availability };
    }
    return { engine: 'native/offline', transport: availability.transport };
}
