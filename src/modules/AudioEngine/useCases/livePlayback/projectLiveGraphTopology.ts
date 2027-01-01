/**
 * Project truth as one live `AudioGraphCommand` batch (#3066, D3.c.4a).
 *
 * The first production producer of live graph commands. It speaks the same
 * vocabulary the desktop export already speaks
 * (`offlineRender/renderOfflineWithNativeEngine.ts`) and decides routing with
 * its law (`resolveOutputTarget`), because a second precedence for "which of
 * master, a bus or a track does this output id name" is how the live and the
 * bounced mix start disagreeing about where a strip goes.
 *
 * ── What this slice produces, and what it deliberately does not ───────────
 *
 * **Topology**: one strip per live track and bus, carrying its mixer state and
 * its device chain in project order, then its output route and its sends.
 *
 * **A monitor mode**, ahead of all of it. It is not topology, but it belongs
 * in this batch and only here: the batch applies whole at one block boundary,
 * so an engine can never render a block holding this session's material
 * without also holding the mode that says whether that material may be heard.
 *
 * **The programme**, projected by `projectLiveGraphProgramme` and emitted here
 * as `schedule-clip` after the routes, because a playback names a strip that
 * has to exist by the time it is read. An audible session emits only the
 * playbacks of the strips it carries: the strips it does not carry are the ones
 * Web Audio is still sounding, and scheduling those on both engines is a
 * doubled mix. A shadowed session emits the whole programme instead, because
 * nothing it holds can be heard — the device callback writes true zeros however
 * full the timeline is (`crates/daw-engine/src/audio_thread.rs`,
 * `DeviceRenderer`), which is what made scheduling a real programme safe before
 * any of it was audible (#3123). What starting the engine *also* changes is
 * plugin hosting: `load_plugin` takes its engine-owned branch only while an
 * engine runs, and until one does it warns that the plugin will not process
 * audio (`crates/sourdaw-native/src/commands/plugins.rs`).
 *
 * **No tempo or time signature.** `set-transport` here carries `playing` and
 * the song position and nothing else — the field split the native transport
 * ownership law draws (`crates/sourdaw-native/src/commands/graph.rs`): tempo
 * and time signature are a different native command with a different producer.
 *
 * ── Which strips this engine is the carrier for ───────────────────────────
 *
 * Playback is carried by two engines at once while the native one is still
 * growing, and which of them sounds a given track is decided per strip by the
 * carrier law in `stripCarriers.ts`. That module holds the whole rule — its
 * ordering, its reasons, and its recursion over routes and sends — and this
 * producer only applies the answer.
 *
 * The split is per strip rather than one global master switch because a single
 * project mixes both kinds. A synth or a WASM built-in has no native body, so a
 * switch that put the whole mix on the native engine would silence those
 * tracks; a switch back would silence every external plugin, which only the
 * native engine hosts. Only a per-strip answer lets the two play together.
 *
 * `contributesAudio` on a track strip is exactly that answer
 * ({@link AudioGraphCreateTrackStripCommand}), and it is the single record of
 * it: the session reads the carried set back off the `create-track-strip`
 * commands carrying `contributesAudio: true`, so the flag this batch states and
 * the Web Audio exits the session closes cannot disagree. The native mapper
 * reads the flag as permission to *refuse* — `map_device` fails the whole batch
 * when it is true and any device on the strip has no native body
 * (`crates/sourdaw-native/src/commands/graph.rs`) — which is the other half of
 * why the law only calls a strip native when it can build every device on every
 * path out of it.
 *
 * A bus strip is always `false`. Buses are shared between the carriers: a
 * native-carried track feeds the native bus while a web-carried one feeds the
 * Web Audio bus of the same name, and the two sum at the hardware output. A bus
 * that claimed to contribute audio would put its own chain on the whole-batch
 * refusal path for material it does not itself play.
 *
 * ── Bus fidelity ──────────────────────────────────────────────────────────
 *
 * A native bus strip holds the same mixer state a track strip does: fader,
 * pan, mute, solo gate, and pre- and post-fader send taps. The producer sends
 * the project's real values, and a bus's sends travel on `add-send` exactly as
 * a track's do.
 */

import { findActiveVcaTrack, type Track } from '#/modules/Arrangement/stores';

import {
    type AudioGraphAddSendCommand,
    type AudioGraphCommand,
    type AudioGraphDeviceChain,
    type AudioGraphStripState,
} from '../../models/AudioGraphBackend';
import { panLawState } from '../engineAccess/panLawState';
import { buildActiveVcaTrackCommands } from '../offlineRender/buildActiveVcaTrackCommands';
import { collectDisabledOutputSinks } from '../offlineRender/collectDisabledOutputSinks';
import { createDisabledSinkStripCommand } from '../offlineRender/createDisabledSinkStripCommand';
import { expandRoutingStripIds } from '../offlineRender/expandRoutingStripIds';
import { resolveOutputTarget } from '../offlineRender/resolveOutputTarget';

import { projectDeviceForNativeBody } from './projectDeviceForNativeBody';
import { type LiveGraphProgramme } from './projectLiveGraphProgramme';
import { projectStripCarriers, type StripCarrier } from './stripCarriers';

export type LiveGraphTransportState = Readonly<{
    playing: boolean;
    /** Absolute position on the engine's clock, in seconds. */
    positionSeconds: number;
}>;

/**
 * Whether this session's engine is allowed to reach the speakers.
 *
 * `shadowed` is a rendering engine that contributes nothing audible — the
 * state a native session runs in while Web Audio is the product path, and the
 * one that makes scheduling a real programme safe before the cutover.
 * `audible` is the cutover itself.
 */
export type LiveGraphMonitorMode = 'shadowed' | 'audible';

export type LiveGraphTopologyInput = Readonly<{
    /** Every track and bus the live engine builds a strip for, in project order. */
    stripTracks: readonly Track[];
    /**
     * Every track in the project, in project order, including tracks with no
     * live strip. Fed straight through to the carrier law, which reads the
     * Toaster pad-ordinal binding over this list rather than `stripTracks`
     * because routing binds pads over the same full list.
     */
    projectTracks: readonly Track[];
    /**
     * The strips the solo law is currently silencing. Distinct from `muted`
     * because the gates sit on opposite sides of the pre-fader send tap, which
     * is the whole reason the contract carries two.
     */
    soloGatedTrackIds: ReadonlySet<string>;
    /** Strips whose direct output is muted while keeping send feeders open. */
    directOutputMutedTrackIds?: ReadonlySet<string>;
    /** Per-feeder send bus allowlist when solo send-audition is active. */
    allowedSendBusIdsByTrackId?: ReadonlyMap<string, ReadonlySet<string>>;
    /** A track's VCA group master as a plain multiplier; absent means `1`. */
    vcaMultiplierByTrackId: ReadonlyMap<string, number>;
    /**
     * The instances the native engine currently owns, from {@link readAttachedEngineInstanceIds}.
     *
     * The only thing that gives an `external-plugin` device a native body: the
     * mapper splices in an engine-owned instance and has nothing to splice for
     * one the engine has not taken. See the header for why this is state read
     * per batch rather than a property of the device.
     */
    attachedInstanceIds: ReadonlySet<string>;
    transport: LiveGraphTransportState;
    /** Whether this session's engine may reach the speakers at all. */
    monitor: LiveGraphMonitorMode;
    /**
     * Where the master fader stands, as a clamped linear amplitude.
     *
     * A strip this engine carries leaves through the native device and never
     * crosses the Web Audio master fader, so the level has to travel with the
     * topology or the two carriers play the same project at two levels.
     */
    masterGain: number;
    /** What each strip plays, from {@link projectLiveGraphProgramme}. */
    programme: LiveGraphProgramme;
    /** Tracks with current live input intent. */
    inputMonitoredTrackIds: ReadonlySet<string>;
    /** Tracks with authority to monitor the native default input in this batch. */
    nativeMonitoredTrackIds?: ReadonlySet<string>;
}>;

function stripState(input: {
    track: Track;
    projectTracks: readonly Track[];
    soloGatedTrackIds: ReadonlySet<string>;
    directOutputMutedTrackIds?: ReadonlySet<string>;
    vcaMultiplierByTrackId: ReadonlyMap<string, number>;
}): AudioGraphStripState {
    const { track, projectTracks, soloGatedTrackIds, directOutputMutedTrackIds, vcaMultiplierByTrackId } = input;
    const activeVca = findActiveVcaTrack(track.vcaGroupId, projectTracks);
    const vcaMultiplier = activeVca ? 1 : (vcaMultiplierByTrackId.get(track.id) ?? 1);
    const state: {
        gain: number;
        pan: number;
        muted: boolean;
        soloGated: boolean;
        soloGateAuthoritative?: boolean;
        directOutputMuted?: boolean;
        vcaMultiplier: number;
        soloed?: boolean;
        soloSafe?: boolean;
        vcaId?: string | null;
    } = {
        gain: track.gain,
        pan: track.pan,
        muted: track.muted,
        soloGated: soloGatedTrackIds.has(track.id),
        soloGateAuthoritative: true,
        vcaMultiplier,
    };
    if (directOutputMutedTrackIds?.has(track.id)) {
        state.directOutputMuted = true;
    }
    if (track.soloed) {
        state.soloed = true;
    }
    if (track.kind === 'master' || track.soloSafe) {
        state.soloSafe = true;
    }
    if (activeVca) {
        state.vcaId = activeVca.id;
    }
    return state;
}

function createStripCommand(input: {
    track: Track;
    state: AudioGraphStripState;
    programme: LiveGraphProgramme;
    carriers: ReadonlyMap<string, StripCarrier>;
}): AudioGraphCommand {
    const { track, state, programme, carriers } = input;
    // A bake replaces the chain rather than feeding it — see the header.
    const devices: AudioGraphDeviceChain = programme.bakedStripIds.has(track.id)
        ? []
        : track.devices.map((device) => projectDeviceForNativeBody(device));
    // Live playback always honours a mute the engineer pressed; only an
    // export chooses otherwise, and only for stems.
    const shared = { name: track.name, state, devices, honorMuted: true } as const;
    if (track.kind === 'bus') {
        return { kind: 'create-bus-strip', busId: track.id, ...shared, contributesAudio: false };
    }
    const baseCommand = {
        kind: 'create-track-strip' as const,
        trackId: track.id,
        ...shared,
        contributesAudio: carriers.get(track.id)?.carrier === 'native',
    };
    if (track.kind === 'master') {
        return { ...baseCommand, bypassPanLaw: true };
    }
    return baseCommand;
}

/**
 * The sends the native graph has a path for, from a track or a bus alike.
 *
 * A send naming no built bus is dropped rather than sent, because the mapper
 * refuses the *whole* batch over it and a declined batch is a play button that
 * starts no engine at all. `admittedSendBusIds.ts` states the same admission
 * as a standalone predicate for `projectLiveAutomationWrites.ts`'s own
 * admission of send-level automation targets, so a send this function drops
 * carries no `add-send` command and a lane automating it receives no writes
 * either.
 */
function sendCommands(input: {
    track: Track;
    busStripIds: ReadonlySet<string>;
    allowedSendBusIdsByTrackId?: ReadonlyMap<string, ReadonlySet<string>>;
}): AudioGraphCommand[] {
    const { track, busStripIds, allowedSendBusIdsByTrackId } = input;
    const allowedBusIds = allowedSendBusIdsByTrackId?.get(track.id);
    return track.sends
        .filter((send) => busStripIds.has(send.busId))
        .map((send): AudioGraphCommand => {
            const command: AudioGraphAddSendCommand = {
                kind: 'add-send',
                trackId: track.id,
                busId: send.busId,
                tap: send.preFader ? 'pre-fader' : 'post-fader',
                level: send.level,
            };
            if (allowedBusIds !== undefined && !allowedBusIds.has(send.busId)) {
                return { ...command, soloGated: true };
            }
            return command;
        });
}

function routingCommands(input: {
    track: Track;
    sendBusStripIds: ReadonlySet<string>;
    routingBusStripIds: ReadonlySet<string>;
    routingTrackStripIds: ReadonlySet<string>;
    allowedSendBusIdsByTrackId?: ReadonlyMap<string, ReadonlySet<string>>;
}): AudioGraphCommand[] {
    const { track, sendBusStripIds, routingBusStripIds, routingTrackStripIds, allowedSendBusIdsByTrackId } = input;
    return [
        {
            kind: 'set-track-output',
            trackId: track.id,
            target: resolveOutputTarget({
                outputId: track.outputId,
                busStripIds: routingBusStripIds,
                trackStripIds: routingTrackStripIds,
            }),
        },
        ...sendCommands({ track, busStripIds: sendBusStripIds, allowedSendBusIdsByTrackId }),
    ];
}

/**
 * One batch's worth of commands, in application order.
 *
 * The monitor mode first, because nothing after it may be audible before it is
 * stated. Then the transport, because `set-transport` is a *locate*: the native
 * mapper follows it with a `SeekFrames`, and a seek cancels every mixer write
 * stamped at or past the frame it lands on (`RampedParam::cancel_from` in
 * `crates/daw-engine/src/timeline.rs`). A strip states its fader, pan and send
 * levels as writes stamped at frame 0, so a transport emitted *after* the
 * strips locates to the session's position and drops the whole mix on its way
 * — every strip left at the engine's default. Locating first is the only order
 * under which the state a strip declares survives the batch that declares it.
 *
 * The master level rides in the same opening group, behind the monitor gate: it
 * is what every strip in this batch will be heard through, so it is stated
 * before anything can sound. Its position in the batch is otherwise free — the
 * engine takes it as a target for a smoother rather than as a stamped write, so
 * no locate can cancel it and no order can strand it.
 *
 * Then every strip before any route, because a send names a bus that has to
 * exist by the time it is read; then the programme, which names a strip for the
 * same reason. Clip placement is in absolute timeline frames and a seek touches
 * no clip, so nothing in the programme depends on following the locate.
 *
 * The batch applies whole, at one block boundary, so the engine never renders a
 * block holding this session's material without also holding its monitor mode.
 */
function buildTopologyStrips({
    stripTracks,
    projectTracks,
    disabledSinks,
    soloGatedTrackIds,
    directOutputMutedTrackIds,
    vcaMultiplierByTrackId,
    programme,
    carriers,
}: {
    stripTracks: readonly Track[];
    projectTracks: readonly Track[];
    disabledSinks: readonly Track[];
    soloGatedTrackIds: ReadonlySet<string>;
    directOutputMutedTrackIds?: ReadonlySet<string>;
    vcaMultiplierByTrackId: ReadonlyMap<string, number>;
    programme: LiveGraphProgramme;
    carriers: ReadonlyMap<string, StripCarrier>;
}): readonly AudioGraphCommand[] {
    return [
        ...buildActiveVcaTrackCommands(projectTracks, stripTracks),
        ...stripTracks.map((track) =>
            createStripCommand({
                track,
                state: stripState({
                    track,
                    projectTracks,
                    soloGatedTrackIds,
                    directOutputMutedTrackIds,
                    vcaMultiplierByTrackId,
                }),
                programme,
                carriers,
            })
        ),
        ...disabledSinks.map(createDisabledSinkStripCommand),
    ];
}

function buildTopologyRoutes({
    stripTracks,
    disabledSinks,
    sendBusStripIds,
    routingBusIds,
    routingTrackIds,
    allowedSendBusIdsByTrackId,
}: {
    stripTracks: readonly Track[];
    disabledSinks: readonly Track[];
    sendBusStripIds: ReadonlySet<string>;
    routingBusIds: ReadonlySet<string>;
    routingTrackIds: ReadonlySet<string>;
    allowedSendBusIdsByTrackId?: ReadonlyMap<string, ReadonlySet<string>>;
}): readonly AudioGraphCommand[] {
    return [
        ...stripTracks.flatMap((track) =>
            routingCommands({
                track,
                sendBusStripIds,
                routingBusStripIds: routingBusIds,
                routingTrackStripIds: routingTrackIds,
                allowedSendBusIdsByTrackId,
            })
        ),
        ...disabledSinks.map((sink): AudioGraphCommand => ({
            kind: 'set-track-output',
            trackId: sink.id,
            target: { kind: 'master' },
        })),
    ];
}

export function projectLiveGraphTopology(input: LiveGraphTopologyInput): readonly AudioGraphCommand[] {
    const {
        stripTracks,
        projectTracks,
        soloGatedTrackIds,
        directOutputMutedTrackIds,
        allowedSendBusIdsByTrackId,
        vcaMultiplierByTrackId,
        attachedInstanceIds,
        transport,
        monitor,
        masterGain,
        programme,
        inputMonitoredTrackIds,
        nativeMonitoredTrackIds,
    } = input;

    const busStripIds = new Set(stripTracks.filter((track) => track.kind === 'bus').map((track) => track.id));
    const trackStripIds = new Set(stripTracks.filter((track) => track.kind !== 'bus').map((track) => track.id));
    const disabledSinks = collectDisabledOutputSinks(stripTracks, projectTracks);
    const { routingBusIds, routingTrackIds } = expandRoutingStripIds(busStripIds, trackStripIds, disabledSinks);
    const carriers = projectStripCarriers({
        stripTracks,
        projectTracks,
        attachedInstanceIds,
        programme,
        inputMonitoredTrackIds,
        nativeMonitoredTrackIds,
    });
    // A shadowed engine cannot double anything, so it takes the whole
    // arrangement; an audible one takes only what Web Audio has stopped
    // sounding for it.
    const schedulesStrip = (trackId: string): boolean =>
        monitor === 'shadowed' || carriers.get(trackId)?.carrier === 'native';

    const strips = buildTopologyStrips({
        stripTracks,
        projectTracks,
        disabledSinks,
        soloGatedTrackIds,
        directOutputMutedTrackIds,
        vcaMultiplierByTrackId,
        programme,
        carriers,
    });
    const routes = buildTopologyRoutes({
        stripTracks,
        disabledSinks,
        sendBusStripIds: busStripIds,
        routingBusIds,
        routingTrackIds,
        allowedSendBusIdsByTrackId,
    });
    const inputMonitors: AudioGraphCommand[] = [];
    if (monitor === 'audible') {
        for (const trackId of nativeMonitoredTrackIds ?? []) {
            if (carriers.get(trackId)?.carrier === 'native') {
                inputMonitors.push({ kind: 'set-track-input-monitoring', trackId, enabled: true });
            }
        }
    }
    // Walked in project order rather than over the programme's own map, so the
    // command stream's order is the arrangement's and not a hash iteration.
    const playbacks = stripTracks
        .filter((track) => schedulesStrip(track.id))
        .flatMap((track) =>
            (programme.playbacksByStripId.get(track.id) ?? []).map((playback): AudioGraphCommand => ({
                kind: 'schedule-clip',
                playback,
            }))
        );

    return [
        { kind: 'set-monitor-shadow', shadowed: monitor === 'shadowed' || inputMonitors.length > 0 },
        {
            kind: 'set-transport',
            playing: transport.playing,
            positionSeconds: transport.positionSeconds,
        },
        { kind: 'set-master-gain', gain: masterGain },
        { kind: 'set-pan-law', panLawDb: panLawState.panLawDb, smoothed: false },
        ...strips,
        ...routes,
        ...inputMonitors,
        ...playbacks,
    ];
}
