import { deriveEffectiveAudibility, soloModeStore, trackStore, type Track } from '#/modules/Arrangement/stores';
import { sidechainStore } from '#/modules/Routing/stores';
import { resolveFrozenBufferTail } from '#/utils/frozenBufferTail';

import { estimateRenderTailSeconds, type TailDeclarationLike } from '../../services/estimateRenderTailSeconds';
import { getDeviceLatencyMs } from '../latencyCompensation/compensation/getDeviceLatencyMs';
import { getStripDownstreamLatenciesMs } from '../latencyCompensation/compensation/getStripDownstreamLatenciesMs';
import { type LatencyCompensationInput } from '../latencyCompensation/compensation/LatencyCompensationInput';
import { roundRouteDelayToWholeFrames } from '../latencyCompensation/compensation/roundRouteDelayToWholeFrames';

import { type HostedTailSamplesByInstanceId } from './hostedPluginTail';
import { projectDeviceTails, type TailAutomationLane, type TailModulatorPlan } from './projectDeviceTails';
import { shouldCreateOfflineStrip } from './shouldCreateOfflineStrip';

type DeviceTailLookup = (deviceType: string) => TailDeclarationLike | undefined;
/** What a hosted device's tail is read from: the instances' reports and the rate they are in. */
type HostedTails = Pick<GetAutoDetectedTailSecondsInput, 'hostedTailSamplesByInstanceId' | 'engineSampleRate'>;
type TrackTailAutomationLane = TailAutomationLane & { trackId: string };

type GetAutoDetectedTailSecondsInput = {
    /**
     * Resolves a device type to its declared tail. Injected rather than looked
     * up here: the descriptors live in Arrangement's models, and AudioEngine
     * importing Arrangement's use-case barrel closes a module cycle (Arrangement's
     * freeze/bounce use cases already import AudioEngine). The caller, which sits
     * downstream of both, supplies the lookup.
     */
    tailForDeviceType: DeviceTailLookup;
    /**
     * What each hosted instance reported, as `externalPluginTailStore` holds it.
     * A caller that renders from the store passes the snapshot it subscribed to,
     * and an export passes the value it reads after refreshing, so both size
     * from the same figure.
     */
    hostedTailSamplesByInstanceId: HostedTailSamplesByInstanceId;
    /** The rate those frames are in: the running engine's, or `null` when none runs. */
    engineSampleRate: number | null;
    /**
     * Whether this export silences muted tracks. Mirrors `createOfflineTrackStrip`'s
     * own `honorMuted`: a mixdown bakes mute in, a stem set deliberately does not.
     */
    honorMuted: boolean;
    /** Explicit project snapshot for pure callers; defaults to the live store. */
    tracks?: readonly Track[];
    /** Explicit solo mode paired with `tracks`; defaults to the live workspace. */
    soloMode?: Parameters<typeof deriveEffectiveAudibility>[0]['soloMode'];
    /** Enabled automation lanes that can turn a state-backed effect on during this render. */
    automationLanes?: readonly TrackTailAutomationLane[];
    modulatorPlans?: readonly (TailModulatorPlan & { targetTrackId: string })[];
};

/**
 * Project one track into the estimator's shape.
 *
 * A frozen track contributes its buffer, not its devices. `scheduleTrackClips`
 * wires the frozen buffer straight to `trackGainNode`, skipping
 * `trackInputNode` to bypass device processing — but freeze baked a tail into
 * that buffer and recorded its length, and `OfflineAudioContext` truncates
 * anything past the frame count. Reading the device list here would describe
 * processing that no longer runs; reading nothing at all would cut the decay
 * the buffer actually carries.
 */
function projectDevices({
    track,
    tailForDeviceType,
    hostedTails,
    automationLanes,
    modulatorPlans,
}: {
    track: Track;
    tailForDeviceType: DeviceTailLookup;
    hostedTails: HostedTails;
    automationLanes: readonly TrackTailAutomationLane[];
    modulatorPlans: readonly (TailModulatorPlan & { targetTrackId: string })[];
}) {
    return projectDeviceTails({
        devices: track.devices,
        automationLanes: automationLanes.filter((lane) => lane.trackId === track.id),
        modulatorPlans: modulatorPlans.filter((plan) => plan.targetTrackId === track.id),
        tailForDeviceType,
        ...hostedTails,
    });
}

function routeDelayMsToSeconds(delayMs: number, engineSampleRate: number | null): number {
    if (delayMs <= 0) {
        return 0;
    }
    if (engineSampleRate !== null && engineSampleRate > 0) {
        return roundRouteDelayToWholeFrames(delayMs, engineSampleRate).seconds;
    }
    return delayMs / 1000;
}

/**
 * The track's routing edges, carried in so the estimator can follow the
 * cascade from a track into the bus chain it plays through.
 *
 * Projected here rather than looked up there for the same reason the tail
 * declarations are: the service stays pure and evaluates only what it is handed.
 */
function buildRouteLatencyInput(tracks: readonly Track[]): LatencyCompensationInput {
    const deviceLatencyMs = new Map<string, number>();
    for (const track of tracks) {
        for (const device of track.devices) {
            deviceLatencyMs.set(device.id, getDeviceLatencyMs(device.id, device.type));
        }
    }
    return { tracks, routes: sidechainStore.value?.routes ?? [], deviceLatencyMs };
}

function projectRouting(track: Track, engineSampleRate: number | null, routeLatencyInput: LatencyCompensationInput) {
    const { maxDownstreamMs, outputDownstreamMs, sendDownstreamMsByBusId } = getStripDownstreamLatenciesMs(
        track.id,
        routeLatencyInput
    );
    const outputDelaySeconds = routeDelayMsToSeconds(
        Math.max(0, maxDownstreamMs - outputDownstreamMs),
        engineSampleRate
    );
    const sends = track.sends.map((send) => {
        const sendDownstreamMs = sendDownstreamMsByBusId.get(send.busId);
        let delaySeconds = 0;
        if (sendDownstreamMs !== undefined) {
            delaySeconds = routeDelayMsToSeconds(Math.max(0, maxDownstreamMs - sendDownstreamMs), engineSampleRate);
        }
        if (delaySeconds > 0) {
            return { busId: send.busId, delaySeconds };
        }
        return { busId: send.busId };
    });
    const routing: {
        id: string;
        outputId: string;
        outputDelaySeconds?: number;
        sends: Array<{ busId: string; delaySeconds?: number }>;
    } = {
        id: track.id,
        outputId: track.outputId,
        sends,
    };
    if (outputDelaySeconds > 0) {
        routing.outputDelaySeconds = outputDelaySeconds;
    }
    return routing;
}

function projectTrack(params: {
    track: Track;
    tailForDeviceType: DeviceTailLookup;
    hostedTails: HostedTails;
    automationLanes: readonly TrackTailAutomationLane[];
    modulatorPlans: readonly (TailModulatorPlan & { targetTrackId: string })[];
    routeLatencyInput: LatencyCompensationInput;
}) {
    const { track, tailForDeviceType, hostedTails, automationLanes, modulatorPlans, routeLatencyInput } = params;
    const routing = projectRouting(track, hostedTails.engineSampleRate, routeLatencyInput);
    if (track.freezeState.status !== 'frozen') {
        return {
            ...routing,
            devices: projectDevices({ track, tailForDeviceType, hostedTails, automationLanes, modulatorPlans }),
        };
    }

    const baked = resolveFrozenBufferTail(track.freezeState.renderSettings);
    if (baked.known) {
        return { ...routing, devices: [], bakedTailSeconds: baked.seconds };
    }

    // Unknown baked tail. The device chain is a proxy — freeze bypasses the
    // chain but does not delete it — yet the chain can equally fail to answer:
    // an empty insert list, every device bypassed, or devices that declare no
    // tail all sum to zero. Those are "cannot answer", not "genuinely no tail",
    // and collapsing the two is what reserved nothing for a decaying buffer.
    //
    // So the proxy is floored, never trusted downward.
    // `uncappedSeconds`, not `seconds`: a chain that already exceeds the ceiling
    // would otherwise re-enter as exactly the ceiling, and the outer clamp check
    // (`> MAX_AUTO_TAIL_SECONDS`) would read false for a truncated estimate.
    const chainOnly = estimateRenderTailSeconds([
        {
            devices: projectDevices({ track, tailForDeviceType, hostedTails, automationLanes, modulatorPlans }),
        },
    ]).uncappedSeconds;
    return {
        ...routing,
        devices: [],
        bakedTailSeconds: Math.max(chainOnly, baked.atLeastSeconds),
    };
}

/**
 * Read the current project tracks and return the longest device-chain tail.
 *
 * This is the seam that carries each device's declared tail from its
 * descriptor into the pure estimator, and the place where project truth —
 * mute, freeze, disable, routing — decides which chains count at all. The
 * estimator is pure and sees only device lists, so it cannot make that call.
 */
export function getAutoDetectedTailSeconds({
    tailForDeviceType,
    hostedTailSamplesByInstanceId,
    engineSampleRate,
    honorMuted,
    tracks: explicitTracks,
    soloMode: explicitSoloMode,
    automationLanes = [],
    modulatorPlans = [],
}: GetAutoDetectedTailSecondsInput): ReturnType<typeof estimateRenderTailSeconds> {
    const hostedTails = { hostedTailSamplesByInstanceId, engineSampleRate };
    const tracks = explicitTracks ?? trackStore.value?.tracks ?? [];
    const busIds = new Set(tracks.filter((track) => track.kind === 'bus').map((track) => track.id));
    const renderable = tracks.filter((track) => !track.disabled && shouldCreateOfflineStrip(track));
    const routeLatencyInput = buildRouteLatencyInput(tracks);

    if (!honorMuted) {
        // Stems carry the session's full content: `exportStems` builds strips
        // with `honorMuted: false`, so mute and solo change nothing about which
        // chains run and every renderable track keeps its tail.
        return estimateRenderTailSeconds(
            renderable.map((track) =>
                projectTrack({
                    track,
                    tailForDeviceType,
                    hostedTails,
                    automationLanes,
                    modulatorPlans,
                    routeLatencyInput,
                })
            )
        );
    }

    // Audibility is not re-derived here. `deriveEffectiveAudibility` is the same
    // computation the mixdown itself consumes, and it already answers cases a
    // local mute check gets wrong — PFL solo clears mute unconditionally, so a
    // muted-and-soloed track renders in full. A second implementation of "is
    // this audible" would drift from the render exactly there.
    const stripTrackIds = new Set(
        renderable
            .filter((track) => tracks.filter((candidate) => candidate.id === track.id).length === 1)
            .map((track) => track.id)
    );
    const { audibleByTrackId, soloGatedByTrackId } = deriveEffectiveAudibility({
        tracks,
        soloMode: explicitSoloMode ?? soloModeStore.value?.soloMode ?? 'sip',
        stripTrackIds,
    });

    const contributing = renderable.filter((track) => {
        if (audibleByTrackId.get(track.id) ?? !track.muted) {
            return true;
        }
        // Solo-in-place means "play only the soloed tracks", so a gated track
        // feeds nothing at all, sends included.
        if (soloGatedByTrackId.get(track.id) ?? false) {
            return false;
        }
        // A frozen buffer is wired to `trackGainNode` — the fader — which sits
        // downstream of `preFaderTap`, so it bypasses the device chain and the
        // tap the exception below depends on. Frozen and pre-fader-audible are
        // mutually exclusive; a muted frozen track reaches the mix by neither
        // path.
        if (track.freezeState.status === 'frozen') {
            return false;
        }

        // Silenced by its own mute, but `postFaderGain` sits downstream of the
        // pre-fader send tap, so a cue send keeps feeding its bus and stays
        // audible. Post-fader-only sends sit after the mute and carry nothing.
        return track.sends.some((send) => send.preFader && busIds.has(send.busId));
    });

    return estimateRenderTailSeconds(
        contributing.map((track) =>
            projectTrack({ track, tailForDeviceType, hostedTails, automationLanes, modulatorPlans, routeLatencyInput })
        )
    );
}
