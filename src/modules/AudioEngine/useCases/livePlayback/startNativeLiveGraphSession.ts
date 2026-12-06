/**
 * Start the native engine and give it the session's topology (#3066, D3.c.4a).
 *
 * The native engine has no start command: `apply_graph_commands` boots it on
 * the first batch (#1984), so *this* is the start. What the engine gains from
 * running is plugin hosting — `load_plugin` takes its engine-owned branch only
 * while an engine exists, and otherwise warns that the instance will not
 * process audio. Since #3564 it also gains the mix, for the strips it can
 * actually host: a session starts audible, and every track the carrier law
 * (`stripCarriers.ts`) calls native is sounded here and gated shut at its Web
 * Audio exits. Every other track stays on Web Audio exactly as before, so the
 * two engines never sound the same track and never leave one silent.
 *
 * ── Naming the carried strips, and when ───────────────────────────────────
 *
 * The carried set is read back off the batch that was actually sent — the
 * `create-track-strip` commands carrying `contributesAudio: true` — so the flag
 * the engine acts on and the gates Web Audio closes have one source.
 *
 * Without a NAM model it is stated *optimistically*, before the batch is
 * applied, and that direction is deliberate. Web Audio keeps rendering every strip whatever the
 * gates say, so a decline reopens them in place with no gap in its own stream;
 * waiting for the apply would instead leave the strips ungated across the whole
 * bridge round trip while the native engine was already sounding them, which is
 * a doubled mix a listener hears. Every path that ends without an audible
 * session therefore clears the set again, and the attach re-send restates it
 * because binding an instance can move a strip from web to native.
 * A NAM start keeps Web Audio sounding through model readback and roll
 * preparation, then claims the rebound strips immediately before the roll IPC.
 *
 * ── Material before the batch that names it ───────────────────────────────
 *
 * A `schedule-clip` carries a sample identity, not PCM, and the native side
 * refuses one whose sample the pool does not hold — whole-batch, so a single
 * unregistered buffer costs the session every strip. Registration therefore
 * happens inside the backend before native admission under its exact consumer
 * lease. Priming makes decoded bytes available early; the native receipt
 * decides whether another shipment is needed.
 *
 * ── Why the topology can go out twice ─────────────────────────────────────
 *
 * `apply_graph_commands` captures the engine's plugin lookup before it maps the
 * batch and attaches dormant instances behind the fence, so the batch that
 * attaches an instance is mapped while the engine does not yet hold it and its
 * strip is built with no body for that device
 * (`a_plugin_attached_by_a_batch_binds_on_the_next_one`). One further batch is
 * what binds it. So when the topology reports attachments, this sends the
 * topology once more — rebuilt against the attach state those reports created,
 * with the same transport, monitor and programme — and the session is the
 * second batch's.
 *
 * Exactly one re-send, and only while parked. A `replaceTopology` batch tears
 * every strip down inside one fence (`GraphRegistry::take_topology_down`), so
 * it must never be sent to a rolling engine; both batches here go out with
 * `playing: false`, ahead of the maps and the roll, which is what makes the
 * teardown inaudible. Bounding it at one is not an optimisation either: a
 * second re-send would be a loop whose fixed point is whatever the engine
 * happens to attach next, and the batch that carries the rest is the roll,
 * which reports through `reportAttachedPlugins` like every other route. An
 * instance attached late therefore waits for the next play, and splicing or
 * releasing one mid-roll is #3575's work.
 *
 * A re-send the engine *refuses* costs the binding and nothing else. `map_batch`
 * builds its mapping on a clone of the registry and commits it only on success,
 * so a refused batch leaves the first one's topology installed — and a session
 * discarded over it would leave the engine parked with the whole project
 * mirrored while `hasLiveNativeGraphSession` says there is nothing to stop,
 * reposition or re-map. So a refusal is logged and the session stands on the
 * first batch. A *partially applied* re-send is the opposite case: the graph is
 * neither topology, and that one is discarded.
 *
 * ── Declining is an outcome, not a failure ────────────────────────────────
 *
 * A browser has no bridge, a desktop build whose addon cannot answer has no
 * engine, and a project the native registry refuses to hold has no topology it
 * can mirror. All three decline with the reason, and the caller carries on with
 * Web Audio exactly as before — which is why the caller can fire this without
 * waiting for it. Narrowing the refusals into gates the app checks up front is
 * the parity slice's work, not this one's: today a refusal costs one bridge
 * round trip and leaves the engine unstarted, which is the same place the app
 * was already in.
 */

import { logger } from '#/infra/logger/appLogger';
import { trackStore, type Track } from '#/modules/Arrangement/stores';
import { notifyUser } from '#/utils/Notification/notifyUser';

import {
    type AudioGraphApplyResult,
    type AudioGraphCommand,
    type AudioGraphStripReport,
} from '../../models/AudioGraphBackend';
import { type EngineTransportMaps } from '../../models/EngineTransportPosition';
import { type NativeRecordingGeometry, type NativeRecordingRootWitness } from '../../models/NativeRecordingCapture';
import { setEngineTransportMaps } from '../../repositories/engineTransport/setEngineTransportMaps';
import { type createNativeLiveGraphBackend } from '../../repositories/nativeGraph/createNativeLiveGraphBackend';
import { type NativeGraphTransport } from '../../repositories/nativeGraph/nativeGraphTransport';
import { nativeTimelineMaterialLeases } from '../../repositories/nativeGraph/nativeTimelineMaterialLeases';
import { probeNativeGraphTransport } from '../../repositories/nativeGraph/probeNativeGraphTransport';
import { getAudioContext } from '../engineAccess/getAudioContext';

import { armNativeLiveAutomationWriter } from './armNativeLiveAutomationWriter';
import { armNativeLiveMidiWriter } from './armNativeLiveMidiWriter';
import { claimCarriedStrips } from './claimCarriedStrips';
import { clearNativeChains } from './clearNativeChains';
import { clipProgrammeSource } from './clipProgrammeSource';
import { disarmNativeLiveAutomationWriter } from './disarmNativeLiveAutomationWriter';
import { disarmNativeLiveMidiWriter } from './disarmNativeLiveMidiWriter';
import { invalidateNativeAuditionMonitoring } from './invalidateNativeAuditionMonitoring';
import { isHostedPluginDevice } from './isHostedPluginDevice';
import { latchedPedalCommands } from './latchedPedalCommands';
import { nativeLiveGraphSession, queueOnNativeLiveGraphSession } from './nativeLiveGraphSessionState';
import { nativeRecordingCaptureClockState } from './nativeRecordingCaptureClock';
import { prepareNativeSessionStart } from './prepareNativeSessionStart';
import { type LiveGraphProgramme } from './projectLiveGraphProgramme';
import { type LiveGraphMonitorMode } from './projectLiveGraphTopology';
import { projectRollPosition } from './projectRollPosition';
import { readAttachedEngineInstanceIds } from './readAttachedEngineInstanceIds';
import { readSessionProgramme } from './readSessionProgramme';
import { replaceNativeChains } from './replaceNativeChains';
import { reportAttachedPlugins } from './reportAttachedPlugins';
import { restoreNativeChains } from './restoreNativeChains';
import { nativeInputMonitorTrackIds, waitForNativeInputMonitor } from './waitForNativeInputMonitor';
import { sendNativeGrinderNeuralPatch } from './sendNativeGrinderNeuralPatch';
import { startNativeEnginePlayheadFeed } from './startNativeEnginePlayheadFeed';
import { projectStripCarriers, type StripCarrier } from './stripCarriers';
import { startNativeEngineLivenessWatch } from './watchNativeEngineLiveness';
import { watchNativePluginAttachments } from './watchNativePluginAttachments';

/**
 * What a session runs at unless a caller asks for the shadow.
 *
 * Audible is the product state: the native engine sounds every strip the
 * carrier law says it can host, and Web Audio's exits for those strips are
 * gated shut. The shadow stays reachable for callers that want a rendering
 * engine that reaches nobody — the sample prime, harnesses, and the specs that
 * observe a whole programme on the wire.
 */
const DEFAULT_MONITOR: LiveGraphMonitorMode = 'audible';

/**
 * What the Web Audio transport is doing while this session starts.
 *
 * Both kinds answer one question, and the roll is aimed by the answer: when did
 * Web Audio stand at {@link StartNativeLiveGraphSessionInput.positionSeconds}
 * on the audio context clock — the clock the scheduler integrates to advance
 * the playhead. `rolling` answers it up front, because it was already sounding
 * before it asked. `held` answers it late, because the answer does not exist
 * yet when the start is requested.
 *
 * `held` says the caller is holding the Web Audio transport start for this
 * session's answer. While the hold stands, `webAudioRollingSince` returns
 * `null`: nothing has sounded, so the engine rolls at `positionSeconds` with no
 * locate and the material standing there is this session's to deliver. A caller
 * that gives the hold up — `startSchedulerWhenNativeSessionSettles` does when
 * its cap fires on a start slower than the cap — starts Web Audio at
 * `positionSeconds` and the reader then returns the context instant it did so,
 * from which the roll projects exactly as a `rolling` one does. Without that,
 * the engine would roll at the parked position while Web Audio had been rolling
 * for the rest of the cap, and it would stay that far behind for the whole play.
 *
 * `rolling` says Web Audio has been rolling since `positionSeconds` was read,
 * at `anchoredAtContextSeconds`. The roll is projected to where Web Audio has
 * reached by the time it is sent ({@link projectRollPosition}) and locates
 * there, because the listener is already past the position the start was asked
 * for.
 *
 * A required union rather than an optional anchor: which of the two a caller is
 * has to be a stated decision, never a forgotten one. An absent anchor would
 * silently pick `held` for whoever left it out, and the caller most likely to
 * leave it out is the mid-play re-arm — the one caller whose transport has been
 * rolling for seconds before it asks.
 */
export type NativeSessionTransport =
    | Readonly<{
          kind: 'held';
          /**
           * The context instant the caller gave the hold up and started Web
           * Audio at `positionSeconds`, or `null` while the hold still stands.
           */
          webAudioRollingSince: () => number | null;
      }>
    | Readonly<{ kind: 'rolling'; anchoredAtContextSeconds: number }>;

export type StartNativeLiveGraphSessionInput = Readonly<{
    recordingGeometry?: NativeRecordingGeometry;
    recordingOwner?: NativeRecordingRootWitness;
    /** Where playback begins, on the engine's clock. */
    positionSeconds: number;
    /**
     * Whether the Web Audio transport is waiting for this session or already
     * rolling past it. See {@link NativeSessionTransport}.
     */
    transport: NativeSessionTransport;
    /**
     * The arrangement's tempo map, meter map and loop region, already projected
     * into engine coordinates.
     *
     * Passed in rather than read here because the arrangement owns them: this
     * module owns the shape the engine reads, not what the timeline says.
     */
    transportMaps: EngineTransportMaps;
    /**
     * The frame grid this session's programme is placed on.
     *
     * Passed in for the same reason `transportMaps` is: the clock belongs to
     * whoever owns the transport, and every beat in the batch is rounded onto
     * this grid (`projectPpqEndpoints`). A session projected on one rate and an
     * export bounced on another place the same clip on the same sample only
     * when both are told which grid to use.
     */
    sampleRate: number;
    /**
     * Whether this session's engine may reach the speakers.
     *
     * Absent means {@link DEFAULT_MONITOR}, which is `audible`: the transport
     * asks for nothing here. An explicit `shadowed` is for a caller that wants
     * the engine to hold this session's material without sounding any of it.
     */
    monitor?: LiveGraphMonitorMode;
}>;

export type NativeLiveGraphSessionResult =
    | Readonly<{ outcome: 'started'; runtimeRevision: number; reports: readonly AudioGraphStripReport[] }>
    | Readonly<{ outcome: 'declined'; reason: string }>;

type PreparedSession = Extract<ReturnType<typeof prepareNativeSessionStart>, { outcome: 'prepared' }>;

function claimInitialNativeCarriers(prepared: PreparedSession): void {
    if (prepared.waitsForModels || nativeInputMonitorTrackIds(prepared.firstCommands).length > 0) {
        return;
    }
    const audible = prepared.monitor === 'audible';
    claimCarriedStrips(audible ? carriedStripIds(prepared.firstCommands) : new Set(), prepared.firstCommands);
    if (audible) {
        replaceNativeChains(projectedChainReports(prepared.firstCommands));
    }
}

/**
 * The tracks this batch tells the engine to sound, read back off the batch
 * itself.
 *
 * One record of the split, rather than a second derivation beside the
 * producer's: whatever the engine was told to contribute is exactly what Web
 * Audio stops letting out.
 */
function carriedStripIds(commands: readonly AudioGraphCommand[]): ReadonlySet<string> {
    return new Set(
        commands.flatMap((command) =>
            command.kind === 'create-track-strip' && command.contributesAudio ? [command.trackId] : []
        )
    );
}

/**
 * Tell the musician the native engine did not start, once per distinct reason.
 *
 * Desktop only, and only past the availability probe: a browser build has no
 * native engine to miss, and saying so on every play would be noise about a
 * thing that is not wrong.
 */
function notifyNativeDecline(reason: string): void {
    const message =
        `Native audio engine did not start: ${reason}. ` +
        'Playing through Web Audio; external plugins are silent until it starts.';
    if (nativeLiveGraphSession.lastDeclineNotice === message) {
        return;
    }
    nativeLiveGraphSession.lastDeclineNotice = message;
    notifyUser(message, 'warning');
}

/**
 * Name every plugin this session will not be able to sound, and why.
 *
 * Only the native engine hosts an external plugin, so a plugin on a strip Web
 * Audio is carrying produces nothing at all — the Web Audio device in its place
 * is a pass-through. That is a silence with a cause, and a cause belongs in
 * front of the musician rather than in a console line nobody has open.
 */
function notifySilentHostedPlugins(input: {
    stripTracks: readonly Track[];
    carriers: ReadonlyMap<string, StripCarrier>;
}): void {
    const lines = input.stripTracks.flatMap((track) => {
        const carrier = input.carriers.get(track.id);
        if (carrier === undefined || carrier.carrier === 'native') {
            return [];
        }
        return track.devices
            .filter(isHostedPluginDevice)
            .map((device) => `"${device.name}" on "${track.name}": ${carrier.reason}`);
    });
    if (lines.length === 0) {
        return;
    }
    const message = ['Plugins silent until the native engine can host their tracks:', ...lines].join('\n');
    if (nativeLiveGraphSession.lastSilentPluginNotice === message) {
        return;
    }
    nativeLiveGraphSession.lastSilentPluginNotice = message;
    notifyUser(message, 'warning');
}

/**
 * Record which strips this batch carries, and say which plugins that silences.
 *
 * The two travel together because they are one reading of the carrier law: the
 * claim is what gates a carried strip's Web Audio twin out of the mix, and the
 * notice is what tells a musician why the plugin on a strip that stayed behind
 * produces nothing.
 */
function claimCarriersOf(input: {
    commands: readonly AudioGraphCommand[];
    stripTracks: readonly Track[];
    projectTracks: readonly Track[];
    attachedInstanceIds: ReadonlySet<string>;
    programme: LiveGraphProgramme;
    inputMonitoredTrackIds: ReadonlySet<string>;
}): void {
    claimCarriedStrips(carriedStripIds(input.commands), input.commands);
    notifySilentHostedPlugins({
        stripTracks: input.stripTracks,
        carriers: projectStripCarriers({
            stripTracks: input.stripTracks,
            projectTracks: input.projectTracks,
            attachedInstanceIds: input.attachedInstanceIds,
            programme: input.programme,
            inputMonitoredTrackIds: input.inputMonitoredTrackIds,
            nativeMonitoredTrackIds: new Set(nativeInputMonitorTrackIds(input.commands)),
        }),
    });
}

/**
 * Where this session's programme ends, on the engine clock.
 *
 * The bound a non-looping automation pass is written into. The session is the
 * only thing that knows it: automation past the last thing this engine plays
 * reaches nobody, and the programme is the record of what that is.
 */
function programmeEndSeconds(programme: LiveGraphProgramme): number {
    let end = 0;
    for (const playbacks of programme.playbacksByStripId.values()) {
        for (const playback of playbacks) {
            end = Math.max(end, playback.startTime + playback.durationSeconds);
        }
    }
    return end;
}

/**
 * Every device a batch builds a body for, addressed the way a controller
 * addresses one.
 *
 * A topology batch states a whole chain on the command that creates its strip,
 * and the mapper registers each of those devices as it maps that command — so
 * a strip's chain is where a session start's bodies come from, and a bare
 * `insert-device` is the same thing for a batch that edits a chain it already
 * built. Both are read here so one reading serves every topology this function
 * sends.
 *
 * What the batch *asked for*, not what the engine reports: the reports arrive
 * after the batch, and a pedal has to be inside it.
 */
function builtDeviceAddresses(
    commands: readonly AudioGraphCommand[]
): readonly Readonly<{ trackId: string; deviceId: string }>[] {
    return commands.flatMap((command) => {
        if (command.kind === 'create-track-strip') {
            return command.devices.map((device) => ({ trackId: command.trackId, deviceId: device.id }));
        }
        if (command.kind === 'create-bus-strip') {
            return command.devices.map((device) => ({ trackId: command.busId, deviceId: device.id }));
        }
        if (command.kind === 'insert-device') {
            return [{ trackId: command.trackId, deviceId: command.device.id }];
        }
        return [];
    });
}

/**
 * The chains the batch as built will create, as strip reports shaped for the
 * chain record (#4785).
 *
 * `applyTopologyBatch` records the engine's reports only once the apply has
 * landed, and a stop cleared the record before it, so the whole start window
 * read as strips with no chains and `isDeviceCarriedByNativeSession` answered
 * false to the write doors — an edit made while the start was in flight was
 * sent nowhere, and the engine rolled on with what the pre-edit projection had
 * carried. Reading the chains off the same commands the claim is read from
 * closes that window: the session's own writes queue behind the start on the
 * session chain and reach the engine right after the batch that builds the
 * devices they address. The first applied batch's reports replace this record
 * with engine truth; a device the mapper degrades between the two costs at
 * worst one write the engine refuses, never one it misapplies.
 */
function projectedChainReports(commands: readonly AudioGraphCommand[]): readonly AudioGraphStripReport[] {
    const chains = new Map<string, { kind: 'track' | 'bus'; deviceIds: string[] }>();
    for (const command of commands) {
        if (command.kind === 'create-track-strip') {
            chains.set(command.trackId, {
                kind: 'track',
                deviceIds: command.devices.map((device) => device.id),
            });
        } else if (command.kind === 'create-bus-strip') {
            chains.set(command.busId, {
                kind: 'bus',
                deviceIds: command.devices.map((device) => device.id),
            });
        }
    }
    const reports: AudioGraphStripReport[] = [];
    for (const [id, chain] of chains) {
        reports.push({ id, kind: chain.kind, deviceIds: chain.deviceIds });
    }
    return reports;
}

/**
 * What one whole-topology batch left behind.
 *
 * Three outcomes rather than two, because a caller with a topology already
 * installed has to know whether this batch touched it. `refused` is a batch the
 * engine never began: `map_batch` builds the mapping on a clone of the registry
 * and commits it only on success, so a `rejected` result leaves whatever was
 * installed exactly as it was — and so does material registration that never
 * reached an apply at all. `unreconciled` is the half-applied case, where the
 * graph is neither the batch's nor the one before it.
 */
type TopologyBatchOutcome =
    | Readonly<{
          outcome: 'applied';
          result: Extract<AudioGraphApplyResult, { application: 'applied' }>;
          commands: readonly AudioGraphCommand[];
      }>
    | Readonly<{ outcome: 'refused'; reason: string }>
    | Readonly<{ outcome: 'unreconciled'; reason: string }>;

/**
 * Send one whole-topology batch: its material, then the batch that names it,
 * then whatever it says it attached.
 *
 * Every topology a session sends goes through here, so the ordering contract
 * holds for a re-send exactly as it does for the first batch, and no route
 * drops an attach report. The registration is a memo lookup once the prime has
 * run (`primeNativeTimelineSamples`), which is what makes asking a second time
 * cost nothing.
 *
 * It replaces rather than adds. The native registry lives as long as the
 * process and has no remove-strip command, so an additive batch would collide
 * with its own strip ids the second time; replacing also means topology the
 * engineer changed between plays actually reaches the engine, rather than only
 * the transport doing so.
 *
 * Every body it builds comes up with its pedals raised, so the batch carries
 * the pedals the player is standing on behind the commands that build them
 * ({@link latchedPedalCommands}) rather than leaving them to a send behind this
 * task — the engine would render that round trip with the foot lifted. The
 * material registration reads the batch as projected: it looks for sample
 * material, and a controller carries none.
 */
async function applyTopologyBatch(input: {
    transport: NativeGraphTransport;
    backend: ReturnType<typeof createNativeLiveGraphBackend>;
    commands: readonly AudioGraphCommand[];
}): Promise<TopologyBatchOutcome> {
    const { backend } = input;
    const session = { backend: nativeLiveGraphSession.backend, epoch: nativeLiveGraphSession.rearmEpoch };
    const project = trackStore.value;
    const projected = input.commands.map((command): AudioGraphCommand => {
        if (command.kind !== 'set-monitor-shadow') {
            return command;
        }
        return { ...command, shadowed: command.shadowed || nativeLiveGraphSession.auditionOwner !== null };
    });
    const commands = [...projected, ...latchedPedalCommands(builtDeviceAddresses(input.commands))];
    watchNativePluginAttachments();
    const result = await backend.apply({ schemaVersion: 1, replaceTopology: true, commands });
    // A batch that starts the engine takes over the plugin instances loaded
    // before there was one — reported to their devices as loaded but processing
    // no audio, and corrected nowhere else. Reported before the session
    // bookkeeping, because a device told late has already been read as degraded.
    //
    // Ahead of the acceptance checks, as every other route reports, because the
    // native Crumbs attach pass runs *before* the batch is mapped: a batch the
    // ring or the mapper then refuses has still taken those instances and names
    // them. Judging acceptance first would drop the only report of an attach
    // this Play will get, leaving the sampler on Web Audio with the engine
    // holding it. The plugin half is unaffected — its attach is behind the
    // fence, and both `markAttachedInstances` and `spliceInstancesAttachedBy`
    // read applied answers only.
    reportAttachedPlugins(result);
    if (result.acceptance === 'rejected') {
        return { outcome: 'refused', reason: result.reason };
    }
    if (result.application !== 'applied') {
        return { outcome: 'unreconciled', reason: result.reason };
    }
    if (result.grinderModels?.length) {
        try {
            await sendNativeGrinderNeuralPatch({ kind: 'drain', backend, result, session });
            if (trackStore.value !== project) {
                return { outcome: 'refused', reason: 'Native NAM project changed during callback drain' };
            }
        } catch (error) {
            return { outcome: 'refused', reason: reasonOf(error) };
        }
    }
    // Replaced rather than merged: this batch tore every strip down inside its
    // own fence, so a strip missing from these reports is a strip the engine no
    // longer has, and a mirror addressing one must find nothing.
    replaceNativeChains(result.reports);
    return { outcome: 'applied', result, commands };
}

/**
 * Set the engine rolling, once its maps and loop region are installed.
 *
 * Its own admission rather than part of the topology batch: that batch is an
 * all-or-nothing fence, so a roll folded into it would have to be applied
 * before the region it is bounded by.
 *
 * A refused roll leaves the session standing and the handle open — the topology
 * is mirrored and plugin hosting is live, so stop, reposition and re-map all
 * keep working. What it does not leave standing is the carrier claim: a parked
 * engine renders no frame at all, so the strips it was handed have to go back
 * to Web Audio and the musician has to be told, or the take is silent on every
 * one of them. The caller does that (see {@link startNativeLiveGraphSession});
 * this function's part is to report the reason it did not roll. The playhead
 * feed meanwhile reports a parked transport and the cursor keeps the
 * scheduler's own clock.
 *
 * ── An unreadable answer is not a failed roll ─────────────────────────────
 *
 * `apply` reports a transport failure as `rejected` and throws only on an
 * answer it cannot read, which it decides *after* the command has crossed the
 * bridge. So a throw here says the roll may have taken effect, and the one
 * thing that must not happen is unwinding out of the session start: the caller
 * would reopen the Web Audio gates on strips a rolling engine is sounding, and
 * every one of them would be heard twice for the length of the take. The roll
 * is therefore undone here, and reported as a reason like any other parked
 * engine — the state is known again, and the caller's existing parked exit is
 * the correct handling of it.
 *
 * ── It locates only where the projection moved it ─────────────────────────
 *
 * The topology batch parked the engine at the position the start was asked for.
 * A `held` transport whose hold still stands leaves the roll aimed at that same
 * position — there is nothing for it to catch up to — so it never locates. A
 * `rolling` one, and a `held` one whose caller has since started Web Audio, aim
 * the roll at where Web Audio has reached since ({@link projectRollPosition}),
 * and the seek is what actually relocates the transport onto the live playhead.
 * So the roll locates exactly when the two positions differ.
 *
 * A locate is destructive: it seeks, and a seek cancels every queued mixer
 * write stamped at or past its frame, while every strip in the batch this roll
 * follows stated its fader, pan and send levels as writes at frame 0. Those
 * writes are behind any strictly later target, so a seek forward leaves them
 * standing. Where the two positions are equal — every held start, and a rolling
 * one whose context clock did not advance — the roll stays a non-locating roll:
 * that equal case is the one the #3066 wipe belongs to, where the seek would
 * land on frame 0 and erase the mix the topology batch had just declared.
 * `locate: false` is what keeps a roll a roll there ({@link
 * AudioGraphSetTransportCommand}).
 */
/**
 * Whether the engine is rolling, and the fence number of the roll that started
 * it — what a transport reading has to have reached before it describes this
 * session rather than the one it replaced.
 */
type RolledNativeTransport = Readonly<{
    rolling: boolean;
    provenAfterBatch: number | null;
    /** Why the engine did not roll, or `null` when it did. */
    reason: string | null;
}>;

function reasonOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function finalRollAdmission(
    validateModel: (() => void) | undefined,
    validateInput: (() => void) | undefined,
    claim: () => void
): Readonly<{ validate: () => void; claim: () => void }> | undefined {
    if (!validateModel && !validateInput) {
        return undefined;
    }
    return {
        validate: () => {
            validateModel?.();
            validateInput?.();
        },
        claim,
    };
}

function finalRollTransport(positionSeconds: number, priorPosition: number, opensInputMonitor?: boolean) {
    return {
        positionSeconds,
        locate: positionSeconds !== priorPosition,
        monitorShadowed: opensInputMonitor ? nativeLiveGraphSession.auditionOwner !== null : undefined,
    };
}

/**
 * Undo an optimistic carrier claim whose session start then threw.
 *
 * Everything that can still throw past the claim left the engine parked by
 * construction — the topology batches go out with `playing: false`, and an
 * unreadable roll answer is undone where it happens rather than unwound — so
 * reopening the gates here cannot double a mix the engine is already sounding.
 */
function abandonSessionStart(backend: ReturnType<typeof createNativeLiveGraphBackend>): void {
    claimCarriedStrips(new Set());
    nativeLiveGraphSession.audibleCarrier = false;
    nativeLiveGraphSession.programmeCarrier = false;
    // A topology batch may already have written its chains before the throw,
    // and they describe a graph this start is walking away from.
    clearNativeChains();
    if (nativeLiveGraphSession.backend !== backend) {
        // Thrown before this handle was adopted, so nothing else will ever
        // close it.
        backend.dispose();
    }
}

function captureNativeChains(): Parameters<typeof restoreNativeChains>[0] {
    return {
        nativeChainByStripId: nativeLiveGraphSession.nativeChainByStripId,
        grandBoulePreviewTargetsByStripId: nativeLiveGraphSession.grandBoulePreviewTargetsByStripId,
    };
}

/**
 * Settle the chain record a refused first batch leaves behind.
 *
 * The refusal changed nothing the engine holds, so the truth is whatever this
 * start found: a session still adopted — the one a refused park deliberately
 * keeps, engine still rolling — gets its own record back, and the projection
 * this start wrote over it goes. With nothing adopted, the projected chains
 * name a graph nothing built, and the empty record the stop left is the truth
 * to restore — the same reason the unreconciled branch below clears.
 */
function settleRefusedStartRecord(chainsTheStartFound: Parameters<typeof restoreNativeChains>[0]): void {
    if (nativeLiveGraphSession.backend === null) {
        clearNativeChains();
    } else {
        restoreNativeChains(chainsTheStartFound);
    }
}

/**
 * Put the engine back where the roll found it, after an answer nobody could
 * read.
 *
 * Sent through the same `apply` on purpose: a transport failure comes back as
 * `rejected` there rather than throwing, so the only thing left to catch is a
 * second malformed answer — and a park that cannot be confirmed is still worth
 * attempting, because the alternative is leaving an engine rolling that every
 * caller believes is parked.
 */
async function parkUnreadableRoll(
    backend: ReturnType<typeof createNativeLiveGraphBackend>,
    positionSeconds: number
): Promise<void> {
    try {
        const parked = await backend.apply({
            schemaVersion: 1,
            commands: [{ kind: 'set-transport', playing: false, positionSeconds, locate: false }],
        });
        if (parked.application !== 'applied') {
            logger.warn(`[AudioEngine] native transport refused the park after an unreadable roll: ${parked.reason}`);
        }
    } catch (error) {
        logger.warn(`[AudioEngine] native transport answered the park unreadably too: ${reasonOf(error)}`);
    }
}

async function rollNativeTransport(
    backend: ReturnType<typeof createNativeLiveGraphBackend>,
    positionSeconds: number,
    finalizeTransport: () => Readonly<{ positionSeconds: number; locate: boolean; monitorShadowed?: boolean }>
): Promise<RolledNativeTransport> {
    let rolling: AudioGraphApplyResult;
    let admittedPositionSeconds = positionSeconds;
    try {
        rolling = await backend.rollAtFinalAdmission(positionSeconds, () => {
            const finalTransport = finalizeTransport();
            admittedPositionSeconds = finalTransport.positionSeconds;
            return finalTransport;
        });
        reportAttachedPlugins(rolling);
    } catch (error) {
        // The command is already out. `apply` turns a transport failure into
        // `rejected`, so reaching here means the engine answered — unreadably —
        // and it may well be rolling and sounding every carried strip. Letting
        // this out would unwind past the caller's release into a graph that is
        // audible on both carriers at once, so the roll is undone instead and
        // reported as the parked engine it now is.
        const reason = reasonOf(error);
        logger.warn(`[AudioEngine] native transport answered the roll unreadably: ${reason}`);
        await parkUnreadableRoll(backend, admittedPositionSeconds);
        return { rolling: false, provenAfterBatch: null, reason };
    }
    if (rolling.application !== 'applied') {
        logger.warn(`[AudioEngine] native transport did not start rolling: ${rolling.reason}`);
        return { rolling: false, provenAfterBatch: null, reason: rolling.reason };
    }
    return { rolling: true, provenAfterBatch: rolling.admittedBatch ?? null, reason: null };
}

/**
 * Install this session's maps and loop region, then set the engine rolling.
 *
 * Answers with the reason the engine ended up parked, or `null` when it is
 * rolling. A reason rather than a boolean, because a parked engine has to hand
 * its carried strips back and the musician has to be told which of the two
 * steps is the one that failed.
 */
async function rollSessionTransport(input: {
    recordingGeometry?: NativeRecordingGeometry;
    recordingOwner?: NativeRecordingRootWitness;
    backend: ReturnType<typeof createNativeLiveGraphBackend>;
    stripTracks: readonly Track[];
    /** The attach state the topology this session installed was built from. */
    attachedInstanceIds: ReadonlySet<string>;
    /** The strips the batch that installed this topology built contributing. */
    carriedStripIds: ReadonlySet<string>;
    transportMaps: EngineTransportMaps;
    positionSeconds: number;
    /** What Web Audio is doing while this start runs. See {@link NativeSessionTransport}. */
    transport: NativeSessionTransport;
    sampleRate: number;
    programmeEndSeconds: number;
    modelRollAdmission?: Readonly<{ validate: () => void; claim: () => void }>;
    opensInputMonitor?: boolean;
}): Promise<string | null> {
    // After the topology, never with it: the maps have their own owner and
    // their own command (the transport ownership law in `graph.rs`). Before
    // the roll, because the loop region travels with them and the engine
    // must not render a frame the region does not govern. Before the feed
    // too, because a position read against no maps reports the engine's
    // default tempo rather than the arrangement's.
    const capture = nativeRecordingCaptureClockState.beginStart(input.recordingGeometry, input.recordingOwner);
    let maps: Awaited<ReturnType<typeof setEngineTransportMaps>>;
    try {
        maps = await setEngineTransportMaps(input.transportMaps);
    } catch (error) {
        capture.mapsFailed('unknown');
        throw error;
    }
    if (maps.outcome === 'declined') {
        capture.mapsFailed('rejected');
        // The engine keeps whatever pair the *previous* session installed:
        // nothing between sessions clears its maps or its loop region, and the
        // install that would have replaced them is the one that just failed.
        // Rolling now would run this take under the last take's tempo map and
        // wrap at a loop seam this arrangement no longer has. So the engine
        // stays parked, and a parked transport renders no frame at all
        // (`advance_playhead` returns on `!is_playing`), which is what makes
        // the stale pair unreachable rather than merely unlikely.
        logger.warn(`[AudioEngine] native transport left parked: maps declined: ${maps.reason}`);
        nativeLiveGraphSession.loopRegion = null;
        nativeLiveGraphSession.loopEnabled = false;
        return maps.reason;
    }
    // The requested region beside the engine's own answer about it: a region
    // too short for the engine's floor is held and not wrapped, and only the
    // engine can say which this one is.
    nativeLiveGraphSession.loopRegion = input.transportMaps.loopRegion;
    nativeLiveGraphSession.loopEnabled = maps.applied.loopEnabled;
    capture.mapsApplied(maps.applied.loopEnabled, maps.applied.admittedBatch);
    // Before the roll, and awaited — the opposite order to the automation
    // writer's, for a reason that belongs to the note store rather than to
    // preference. `apply_due_midi_notes` delivers nothing while the transport
    // is stopped, and an entry whose frame the playhead has already passed is
    // counted late and never delivered: notes that arrive after the engine
    // starts advancing are simply lost from the head of the take. The region
    // this pass is written into is known here all the same, because the maps
    // above already installed it and the engine has already answered whether it
    // will wrap. Entered at the position the start was asked for under both
    // transports, including a `rolling` one whose roll then projects past part
    // of the window: those onsets are already behind the live playhead on the
    // carrier that has been sounding them throughout, so they are not this
    // session's to deliver (chasing them is #4087). A `held` start the caller
    // released early projects past part of the window too, and there the
    // released carrier is Web Audio — which sounds nothing at all on a
    // native-hosted instrument, so those onsets are delivered by nothing. That
    // is the price of a start slower than the hold cap, and #4087 is the route
    // to recover the ones still sustaining.
    await armNativeLiveMidiWriter({
        stripTracks: input.stripTracks,
        // The set the standing topology was built from, never a fresh read:
        // an instrument this session left web-voiced must not also be sent
        // notes, and one it gated Web Audio out of must be.
        attachedInstanceIds: input.attachedInstanceIds,
        // Same reasoning, same batch: the strips this topology actually built
        // contributing, not the session's own claimed set.
        carriedStripIds: input.carriedStripIds,
        sampleRate: input.sampleRate,
        positionSeconds: input.positionSeconds,
    });
    const readRollPosition = (): number => {
        const webAudioAtPositionSince =
            input.transport.kind === 'rolling'
                ? input.transport.anchoredAtContextSeconds
                : input.transport.webAudioRollingSince();
        return webAudioAtPositionSince === null
            ? input.positionSeconds
            : projectRollPosition({
                  positionSeconds: input.positionSeconds,
                  anchoredAtContextSeconds: webAudioAtPositionSince,
                  nowContextSeconds: getAudioContext().currentTime,
                  loopRegion: input.transportMaps.loopRegion,
                  // The engine's answer about the region, not the request: a
                  // region it holds without honouring wraps nothing, so a
                  // projection that wrapped at that seam would aim the roll at
                  // a position the engine plays straight past.
                  loopEnabled: maps.applied.loopEnabled,
              });
    };
    // Every join includes the backend's PCM/bank awaits in its live clock.
    // NAM additionally validates authority and closes the actual rebound
    // strips in the same synchronous turn as IPC.
    const modelRollAdmission = input.modelRollAdmission;
    let rollPositionSeconds = input.positionSeconds;
    const rolled = await rollNativeTransport(input.backend, input.positionSeconds, () => {
        modelRollAdmission?.validate();
        rollPositionSeconds = readRollPosition();
        modelRollAdmission?.claim();
        return finalRollTransport(rollPositionSeconds, input.positionSeconds, input.opensInputMonitor);
    });
    nativeLiveGraphSession.rolling = rolled.rolling;
    capture.rollSettled(rolled.rolling, rolled.provenAfterBatch);
    if (!rolled.rolling) {
        // The notes went out ahead of a roll that never happened. A parked
        // engine delivers none of them, and the next play arms afresh; leaving
        // the pass standing would let the playhead feed pump a window for a
        // transport that is not moving.
        disarmNativeLiveMidiWriter();
        return rolled.reason;
    }
    // After the roll, never before it: the region the pass is written into is
    // the one the engine just confirmed it will wrap, and a parked engine plays
    // no automation because it plays nothing.
    armNativeLiveAutomationWriter({
        stripTracks: input.stripTracks,
        sampleRate: input.sampleRate,
        programmeEndSeconds: input.programmeEndSeconds,
        // Where the engine actually rolled, not where the start was asked for:
        // a pass entered at the asked-for position would write its first spans
        // behind the playhead a projected roll just located to.
        positionSeconds: rollPositionSeconds,
        provenAfterBatch: rolled.provenAfterBatch,
    });
    return null;
}

/**
 * Reopening the gates, and the only route that does: every decline past the
 * optimistic claim runs through it, so no path can leave Web Audio silenced for
 * an engine that never sounded anything.
 */
function releaseCarriedStrips(): void {
    claimCarriedStrips(new Set());
}

/**
 * The attach state the topology the engine actually holds was built from, and
 * the programme read against that same set.
 *
 * One pair, always read together: whether a strip is web-voiced and whether its
 * instrument has a native body are the same question asked twice, and a caller
 * answering them from different sets gates Web Audio out of a strip the engine
 * has no body for.
 */
type InstalledProjection = Readonly<{
    attachedInstanceIds: ReadonlySet<string>;
    programme: LiveGraphProgramme;
}>;

/**
 * Instances the batch reported held that the projection it was built from
 * lacked — hosted plugins and Crumbs alike.
 *
 * The comparison, not the count, is what says a re-send has anything to do. A
 * report names every instance the engine holds, including the ones the first
 * projection already knew about and bound, so a batch answering "still held"
 * would re-send on every Play. Only a name the projection did not carry can
 * have gone out with no body.
 */
function instancesTheProjectionLacked(
    result: Extract<AudioGraphApplyResult, { application: 'applied' }>,
    projected: ReadonlySet<string>
): readonly string[] {
    const reported = [
        ...(result.attachedPlugins ?? []).map((plugin) => plugin.instanceId),
        ...(result.attachedCrumbs ?? []).map((instance) => instance.instanceId),
    ];
    return reported.filter((instanceId) => !projected.has(instanceId));
}

/**
 * Send the topology once more, bound to the instances the first batch attached.
 *
 * The batch that attached them was mapped before the engine held them, so their
 * strips went out with no body for the plugin; one more parked batch, built
 * against the attach state those reports have just written, is what binds them
 * — see the header for why there is never a third. Nothing is re-sent when the
 * first batch bound nothing the first projection lacked, because there is
 * nothing new to bind.
 *
 * Crumbs instances count here for the same reason hosted ones do, and on a
 * first Play they are the only ones that can (#4204). A lazily started engine
 * answers `createCrumbsInstance` with `attached: false`, so the first
 * projection sees an empty mirror and marks that strip web-carried; the batch
 * then attaches the instance and reports it under `attachedCrumbs` while
 * `attachedPlugins` stays empty. Reading the plugin report alone left the
 * sampler on Web Audio for the whole take.
 *
 * The re-send answers with what now stands rather than only what was applied: a
 * refused re-send leaves the *first* batch's graph installed, and that graph is
 * the one every carrier decision past here has to be read against.
 */
async function bindAttachedPlugins(input: {
    transport: NativeGraphTransport;
    backend: ReturnType<typeof createNativeLiveGraphBackend>;
    topology: PreparedSession['topology'];
    sampleRate: number;
    started: Extract<TopologyBatchOutcome, { outcome: 'applied' }>;
    programme: LiveGraphProgramme;
    projectTopology: (
        attachedInstanceIds: ReadonlySet<string>,
        against: LiveGraphProgramme
    ) => readonly AudioGraphCommand[];
}): Promise<Readonly<{ resent: TopologyBatchOutcome; installed: InstalledProjection }>> {
    const { transport, backend, topology, started, programme, projectTopology } = input;
    const first: InstalledProjection = { attachedInstanceIds: topology.attachedInstanceIds, programme };
    if (instancesTheProjectionLacked(started.result, topology.attachedInstanceIds).length === 0) {
        return { resent: started, installed: first };
    }
    const attachedInstanceIds = readAttachedEngineInstanceIds();
    // Re-projected, not reused: binding an instrument moves a MIDI strip out of
    // `webVoicedStripIds`, and the first programme was read before the engine
    // held that instrument.
    const bound: InstalledProjection = {
        attachedInstanceIds,
        programme: readSessionProgramme({
            stripTracks: topology.stripTracks,
            projectTracks: topology.projectTracks,
            inputMonitoredTrackIds: topology.inputMonitoredTrackIds,
            nativeMonitoredTrackIds: topology.nativeMonitoredTrackIds,
            attachedInstanceIds,
            sampleRate: input.sampleRate,
        }),
    };
    const resent = await applyTopologyBatch({
        transport,
        backend,
        commands: projectTopology(bound.attachedInstanceIds, bound.programme),
    });
    return { resent, installed: resent.outcome === 'applied' ? bound : first };
}

function reconcileStartedCarriers(
    prepared: PreparedSession,
    commands: readonly AudioGraphCommand[],
    installed: InstalledProjection
): void {
    // Plugin attachment can move a strip from Web Audio to native after the
    // initial claim. Use whichever batch the engine actually installed.
    if (
        prepared.monitor === 'audible' &&
        !prepared.waitsForModels &&
        nativeInputMonitorTrackIds(commands).length === 0
    ) {
        claimCarriersOf({
            ...prepared.topology,
            commands,
            attachedInstanceIds: installed.attachedInstanceIds,
            programme: installed.programme,
        });
    } else if (prepared.monitor === 'shadowed' && prepared.waitsForModels) {
        // This start deferred its claim, so retire the previous audible sources
        // once the shadowed replacement is installed.
        releaseCarriedStrips();
    }
}

/**
 * Hand the applied topology to the session and start it moving.
 *
 * The previous session's handle is closed only once its replacement is applied:
 * a decline must leave the engine reachable through the handle that was already
 * working. A new session is new news too, so whatever the previous one deferred
 * — about a topology this batch has just replaced — goes with it.
 *
 * Whether this engine sounds anything is read off the batch actually sent, as
 * the strips it was told to contribute: a contributing strip is one Web Audio
 * has been gated out of, so the engine is the only carrier left for it whether a
 * clip plays on it or a hosted plugin generates into it. Whether any of that can
 * be heard is the monitor mode, and a shadowed engine writes true zeros at the
 * device however full its timeline is.
 *
 * The topology went out parked, so this session has not rolled yet whatever the
 * one it replaced was doing — and whatever that one left armed addresses a
 * topology this batch has just replaced, over a region this session may not
 * share.
 */
async function installRolledSession(input: {
    session: StartNativeLiveGraphSessionInput;
    backend: ReturnType<typeof createNativeLiveGraphBackend>;
    topology: PreparedSession['topology'];
    installed: InstalledProjection;
    rebound: Extract<TopologyBatchOutcome, { outcome: 'applied' }>;
    monitor: LiveGraphMonitorMode;
    validateModelRoll?: () => void;
    validateInputMonitor?: () => void;
}): Promise<void> {
    const { session, backend, topology, installed, rebound, monitor } = input;
    // Its admission already preempted older gestures. Installing that request
    // is not a new gesture over an audition admitted while this start waited.
    invalidateNativeAuditionMonitoring(false);
    nativeLiveGraphSession.backend?.dispose();
    // This session's `replaceTopology` batch has already replaced the whole
    // topology a still-orphaned handle was left rolling, so that handle has
    // nothing left to park — the engine it named no longer holds the strips
    // it abandoned.
    nativeLiveGraphSession.orphanedBackend?.dispose();
    nativeLiveGraphSession.orphanedBackend = null;
    nativeLiveGraphSession.backend = backend;
    nativeLiveGraphSession.lastDeferredChainNotice = null;
    const shadowed = monitor === 'shadowed';
    nativeLiveGraphSession.monitorShadowed = shadowed;
    // The batch the engine actually holds, not the session's own claimed set:
    // a shadowed monitor claims nothing while the engine still builds every
    // contributing strip, and the note writer has to agree with the engine
    // rather than with what Web Audio was told to give up.
    const reboundStripIds = carriedStripIds(rebound.commands);
    const monitorTrackIds = nativeInputMonitorTrackIds(rebound.commands);
    nativeLiveGraphSession.inputMonitorTrackIds = monitorTrackIds;
    const defersClaim = input.validateModelRoll !== undefined || input.validateInputMonitor !== undefined;
    // A model roll defers the programme claim to its admitted roll below.
    nativeLiveGraphSession.compensationDelaysByStripId = installed.programme.compensationDelaysByStripId;
    nativeLiveGraphSession.clipProgrammeSource = clipProgrammeSource({
        ...input,
        exclusions: installed.programme.exclusions,
    });
    nativeLiveGraphSession.programmeCarrier = !defersClaim && reboundStripIds.size > 0 && !shadowed;
    nativeLiveGraphSession.auditionOutputSuppressed = nativeLiveGraphSession.auditionOwner !== null;
    nativeLiveGraphSession.audibleCarrier =
        nativeLiveGraphSession.programmeCarrier && !nativeLiveGraphSession.auditionOutputSuppressed;
    nativeLiveGraphSession.rolling = false;
    nativeLiveGraphSession.captureAdmissions = [];
    disarmNativeLiveAutomationWriter();
    disarmNativeLiveMidiWriter();
    const parkedReason = await rollSessionTransport({
        backend,
        stripTracks: topology.stripTracks,
        attachedInstanceIds: installed.attachedInstanceIds,
        carriedStripIds: reboundStripIds,
        transportMaps: session.transportMaps,
        recordingGeometry: session.recordingGeometry,
        recordingOwner: session.recordingOwner,
        positionSeconds: session.positionSeconds,
        transport: session.transport,
        sampleRate: session.sampleRate,
        programmeEndSeconds: programmeEndSeconds(installed.programme),
        opensInputMonitor: monitorTrackIds.length > 0,
        modelRollAdmission: finalRollAdmission(input.validateModelRoll, input.validateInputMonitor, () => {
            if (!shadowed) {
                claimCarriersOf({
                    ...topology,
                    commands: rebound.commands,
                    attachedInstanceIds: installed.attachedInstanceIds,
                    programme: installed.programme,
                });
            }
            nativeLiveGraphSession.programmeCarrier = reboundStripIds.size > 0 && !shadowed;
            nativeLiveGraphSession.audibleCarrier =
                nativeLiveGraphSession.programmeCarrier && !nativeLiveGraphSession.auditionOutputSuppressed;
        }),
    });
    if (monitor === 'audible' && parkedReason !== null) {
        // A parked engine renders no frame at all, so a strip gated out of Web
        // Audio for it is a strip on no carrier whatsoever — silent for the
        // whole take. The session itself stands: its handle, its topology and
        // its plugin hosting are what stop, reposition and re-map still need.
        // Only the audio goes back.
        await releaseInputMonitoring(backend, monitorTrackIds);
        releaseCarriedStrips();
        nativeLiveGraphSession.audibleCarrier = false;
        nativeLiveGraphSession.programmeCarrier = false;
        notifyNativeDecline(parkedReason);
    }
    startNativeEnginePlayheadFeed();
    // The session stands parked or rolling either way, and a stall is a fact
    // about the engine under both — so the watch runs whichever this session is.
    startNativeEngineLivenessWatch();
}

async function releaseInputMonitoring(
    backend: ReturnType<typeof createNativeLiveGraphBackend>,
    trackIds: readonly string[]
): Promise<void> {
    if (trackIds.length === 0) {
        return;
    }
    const result = await backend.apply({
        schemaVersion: 1,
        commands: trackIds.map((trackId) => ({ kind: 'set-track-input-monitoring', trackId, enabled: false })),
    });
    if (result.application === 'applied') {
        nativeLiveGraphSession.inputMonitorTrackIds = [];
    } else {
        logger.warn(`[AudioEngine] could not release staged native inputs: ${result.reason}`);
    }
}

async function cleanUpFailedStart(
    backend: ReturnType<typeof createNativeLiveGraphBackend>,
    stagedMonitors: readonly string[]
): Promise<void> {
    try {
        await releaseInputMonitoring(backend, stagedMonitors);
    } catch (error) {
        logger.error(new Error('Could not release staged native inputs', { cause: error }));
    } finally {
        abandonSessionStart(backend);
    }
}

async function settleInputMonitorStart(input: {
    prepared: PreparedSession;
    installed: InstalledProjection;
    rebound: Extract<TopologyBatchOutcome, { outcome: 'applied' }>;
    session: StartNativeLiveGraphSessionInput;
    transport: NativeGraphTransport;
}): Promise<NativeLiveGraphSessionResult> {
    const { prepared, session, transport } = input;
    let { rebound, installed } = input;
    const monitorTracks = nativeInputMonitorTrackIds(rebound.commands);
    let validateInputMonitor: (() => void) | undefined;
    if (monitorTracks.length > 0) {
        const ownsInput = () => prepared.stillMonitorsDefaultInput(monitorTracks);
        if (await waitForNativeInputMonitor(rebound.result, ownsInput)) {
            validateInputMonitor = () => {
                if (!ownsInput()) {
                    throw new Error('Default input monitoring changed before the native roll');
                }
            };
        } else {
            const programme = readSessionProgramme({
                ...prepared.topology,
                nativeMonitoredTrackIds: new Set(),
                attachedInstanceIds: installed.attachedInstanceIds,
                sampleRate: session.sampleRate,
            });
            const commands = prepared.projectTopology(installed.attachedInstanceIds, programme, false);
            const fallback = await applyTopologyBatch({ transport, backend: prepared.backend, commands });
            if (fallback.outcome !== 'applied') {
                await releaseInputMonitoring(prepared.backend, monitorTracks);
                abandonSessionStart(prepared.backend);
                notifyNativeDecline(fallback.reason);
                return { outcome: 'declined', reason: fallback.reason };
            }
            installed = { ...installed, programme };
            rebound = fallback;
        }
    }
    reconcileStartedCarriers(prepared, rebound.commands, installed);
    await installRolledSession({
        session,
        backend: prepared.backend,
        topology: prepared.topology,
        installed,
        rebound,
        monitor: prepared.monitor,
        validateInputMonitor,
        validateModelRoll: prepared.validateModelRoll,
    });
    return {
        outcome: 'started',
        runtimeRevision: rebound.result.runtimeRevision,
        reports: rebound.result.reports,
    };
}

export function startNativeLiveGraphSession(
    input: StartNativeLiveGraphSessionInput
): Promise<NativeLiveGraphSessionResult> {
    invalidateNativeAuditionMonitoring();
    // Synchronously, before anything is queued: a start is the session for the
    // play running now, so any recovery in flight for an earlier one — a claim
    // already taken, or a retire about to publish its offer — has to stand
    // down, and the epoch is the identity both of them check. The claim itself
    // is not handed back here; only a stop does that, because a re-armed start
    // is itself a start (see `nativeLiveGraphSessionState.ts`).
    const materialOwner = nativeTimelineMaterialLeases.captureOwner();
    nativeLiveGraphSession.rearmEpoch += 1;
    // And the pending count with it, synchronously for the same reason: a
    // retire already queued ahead of this start would otherwise read an epoch
    // this bump has left standing still and publish a re-arm offer for the play
    // this start replaced (`retireOrphanedNativeEngine.ts`).
    nativeLiveGraphSession.startsPending += 1;
    return queueOnNativeLiveGraphSession(async (): Promise<NativeLiveGraphSessionResult> => {
        try {
            const availability = await probeNativeGraphTransport();
            if (!availability.available) {
                return { outcome: 'declined', reason: availability.reason };
            }
            const prepared = prepareNativeSessionStart({
                session: input,
                transport: availability.transport,
                defaultMonitor: DEFAULT_MONITOR,
                materialOwner,
            });
            if (prepared.outcome === 'projection-failed') {
                const reason = reasonOf(prepared.error);
                notifyNativeDecline(reason);
                return { outcome: 'declined', reason };
            }
            const { topology, programme, backend, firstCommands, projectTopology } = prepared;
            let stagedMonitors = nativeInputMonitorTrackIds(firstCommands);
            // Everything past the claim, so that every way out of it reopens the
            // gates — a rejected sample registration, a bridge that drops mid-apply,
            // a reporter that throws. An unwind that left them shut would silence
            // every carried track with no session standing to account for it.
            try {
                // Before the first await, and only for an audible session — see the
                // header for why the claim is made ahead of the answer rather than after
                // it. A shadowed session sounds nothing, so it releases instead.
                // The chains travel with the claim (#4785): recorded from the
                // projected batch, they carry the carriage answer the write
                // doors read across the whole start window, and every way out
                // of the start that reopens the gates below also settles the
                // record — dropping it, restoring it, or replacing it with the
                // applied batch's reports.
                const chainsTheStartFound = captureNativeChains();
                claimInitialNativeCarriers(prepared);
                const started = await applyTopologyBatch({
                    transport: availability.transport,
                    backend,
                    commands: firstCommands,
                });
                if (started.outcome !== 'applied') {
                    releaseCarriedStrips();
                    backend.dispose();
                    settleRefusedStartRecord(chainsTheStartFound);
                    notifyNativeDecline(started.reason);
                    return { outcome: 'declined', reason: started.reason };
                }
                const { resent, installed } = await bindAttachedPlugins({
                    transport: availability.transport,
                    backend,
                    topology,
                    sampleRate: input.sampleRate,
                    started,
                    programme,
                    projectTopology,
                });
                if (resent.outcome === 'unreconciled') {
                    // Half of a topology replacement is neither this batch's graph nor
                    // the one the first batch installed, so there is nothing left to
                    // keep.
                    await releaseInputMonitoring(backend, stagedMonitors);
                    releaseCarriedStrips();
                    backend.dispose();
                    // The first batch's chains were recorded and are now describing
                    // a graph that is half of two topologies and reachable through
                    // no handle.
                    clearNativeChains();
                    notifyNativeDecline(resent.reason);
                    return { outcome: 'declined', reason: resent.reason };
                }
                if (resent.outcome === 'refused') {
                    // Nothing moved: the first batch's topology is still installed and
                    // still a session. Discarding it here would leave the engine parked
                    // with the whole project mirrored while every caller was told there
                    // is no live session to stop, reposition or re-map. What is lost is
                    // the binding, which the next play sends again.
                    logger.warn(`[AudioEngine] native engine refused the plugin-attach re-send: ${resent.reason}`);
                }
                const rebound = resent.outcome === 'applied' ? resent : started;
                stagedMonitors = nativeInputMonitorTrackIds(rebound.commands);
                return await settleInputMonitorStart({
                    prepared,
                    session: input,
                    installed,
                    rebound,
                    transport: availability.transport,
                });
            } catch (error) {
                await cleanUpFailedStart(backend, stagedMonitors);
                // Rethrown untouched: the gates are the only thing this repairs, and
                // a caller told the session started when it threw would be worse off
                // than one that sees the failure.
                throw error;
            }
        } finally {
            // Exactly once per request, whichever way this start ended — a
            // decline, a throw, or an installed session. A count left standing
            // would withhold every later offer for the rest of the process.
            nativeLiveGraphSession.startsPending -= 1;
        }
    });
}
