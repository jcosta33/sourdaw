/**
 * The live programme, read off project truth (#3068).
 *
 * `projectLiveGraphProgramme` is pure and takes its clock, its material and
 * its compensation as functions; this is the one place that binds them to the
 * stores. Both callers go through it — the play gesture, which needs the
 * commands, and the sample prime, which needs only the material they name —
 * so a prime can never register a different set of buffers from the one the
 * batch will play.
 *
 * The tempo projection comes from `offlinePpqEndpointProjectorState`, the
 * projector the composition root injects (`configureOfflinePpqEndpointProjection`
 * in `bootstrap.ts`). Its name says offline because the export needed it
 * first; what it holds is Transport's own beat arithmetic, which AudioEngine
 * may not import directly, and using the *same* injected law is what keeps the
 * live placement and the bounced placement on one grid. An unconfigured
 * projector answers no programme rather than a guessed one — the same refusal
 * `resolveRenderContext` leaves its callers to make.
 */

import { takeLaneStore } from '#/modules/Arrangement/stores';
import { DEFAULT_TEMPO_BPM, tempoMapStore, transportStore } from '#/modules/Transport/stores';

import {
    offlinePpqEndpointProjectorState,
    type OfflinePpqEndpointProjector,
} from '../../repositories/offlineScheduler/offlinePpqEndpointProjectorState';
import { audioBufferCache } from '../../stores/audioBufferCache';
import { getCompensationDelay } from '../latencyCompensation/compensation/getCompensationDelay';

import { type LoopSeconds } from './loopSeamFrames';
import {
    projectLiveGraphProgramme,
    type LiveGraphProgramme,
    type LiveGraphProgrammeInput,
} from './projectLiveGraphProgramme';
import { stripIdsHoldingLiveClips } from './stripIdsHoldingLiveClips';

/**
 * What a session with no clock to place its material on holds: no native
 * playback at all, and therefore every strip holding a live clip named as one
 * Web Audio alone voices. Leaving that set empty would tell the carrier law
 * those strips have nothing to sound, and it would gate them out of the only
 * carrier playing them.
 */
function noProgramme(stripTracks: LiveGraphProgrammeInput['stripTracks']): LiveGraphProgramme {
    return {
        playbacksByStripId: new Map(),
        bakedStripIds: new Set(),
        webVoicedStripIds: stripIdsHoldingLiveClips(stripTracks),
        exclusions: [],
        // No clip was placed, so there is no figure for the notes to keep.
        compensationDelaysByStripId: new Map(),
    };
}

export type ReadLiveGraphProgrammeInput = Readonly<{
    /** The strips this session builds, in project order. */
    stripTracks: LiveGraphProgrammeInput['stripTracks'];
    /**
     * The instances the native engine currently owns, from {@link readAttachedEngineInstanceIds}.
     *
     * The caller's, not read here, for the same reason the topology takes it:
     * a session threads one attach state through every projection it makes, so
     * the programme and the topology cannot disagree about which instruments
     * the engine holds.
     */
    attachedInstanceIds: LiveGraphProgrammeInput['attachedInstanceIds'];
    /**
     * The frame grid every beat is placed on. The caller's, because the clock
     * a session is placed on belongs to whoever owns the transport — the same
     * reason `transportMaps` is passed in rather than read here.
     */
    sampleRate: number;
    /**
     * The strips the native engine carries whose chains hold a device it
     * compensates itself.
     *
     * Empty by default, which is what a web-carried session wants: every
     * device counts, and a gated-shut worklet's reported figure is what aligns
     * the strip. A native session names its own carriers here so the engine's
     * hold is not counted a second time on this side.
     */
    engineHostedStripIds?: ReadonlySet<string>;
    /**
     * The compensation to place each strip's clips with, when the caller is
     * re-placing clips a running play already placed: the notes and
     * automation of that play keep the figure it started with, so its clips
     * must too. Absent, each strip's live figure is read.
     */
    compensationDelaysByStripId?: ReadonlyMap<string, number>;
    /**
     * The loop region the engine applied, in engine seconds, when the caller
     * holds it (`null` when the engine does not loop). Absent, the transport's
     * own loop is read and placed on this programme's clock.
     */
    loopRegion?: LoopSeconds | null;
}>;

function transportLoopSeconds(project: OfflinePpqEndpointProjector, sampleRate: number): LoopSeconds | null {
    const transport = transportStore.value;
    if (!transport?.isLooping || transport.loopEnd <= transport.loopStart) {
        return null;
    }
    const { startSeconds, endSeconds } = project({
        startPpq: transport.loopStart,
        endPpq: transport.loopEnd,
        defaultTempo: transport.tempo,
        sampleRate,
        changes: tempoMapStore.value?.changes ?? [],
    });
    return { startSeconds, endSeconds };
}

export function readLiveGraphProgramme(input: ReadLiveGraphProgrammeInput): LiveGraphProgramme {
    const { project, resolveTempoAtBeat } = offlinePpqEndpointProjectorState;
    if (!project || !resolveTempoAtBeat) {
        return noProgramme(input.stripTracks);
    }
    const placedDelays = input.compensationDelaysByStripId;
    const defaultTempo = transportStore.value?.tempo ?? DEFAULT_TEMPO_BPM;
    const changes = tempoMapStore.value?.changes ?? [];
    const lanes = takeLaneStore.value?.lanes ?? [];
    const programme = projectLiveGraphProgramme({
        stripTracks: input.stripTracks,
        attachedInstanceIds: input.attachedInstanceIds,
        sampleRate: input.sampleRate,
        defaultTempo,
        changes,
        projectPpqEndpoints: project,
        resolveTempoAtBeat,
        readBuffer: (bufferId) => audioBufferCache.get(bufferId),
        compensationDelaySeconds: (stripId) =>
            placedDelays?.get(stripId) ?? getCompensationDelay(stripId, undefined, input.engineHostedStripIds),
        loopRegion: input.loopRegion === undefined ? transportLoopSeconds(project, input.sampleRate) : input.loopRegion,
    });
    const scheduled = programme.playbacksByStripId;
    const tempoReprojectionSafe =
        !input.stripTracks.some((track) => scheduled.has(track.id) && track.freezeState.status === 'frozen') &&
        !lanes.some(
            (lane) =>
                scheduled.has(lane.trackId) &&
                (lane.activeCompRegions.length > 0 || (lane.baseGapAudioSources?.length ?? 0) > 0)
        );
    if (changes.length === 0) {
        return { ...programme, flatTempoBpm: defaultTempo, tempoReprojectionSafe };
    }
    return { ...programme, tempoReprojectionSafe };
}
