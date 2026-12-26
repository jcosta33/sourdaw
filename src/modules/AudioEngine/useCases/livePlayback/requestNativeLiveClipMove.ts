import { logger } from '#/infra/logger/appLogger';
import { takeLaneStore, type Track } from '#/modules/Arrangement/stores';
import { readRecordingEngaged, tempoMapStore, transportStore } from '#/modules/Transport/stores';
import { notifyUser } from '#/utils/Notification/notifyUser';
import { valuesEqual } from '#/utils/structuralEquality';

import {
    type AudioGraphBackend,
    type AudioGraphClipPlayback,
    type AudioGraphCommand,
} from '../../models/AudioGraphBackend';

import { applyNativeClipBatch } from './applyNativeClipBatch';
import { isNativeProgrammeOutputOwned } from './isNativeProgrammeOutputOwned';
import { nativeLiveAutomationWriter } from './nativeLiveAutomationWriterState';
import {
    nativeLiveGraphSession,
    queueOnNativeLiveGraphSession,
    type NativeClipProgrammeSource,
} from './nativeLiveGraphSessionState';
import { readLiveGraphProgramme } from './readLiveGraphProgramme';

type Clip = Track['clips'][number];
type Placement = Readonly<{ clip: Clip; orderedClipIds: readonly string[] }>;
type Request = Readonly<{
    clipId: string;
    sourceTrackId: string;
    targetTrackId: string;
    expectedStartBeat: number;
    expectedEndBeat: number;
    ownsProject: () => boolean;
    readCommittedPlacement: () => Placement | null;
}>;
type Move = Readonly<{ source: NativeClipProgrammeSource; oldTrack: Track; target: Track; placement: Placement }>;
type Plan = Readonly<{
    source: NativeClipProgrammeSource;
    rows: readonly Track[];
    counts: ReadonlyMap<string, number>;
    commands: AudioGraphCommand[];
}>;

const generations = new WeakMap<object, Map<string, number>>();
const unresolvedNotices = new WeakMap<object, Set<string>>();
// A debug measurement took about 0.24 ms to clear one 64-clip strip.
// Bound rolling work to two such clears and matching additions until matched desktop timing.
const MAX_REMOVED_CLIPS = 128;
const MAX_CLIP_MUTATIONS = 256;

function warn(backend: object, request: Request): void {
    if (nativeLiveGraphSession.backend !== backend || !request.ownsProject() || !activeSession()) {
        return;
    }
    const clips = unresolvedNotices.get(backend) ?? new Set<string>();
    if (clips.has(request.clipId)) {
        return;
    }
    clips.add(request.clipId);
    unresolvedNotices.set(backend, clips);
    notifyUser('Stop and play again to refresh native playback for this clip edit.', 'warning');
}

function translatedAnchorMatches(before: number | undefined, after: number | undefined, delta: number): boolean {
    if (before === undefined || after === undefined) {
        return before === undefined && after === undefined;
    }
    if (!Number.isFinite(before) || !Number.isFinite(after) || !Number.isFinite(delta)) {
        return false;
    }
    const expected = before + delta;
    if (!Number.isFinite(expected)) {
        return false;
    }
    const tolerance = Number.EPSILON * 4 * Math.max(1, Math.abs(before), Math.abs(after), Math.abs(delta));
    return Math.abs(after - expected) <= tolerance;
}

function sameMaterial(a: Clip, b: Clip): boolean {
    function withoutPlacement(clip: Clip) {
        const {
            trackId: _trackId,
            startBeat: _startBeat,
            endBeat: _endBeat,
            loopOriginBeat: _loopOriginBeat,
            audioLoopPassOriginBeat: _audioLoopPassOriginBeat,
            ...material
        } = clip;
        return material;
    }
    const delta = b.startBeat - a.startBeat;
    return (
        valuesEqual(withoutPlacement(a), withoutPlacement(b)) &&
        translatedAnchorMatches(a.loopOriginBeat, b.loopOriginBeat, delta) &&
        translatedAnchorMatches(a.audioLoopPassOriginBeat, b.audioLoopPassOriginBeat, delta)
    );
}

function activeSession(): boolean {
    const session = nativeLiveGraphSession;
    return (
        session.rolling &&
        isNativeProgrammeOutputOwned() &&
        transportStore.value?.isPlaying === true &&
        session.startsPending === 0
    );
}

function eligibleClip(request: Request, oldClip: Clip, clip: Clip): boolean {
    const durationDifference = Math.abs(oldClip.endBeat - oldClip.startBeat - (clip.endBeat - clip.startBeat));
    const tolerance = Number.EPSILON * Math.max(1, Math.abs(oldClip.endBeat), Math.abs(clip.endBeat)) * 4;
    return (
        clip.type === 'audio' &&
        sameMaterial(oldClip, clip) &&
        clip.startBeat === request.expectedStartBeat &&
        clip.endBeat === request.expectedEndBeat &&
        durationDifference <= tolerance
    );
}

function eligibleTracks(request: Request, source: NativeClipProgrammeSource, oldTrack: Track, target: Track): boolean {
    const nativeIds = [request.sourceTrackId, oldTrack.id, target.id];
    if (!nativeIds.every((id) => nativeLiveGraphSession.carriedStripIds.has(id) && source.scheduledStripIds.has(id))) {
        return false;
    }
    if (
        [oldTrack, target].some(
            (track) => track.kind !== 'audio' || track.frozen || track.freezeState.status !== 'unfrozen'
        )
    ) {
        return false;
    }
    return !takeLaneStore.value?.lanes.some((lane) => lane.trackId === oldTrack.id || lane.trackId === target.id);
}

function hasFlatClock(source: NativeClipProgrammeSource): boolean {
    return (
        source.flatTempoBpm !== null &&
        tempoMapStore.value?.changes.length === 0 &&
        transportStore.value?.tempo === source.flatTempoBpm
    );
}

function readMove(request: Request): Move | null {
    const source = nativeLiveGraphSession.clipProgrammeSource;
    const placement = request.readCommittedPlacement();
    if (!source || !placement || !hasFlatClock(source)) {
        return null;
    }
    const oldTrack = source.stripTracks.find((track) => track.clips.some((clip) => clip.id === request.clipId));
    const oldClip = oldTrack?.clips.find((clip) => clip.id === request.clipId);
    const target = source.stripTracks.find((track) => track.id === request.targetTrackId);
    if (
        !oldTrack ||
        !oldClip ||
        !target ||
        placement.clip.trackId !== target.id ||
        !eligibleClip(request, oldClip, placement.clip) ||
        !eligibleTracks(request, source, oldTrack, target)
    ) {
        return null;
    }
    return { source, oldTrack, target, placement };
}

/** Preserve the installed rows, placing the moved clip beside its surviving committed neighbours. */
function insertByCommittedOrder(clips: readonly Clip[], placement: Placement): Clip[] {
    const position = placement.orderedClipIds.indexOf(placement.clip.id);
    const next = placement.orderedClipIds.slice(position + 1).find((id) => clips.some((clip) => clip.id === id));
    if (next) {
        const index = clips.findIndex((clip) => clip.id === next);
        return [...clips.slice(0, index), placement.clip, ...clips.slice(index)];
    }
    const previous = placement.orderedClipIds.slice(0, position).findLast((id) => clips.some((clip) => clip.id === id));
    const index = previous ? clips.findIndex((clip) => clip.id === previous) + 1 : clips.length;
    return [...clips.slice(0, index), placement.clip, ...clips.slice(index)];
}

function movedRows(move: Move): Track[] {
    const { source, oldTrack, target, placement } = move;
    return source.stripTracks.map((track) => {
        if (track.id !== oldTrack.id && track.id !== target.id) {
            return track;
        }
        if (oldTrack.id === target.id) {
            return {
                ...track,
                clips: track.clips.map((clip) => (clip.id === placement.clip.id ? placement.clip : clip)),
            };
        }
        const clips = track.clips.filter((clip) => clip.id !== placement.clip.id);
        return { ...track, clips: track.id === target.id ? insertByCommittedOrder(clips, placement) : clips };
    });
}

function fitsAutomationHorizon(playbacks: readonly AudioGraphClipPlayback[]): boolean {
    const pass = nativeLiveAutomationWriter.pass;
    if (!pass) {
        return false;
    }
    return (
        pass.looping ||
        playbacks.every((playback) => playback.startTime + playback.durationSeconds <= pass.programmeEndSeconds)
    );
}

function buildPlan(move: Move): Plan | null {
    const { source, oldTrack, target } = move;
    const ids = new Set([oldTrack.id, target.id]);
    const removed = [...ids].reduce((sum, id) => sum + (source.installedClipCounts.get(id) ?? 0), 0);
    if (removed > MAX_REMOVED_CLIPS) {
        return null;
    }
    const rows = movedRows(move);
    const affected = rows.filter((track) => ids.has(track.id));
    const session = nativeLiveGraphSession;
    const loop = session.loopEnabled && session.loopRegion ? session.loopRegion : null;
    const programme = readLiveGraphProgramme({
        stripTracks: affected,
        attachedInstanceIds: new Set(),
        sampleRate: source.sampleRate,
        compensationDelaysByStripId: session.compensationDelaysByStripId,
        loopRegion: loop,
    });
    const playbacks = affected.flatMap((track) => programme.playbacksByStripId.get(track.id) ?? []);
    if (
        programme.exclusions.length > 0 ||
        affected.some((track) => programme.webVoicedStripIds.has(track.id)) ||
        removed + playbacks.length > MAX_CLIP_MUTATIONS ||
        !fitsAutomationHorizon(playbacks)
    ) {
        return null;
    }
    const commands: AudioGraphCommand[] = affected.flatMap((track) => [
        { kind: 'clear-clips' as const, trackId: track.id },
        ...(programme.playbacksByStripId.get(track.id) ?? []).map((playback) => ({
            kind: 'schedule-clip' as const,
            playback,
        })),
    ]);
    const counts = new Map(source.installedClipCounts);
    for (const track of affected) {
        counts.set(track.id, programme.playbacksByStripId.get(track.id)?.length ?? 0);
    }
    return { source, rows, counts, commands };
}

function adoptPlan(owner: AudioGraphBackend, request: Request, plan: Plan): void {
    const session = nativeLiveGraphSession;
    if (session.backend === owner && session.clipProgrammeSource === plan.source && request.ownsProject()) {
        session.clipProgrammeSource = { ...plan.source, stripTracks: plan.rows, installedClipCounts: plan.counts };
        unresolvedNotices.get(owner)?.delete(request.clipId);
    }
}

async function applyMove(owner: AudioGraphBackend, request: Request): Promise<void> {
    if (!activeSession()) {
        return;
    }
    if (readRecordingEngaged()) {
        warn(owner, request);
        return;
    }
    const move = readMove(request);
    if (!move) {
        warn(owner, request);
        return;
    }
    const oldClip = move.oldTrack.clips.find((clip) => clip.id === request.clipId);
    if (move.oldTrack.id === move.target.id && valuesEqual(oldClip, move.placement.clip)) {
        unresolvedNotices.get(owner)?.delete(request.clipId);
        return;
    }
    const plan = buildPlan(move);
    if (!plan) {
        warn(owner, request);
        return;
    }
    const result = await applyNativeClipBatch({
        backend: owner,
        source: plan.source,
        batch: {
            schemaVersion: 1,
            commands: plan.commands,
            nativeLiveClipMoveAdmission: () => {
                if (
                    !activeSession() ||
                    readRecordingEngaged() ||
                    !hasFlatClock(plan.source) ||
                    nativeLiveGraphSession.backend !== owner ||
                    nativeLiveGraphSession.clipProgrammeSource !== plan.source ||
                    !request.ownsProject()
                ) {
                    throw new Error('Native clip move is no longer eligible');
                }
            },
        },
    });
    if (result.application !== 'applied') {
        warn(owner, request);
        return;
    }
    adoptPlan(owner, request, plan);
}

/** Enqueues only a committed single-clip move; the installed source remains authoritative. */
export function requestNativeLiveClipMove(request: Request): void {
    const owner = nativeLiveGraphSession.backend;
    if (!owner || !activeSession()) {
        return;
    }
    if (
        !nativeLiveGraphSession.carriedStripIds.has(request.sourceTrackId) &&
        !nativeLiveGraphSession.carriedStripIds.has(request.targetTrackId)
    ) {
        return;
    }
    const pending = generations.get(owner) ?? new Map<string, number>();
    generations.set(owner, pending);
    const generation = (pending.get(request.clipId) ?? 0) + 1;
    pending.set(request.clipId, generation);
    void queueOnNativeLiveGraphSession(async () => {
        if (
            pending.get(request.clipId) === generation &&
            request.ownsProject() &&
            nativeLiveGraphSession.backend === owner
        ) {
            await applyMove(owner, request);
        }
    })
        .catch((error: unknown) => {
            logger.warn(new Error('Native clip move could not be applied', { cause: error }));
            warn(owner, request);
        })
        .finally(() => {
            if (pending.get(request.clipId) === generation) {
                pending.delete(request.clipId);
            }
        });
}
