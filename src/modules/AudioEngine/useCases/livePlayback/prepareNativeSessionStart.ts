import {
    deriveEffectiveAudibility,
    deriveVcaMultiplier,
    soloModeStore,
    trackStore,
    type Track,
} from '#/modules/Arrangement/stores';

import { getAudioDeviceRuntimeSink } from '../../engine/audioDeviceRuntimeSink';
import { type AudioGraphCommand, type AudioGraphCommandBatch } from '../../models/AudioGraphBackend';
import { readSettledDefaultMonitorTrackIds } from '../../repositories/audioRecorder/readSettledDefaultMonitorTrackIds';
import { createNativeLiveGraphBackend } from '../../repositories/nativeGraph/createNativeLiveGraphBackend';
import { type NativeGraphTransport } from '../../repositories/nativeGraph/nativeGraphTransport';
import { type nativeTimelineMaterialLeases } from '../../repositories/nativeGraph/nativeTimelineMaterialLeases';
import { getSelectedInputId } from '../audioDeviceSelection/getSelectedInputId';
import { effectiveMasterGain } from '../engineAccess/masterGainState';

import { flushPendingLiveHoldReleasesAfterApply } from './flushPendingLiveHoldReleasesAfterApply';
import { readLiveClapAuxReturnRemovalAdmission } from './liveClapAuxReturnRemovalAdmissions';
import { logProgrammeExclusions } from './logProgrammeExclusions';
import { nativeLiveGraphSession } from './nativeLiveGraphSessionState';
import { type LiveGraphProgramme } from './projectLiveGraphProgramme';
import {
    projectLiveGraphTopology,
    type LiveGraphMonitorMode,
    type LiveGraphTopologyInput,
} from './projectLiveGraphTopology';
import { readAttachedEngineInstanceIds } from './readAttachedEngineInstanceIds';
import { readLiveStripTracks } from './readLiveStripTracks';
import { readSessionProgramme } from './readSessionProgramme';
import { type rollNativeSessionTransport } from './rollNativeSessionTransport';

/**
 * Whether a live input is reaching this track's Web Audio strip.
 *
 * `'on'` always receives it. `'auto'` while armed is included even though the
 * Auto owner (`syncAutoInputMonitoring`) closes the edge during playback of
 * recorded material: the cost of naming a track monitored that is not is one
 * strip left on Web Audio, while the cost of the opposite is gating a
 * musician's own signal out of their headphones mid-take.
 */
function receivesLiveInput(track: Track): boolean {
    return track.inputMonitoring === 'on' || (track.inputMonitoring === 'auto' && track.armed);
}

function readNativeMonitorTracks(tracks: readonly Track[]): ReadonlySet<string> {
    if (getSelectedInputId() !== null) {
        return new Set();
    }
    const settled = new Set(readSettledDefaultMonitorTrackIds());
    return new Set(
        tracks
            .filter(
                (track) =>
                    track.kind === 'audio' &&
                    track.inputId === null &&
                    track.inputMonitoring === 'on' &&
                    settled.has(track.id)
            )
            .map((track) => track.id)
    );
}

/**
 * The strips the live engine builds, the solo gate over them, the plugin
 * instances the engine already owns, and the strips a live input is feeding.
 *
 * The first two read the Arrangement projections the live Web Audio path reads
 * — `shouldCreateLiveTrackStrip` for eligibility and `deriveEffectiveAudibility`
 * for the solo law — so the two engines cannot disagree about which strips a
 * session has or which of them solo is silencing.
 */
function readSessionTopology(monitor: LiveGraphMonitorMode): Readonly<{
    stripTracks: readonly Track[];
    projectTracks: readonly Track[];
    soloGatedTrackIds: ReadonlySet<string>;
    vcaMultiplierByTrackId: ReadonlyMap<string, number>;
    attachedInstanceIds: ReadonlySet<string>;
    inputMonitoredTrackIds: ReadonlySet<string>;
    nativeMonitoredTrackIds: ReadonlySet<string>;
}> {
    const projectTracks = trackStore.value?.tracks ?? [];
    const stripTracks = readLiveStripTracks();
    // The live solo path's ambiguous-owner guard (#593): a track id appearing
    // more than once in the document has no unambiguous solo owner, so it can
    // neither engage nor answer solo.
    const stripTrackIds = new Set(
        stripTracks
            .filter((track) => projectTracks.filter((candidate) => candidate.id === track.id).length === 1)
            .map((track) => track.id)
    );
    const { soloGatedByTrackId } = deriveEffectiveAudibility({
        tracks: projectTracks,
        soloMode: soloModeStore.value?.soloMode ?? 'sip',
        stripTrackIds,
    });
    return {
        stripTracks,
        projectTracks,
        soloGatedTrackIds: new Set(
            stripTracks.filter((track) => soloGatedByTrackId.get(track.id) ?? false).map((track) => track.id)
        ),
        vcaMultiplierByTrackId: new Map(
            stripTracks.map((track): [string, number] => [
                track.id,
                deriveVcaMultiplier({ vcaGroupId: track.vcaGroupId, tracks: projectTracks }),
            ])
        ),
        attachedInstanceIds: readAttachedEngineInstanceIds(),
        inputMonitoredTrackIds: new Set(stripTracks.filter(receivesLiveInput).map((track) => track.id)),
        nativeMonitoredTrackIds: monitor === 'audible' ? readNativeMonitorTracks(stripTracks) : new Set(),
    };
}

/**
 * The session's topology batch, at the level the master fader is standing at.
 *
 * The level is read here rather than taken as an argument because a session
 * states its topology more than once — again when the first batch reports newly
 * attached plugins — and the fader may have moved between the two. Reading it
 * per projection is what keeps the second batch from restoring the first one's
 * level.
 */
function projectSessionTopology(input: Omit<LiveGraphTopologyInput, 'masterGain'>): readonly AudioGraphCommand[] {
    return projectLiveGraphTopology({ ...input, masterGain: effectiveMasterGain() });
}

/**
 * The backend this session applies its batches through.
 *
 * The same sink that decodes a device's opaque state names and leases its
 * bank, so one registration answers for every device module that builds its
 * native body from staged material rather than from its record.
 */
function createSessionBackend(
    transport: NativeGraphTransport,
    materialOwner: ReturnType<typeof nativeTimelineMaterialLeases.captureOwner>,
    sessionTransport: Parameters<typeof rollNativeSessionTransport>[0]['transport'] | undefined
) {
    const priorBackend = nativeLiveGraphSession.backend;
    const countIn = sessionTransport?.kind === 'held' ? sessionTransport.countIn : undefined;
    let countInPending = countIn !== undefined;
    const backend = createNativeLiveGraphBackend({
        transport,
        materialOwner,
        captureNativeAdmission: (batch) => {
            const existing = captureNativeAdmission(batch);
            if (!countInPending || !countIn || !batch.replaceTopology) {
                return existing;
            }
            return () => {
                existing?.();
                if (
                    nativeLiveGraphSession.backend !== priorBackend ||
                    !countIn.stillOwnsRequest() ||
                    !countIn.mapsCurrent()
                ) {
                    throw new Error('Count-in projection was superseded');
                }
            };
        },
        acquireNativeSampleBank: getAudioDeviceRuntimeSink().acquireNativeSampleBank,
        onBatchApplied: flushPendingLiveHoldReleasesAfterApply,
    });
    function finishCountInAdmission(): void {
        countInPending = false;
    }
    return { backend, finishCountInAdmission };
}

function captureNativeAdmission(batch: AudioGraphCommandBatch): (() => void) | undefined {
    if (
        batch.commands.some(
            (command) => command.kind === 'disconnect-clap-aux-return' && command.connectedBatch !== undefined
        )
    ) {
        return readLiveClapAuxReturnRemovalAdmission(batch);
    }
    const carriesModel =
        batch.replaceTopology &&
        batch.commands.some(
            (command) =>
                (command.kind === 'create-track-strip' || command.kind === 'create-bus-strip') &&
                command.devices.some((device) => device.grinderModel !== undefined)
        );
    if (!carriesModel) {
        return batch.nativeLiveClipMoveAdmission;
    }
    const project = trackStore.value;
    const backend = nativeLiveGraphSession.backend;
    const epoch = nativeLiveGraphSession.rearmEpoch;
    return () => {
        batch.nativeLiveClipMoveAdmission?.();
        if (
            trackStore.value !== project ||
            nativeLiveGraphSession.backend !== backend ||
            nativeLiveGraphSession.rearmEpoch !== epoch
        ) {
            throw new Error('Native NAM project/session changed during material preparation');
        }
    };
}

type Prepared = Readonly<{
    outcome: 'prepared';
    topology: ReturnType<typeof readSessionTopology>;
    monitor: LiveGraphMonitorMode;
    programme: LiveGraphProgramme;
    backend: ReturnType<typeof createNativeLiveGraphBackend>;
    finishCountInAdmission: () => void;
    firstCommands: readonly AudioGraphCommand[];
    waitsForModels: boolean;
    validateModelRoll?: () => void;
    projectTopology: (
        attachedInstanceIds: ReadonlySet<string>,
        against: LiveGraphProgramme,
        allowNativeInput?: boolean
    ) => readonly AudioGraphCommand[];
    stillMonitorsDefaultInput: (trackIds: readonly string[]) => boolean;
}>;

type PrepareNativeSessionStartInput = Readonly<{
    session: Readonly<{
        positionSeconds: number;
        sampleRate: number;
        monitor?: LiveGraphMonitorMode;
        transport?: Parameters<typeof rollNativeSessionTransport>[0]['transport'];
    }>;
    transport: NativeGraphTransport;
    defaultMonitor: LiveGraphMonitorMode;
    materialOwner: ReturnType<typeof nativeTimelineMaterialLeases.captureOwner>;
}>;

function buildModelRollValidator(
    commands: readonly AudioGraphCommand[],
    backend: ReturnType<typeof createNativeLiveGraphBackend>,
    epoch: number
): (() => void) | undefined {
    const waitsForModels = commands.some(
        (command) =>
            (command.kind === 'create-track-strip' || command.kind === 'create-bus-strip') &&
            command.devices.some((device) => device.grinderModel !== undefined)
    );
    if (!waitsForModels) {
        return undefined;
    }
    const project = trackStore.value;
    return () => {
        if (
            trackStore.value !== project ||
            nativeLiveGraphSession.backend !== backend ||
            nativeLiveGraphSession.rearmEpoch !== epoch
        ) {
            throw new Error('Native NAM project/session changed during material preparation');
        }
    };
}

/** Fresh synchronous preparation after the availability probe, before any carrier claim. */
export function prepareNativeSessionStart(
    input: PrepareNativeSessionStartInput
): Prepared | Readonly<{ outcome: 'projection-failed'; error: unknown }> {
    const monitor = input.session.monitor ?? input.defaultMonitor;
    const topology = readSessionTopology(monitor);
    // Read after the probe, so the batch describes the project as it stands
    // when it is actually sent rather than when the gesture happened.
    //
    // Parked, not rolling. The loop region arrives with the maps, one
    // awaited bridge round trip after this batch lands, and an engine
    // already rolling renders that whole round trip: press play a beat
    // before the loop end and it crosses the boundary before it is told
    // where the boundary is. `frames_until_loop_end` then reads a playhead
    // already past the region and never wraps again for the rest of the
    // session. A parked transport advances no playhead at all
    // (`advance_playhead` returns on `!is_playing`), so nothing can be
    // rendered ahead of the region that governs it.
    const programme = readSessionProgramme({ ...topology, sampleRate: input.session.sampleRate });
    // Here, because this is where the programme is applied.
    logProgrammeExclusions(programme.exclusions);
    // Material before the batch that names it, always: the native side
    // refuses a `schedule-clip` whose sample the pool does not hold, and it
    // refuses the whole batch with it. That ordering lives in
    // the backend, so both of this session's topology batches keep it.
    const parked = { playing: false, positionSeconds: input.session.positionSeconds } as const;
    // The programme travels beside the set it was projected against, never
    // implied from it: the two are one reading of the attach state, and a
    // batch built from one of each is a strip both carriers refuse.
    const projectTopology = (
        attachedInstanceIds: ReadonlySet<string>,
        against: LiveGraphProgramme,
        allowNativeInput = monitor === 'audible'
    ): readonly AudioGraphCommand[] =>
        projectSessionTopology({
            ...topology,
            attachedInstanceIds,
            transport: parked,
            monitor,
            programme: against,
            nativeMonitoredTrackIds: allowNativeInput ? topology.nativeMonitoredTrackIds : new Set(),
        });
    const { backend, finishCountInAdmission } = createSessionBackend(
        input.transport,
        input.materialOwner,
        input.session.transport
    );
    let firstCommands: readonly AudioGraphCommand[];
    try {
        firstCommands = projectTopology(topology.attachedInstanceIds, programme);
    } catch (error) {
        backend.dispose();
        return { outcome: 'projection-failed', error };
    }
    const epoch = nativeLiveGraphSession.rearmEpoch;
    const validateModelRoll = buildModelRollValidator(firstCommands, backend, epoch);
    const waitsForModels = validateModelRoll !== undefined;
    return {
        outcome: 'prepared',
        topology,
        monitor,
        programme,
        backend,
        finishCountInAdmission,
        firstCommands,
        waitsForModels,
        validateModelRoll,
        projectTopology,
        stillMonitorsDefaultInput: (trackIds) => {
            if (nativeLiveGraphSession.rearmEpoch !== epoch) {
                return false;
            }
            const current = readNativeMonitorTracks(readLiveStripTracks());
            return trackIds.every((trackId) => current.has(trackId));
        },
    };
}
