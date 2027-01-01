import { logger } from '#/infra/logger/appLogger';
import { type Track } from '#/modules/Arrangement/stores';

import {
    type AudioGraphAddSendCommand,
    type AudioGraphApplyResult,
    type AudioGraphCommand,
} from '../../models/AudioGraphBackend';
import { type EngineTransportMaps } from '../../models/EngineTransportPosition';
import { type NativeRecordingGeometry, type NativeRecordingRootWitness } from '../../models/NativeRecordingCapture';
import { setEngineTransportMaps } from '../../repositories/engineTransport/setEngineTransportMaps';
import { type createNativeLiveGraphBackend } from '../../repositories/nativeGraph/createNativeLiveGraphBackend';
import { getAudioContext } from '../engineAccess/getAudioContext';

import { armNativeLiveAutomationWriter } from './armNativeLiveAutomationWriter';
import { armNativeLiveMidiWriter } from './armNativeLiveMidiWriter';
import { disarmNativeLiveMidiWriter } from './disarmNativeLiveMidiWriter';
import { entryChaseCommands } from './entryChaseCommands';
import { nativeLiveGraphSession } from './nativeLiveGraphSessionState';
import { nativeRecordingCaptureClockState } from './nativeRecordingCaptureClock';
import { projectRollPosition } from './projectRollPosition';
import { reportAttachedPlugins } from './reportAttachedPlugins';
import { secondsToFrames } from './secondsToFrames';

type NativeSessionTransport =
    | Readonly<{
          kind: 'held';
          /**
           * The context instant the caller gave the hold up and started Web
           * Audio at `positionSeconds`, or `null` while the hold still stands.
           */
          webAudioRollingSince: () => number | null;
          /**
           * Optional hook run after the transport maps are installed and the
           * MIDI pass is armed, immediately before the engine rolls, so Web
           * Audio can prepare and emit its first window at a future anchor and
           * wait for that shared instant. Resolves `false` when the transport
           * start was cancelled, superseded, or refused and the engine should
           * stay parked quietly.
           */
          beforeRoll?: () => Promise<boolean>;
          countIn?: Readonly<{
              stillOwnsRequest: () => boolean;
              mapsCurrent: () => boolean;
          }>;
      }>
    | Readonly<{ kind: 'rolling'; anchoredAtContextSeconds: number }>;

export type NativeTransportRollOutcome =
    Readonly<{ kind: 'rolled' }> | Readonly<{ kind: 'cancelled' }> | Readonly<{ kind: 'declined'; reason: string }>;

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

function finalRollTransport(
    positionSeconds: number,
    priorPosition: number,
    sampleRate: number,
    opensInputMonitor?: boolean
) {
    return {
        positionSeconds,
        // The engine rolls from a whole frame, so only a different frame moves it.
        locate: secondsToFrames(positionSeconds, sampleRate) !== secondsToFrames(priorPosition, sampleRate),
        monitorShadowed: opensInputMonitor ? nativeLiveGraphSession.auditionOwner !== null : undefined,
        // The pass was armed at the position the start asked for.
        followingCommands: entryChaseCommands(positionSeconds, priorPosition),
    };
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
    finalizeTransport: () => Readonly<{
        positionSeconds: number;
        locate: boolean;
        monitorShadowed?: boolean;
        followingCommands: readonly AudioGraphCommand[];
    }>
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

function readRollPosition(
    input: Pick<
        Parameters<typeof rollNativeSessionTransport>[0],
        'transport' | 'positionSeconds' | 'transportMaps' | 'sampleRate'
    >,
    loopEnabled: boolean
): number {
    let webAudioAtPositionSince: number | null;
    if (input.transport.kind === 'rolling') {
        webAudioAtPositionSince = input.transport.anchoredAtContextSeconds;
    } else {
        webAudioAtPositionSince = input.transport.webAudioRollingSince();
    }
    if (webAudioAtPositionSince === null) {
        return input.positionSeconds;
    }
    return projectRollPosition({
        positionSeconds: input.positionSeconds,
        anchoredAtContextSeconds: webAudioAtPositionSince,
        nowContextSeconds: getAudioContext().currentTime,
        loopRegion: input.transportMaps.loopRegion,
        // Only the engine's answer says whether the region wraps.
        loopEnabled,
        sampleRate: input.sampleRate,
    });
}

async function runBeforeRollHook(
    transport: NativeSessionTransport,
    capture: ReturnType<typeof nativeRecordingCaptureClockState.beginStart>
): Promise<boolean> {
    if (transport.kind !== 'held' || !transport.beforeRoll) {
        return true;
    }
    let proceed: boolean;
    try {
        proceed = await transport.beforeRoll();
    } catch (error) {
        disarmNativeLiveMidiWriter();
        capture.mapsFailed('rejected');
        throw error;
    }
    if (!proceed) {
        disarmNativeLiveMidiWriter();
        capture.mapsFailed('rejected');
        return false;
    }
    return true;
}

type CountInGuard = Readonly<{
    stillOwnsRequest: () => boolean;
    mapsCurrent: () => boolean;
}>;

type ResolvedMapsOutcome =
    | Readonly<{ kind: 'ok'; loopEnabled: boolean; admittedBatch: number }>
    | Readonly<{ kind: 'cancelled' }>
    | Readonly<{ kind: 'declined'; reason: string }>;

type GuardedRollOutcome =
    | Readonly<{ kind: 'rolled'; rollPositionSeconds: number; provenAfterBatch: number | null }>
    | Readonly<{ kind: 'cancelled' }>
    | Readonly<{ kind: 'declined'; reason: string }>;

function isCountInCurrent(
    backend: ReturnType<typeof createNativeLiveGraphBackend>,
    countIn: CountInGuard | undefined
): boolean {
    if (!countIn) {
        return true;
    }
    return nativeLiveGraphSession.backend === backend && countIn.stillOwnsRequest() && countIn.mapsCurrent();
}

async function resolveRollTransportMaps(
    input: Parameters<typeof rollNativeSessionTransport>[0],
    capture: ReturnType<typeof nativeRecordingCaptureClockState.beginStart>,
    isCurrent: () => boolean
): Promise<ResolvedMapsOutcome> {
    if (!isCurrent()) {
        capture.mapsFailed('rejected');
        return { kind: 'cancelled' };
    }
    type MapsResult = Awaited<ReturnType<typeof setEngineTransportMaps>>;
    let maps:
        | Extract<MapsResult, { outcome: 'declined' }>
        | Readonly<{
              outcome: 'applied';
              applied: Pick<
                  Extract<MapsResult, { outcome: 'applied' }>['applied'],
                  'loopEnabled' | 'admittedBatch' | 'authoredLoopFramesMatch'
              >;
          }>;
    try {
        if (input.installedCountInMaps) {
            maps = { outcome: 'applied', applied: input.installedCountInMaps };
        } else {
            maps = await setEngineTransportMaps(input.transportMaps);
        }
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
        nativeLiveGraphSession.loopProjection = 'unqualified';
        return { kind: 'declined', reason: maps.reason };
    }
    // The requested region beside the engine's own answer about it: a region
    // too short for the engine's floor is held and not wrapped, and only the
    // engine can say which this one is.
    if (!isCurrent()) {
        capture.mapsFailed('rejected');
        return { kind: 'cancelled' };
    }
    nativeLiveGraphSession.loopRegion = input.transportMaps.loopRegion;
    nativeLiveGraphSession.loopEnabled = maps.applied.loopEnabled;
    nativeLiveGraphSession.loopProjection = maps.applied.authoredLoopFramesMatch === true ? 'exact' : 'unqualified';
    nativeLiveGraphSession.loopFence = maps.applied.admittedBatch;
    capture.mapsApplied(maps.applied.loopEnabled, maps.applied.admittedBatch);
    return { kind: 'ok', loopEnabled: maps.applied.loopEnabled, admittedBatch: maps.applied.admittedBatch };
}

async function executeCountInGuardedRoll(
    input: Parameters<typeof rollNativeSessionTransport>[0],
    capture: ReturnType<typeof nativeRecordingCaptureClockState.beginStart>,
    loopEnabled: boolean,
    isCurrent: () => boolean
): Promise<GuardedRollOutcome> {
    // Every join includes the backend's PCM/bank awaits in its live clock.
    // NAM additionally validates authority and closes the actual rebound
    // strips in the same synchronous turn as IPC.
    const modelRollAdmission = input.modelRollAdmission;
    const countInStatus = { withdrawn: false };
    let rollPositionSeconds = input.positionSeconds;
    const rolled = await rollNativeTransport(input.backend, input.positionSeconds, () => {
        if (!isCurrent()) {
            countInStatus.withdrawn = true;
            throw new Error('Count-in projection was superseded');
        }
        modelRollAdmission?.validate();
        rollPositionSeconds = readRollPosition(input, loopEnabled);
        modelRollAdmission?.claim();
        return finalRollTransport(
            rollPositionSeconds,
            input.positionSeconds,
            input.sampleRate,
            input.opensInputMonitor
        );
    });
    nativeLiveGraphSession.rolling = rolled.rolling;
    if (countInStatus.withdrawn) {
        capture.mapsFailed('rejected');
        disarmNativeLiveMidiWriter();
        return { kind: 'cancelled' };
    }
    capture.rollSettled(rolled.rolling, rolled.provenAfterBatch);
    if (!rolled.rolling) {
        // The notes went out ahead of a roll that never happened. A parked
        // engine delivers none of them, and the next play arms afresh; leaving
        // the pass standing would let the playhead feed pump a window for a
        // transport that is not moving.
        disarmNativeLiveMidiWriter();
        return { kind: 'declined', reason: rolled.reason ?? 'native transport did not start rolling' };
    }
    return { kind: 'rolled', rollPositionSeconds, provenAfterBatch: rolled.provenAfterBatch };
}

/**
 * Install this session's maps and loop region, then set the engine rolling.
 *
 * Answers with whether the engine rolled, was cancelled before rolling, or
 * stayed parked with the reason it declined. A discriminated outcome lets the
 * caller stay quiet on an intentional cancellation while handing carried strips
 * back and notifying the musician when setup or the roll itself failed.
 */
export async function rollNativeSessionTransport(input: {
    recordingGeometry?: NativeRecordingGeometry;
    recordingOwner?: NativeRecordingRootWitness;
    backend: ReturnType<typeof createNativeLiveGraphBackend>;
    stripTracks: readonly Track[];
    installedSends: readonly AudioGraphAddSendCommand[];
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
    installedCountInMaps?: Readonly<{
        loopEnabled: boolean;
        admittedBatch: number;
        authoredLoopFramesMatch?: boolean;
    }>;
    opensInputMonitor?: boolean;
}): Promise<NativeTransportRollOutcome> {
    // Count-in can install maps in its parked topology fence. Other starts
    // install them here. Both paths need the effective loop result before
    // the roll, because the loop region travels with the maps and the engine
    // must not render a frame the region does not govern. Before the feed
    // too, because a position read against no maps reports the engine's
    // default tempo rather than the arrangement's.
    const capture = nativeRecordingCaptureClockState.beginStart(input.recordingGeometry, input.recordingOwner);
    const countIn = input.transport.kind === 'held' ? input.transport.countIn : undefined;
    function currentCountIn(): boolean {
        return isCountInCurrent(input.backend, countIn);
    }
    const mapsOutcome = await resolveRollTransportMaps(input, capture, currentCountIn);
    if (mapsOutcome.kind !== 'ok') {
        return mapsOutcome;
    }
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
    if (!currentCountIn()) {
        disarmNativeLiveMidiWriter();
        capture.mapsFailed('rejected');
        return { kind: 'cancelled' };
    }
    if (!(await runBeforeRollHook(input.transport, capture))) {
        return { kind: 'cancelled' };
    }
    const rollOutcome = await executeCountInGuardedRoll(input, capture, mapsOutcome.loopEnabled, currentCountIn);
    if (rollOutcome.kind !== 'rolled') {
        return rollOutcome;
    }
    nativeLiveGraphSession.loopFence = rollOutcome.provenAfterBatch ?? mapsOutcome.admittedBatch;
    // After the roll, never before it: the region the pass is written into is
    // the one the engine just confirmed it will wrap, and a parked engine plays
    // no automation because it plays nothing.
    armNativeLiveAutomationWriter({
        stripTracks: input.stripTracks,
        installedSends: input.installedSends,
        sampleRate: input.sampleRate,
        programmeEndSeconds: input.programmeEndSeconds,
        // Where the engine actually rolled, not where the start was asked for:
        // a pass entered at the asked-for position would write its first spans
        // behind the playhead a projected roll just located to.
        positionSeconds: rollOutcome.rollPositionSeconds,
        provenAfterBatch: rollOutcome.provenAfterBatch,
    });
    return { kind: 'rolled' };
}
