import { takeLaneStore, type Track } from '#/modules/Arrangement/stores';
import { readRecordingEngaged, tempoMapStore, transportStore } from '#/modules/Transport/stores';
import { logger } from '#/infra/logger/appLogger';
import { notifyUser } from '#/utils/Notification/notifyUser';
import { valuesEqual } from '#/utils/structuralEquality';

import { type AudioGraphCommand } from '../../models/AudioGraphBackend';

import { nativeLiveAutomationWriter } from './nativeLiveAutomationWriterState';
import { nativeLiveGraphSession, queueOnNativeLiveGraphSession } from './nativeLiveGraphSessionState';
import { readLiveGraphProgramme } from './readLiveGraphProgramme';

type Clip = Track['clips'][number];
type Request = Readonly<{
    clipId: string;
    sourceTrackId: string;
    targetTrackId: string;
    expectedStartBeat: number;
    expectedEndBeat: number;
    ownsProject: () => boolean;
    readCommittedClip: () => Clip | null;
}>;

const generations = new WeakMap<object, Map<string, number>>();
const warnedBackends = new WeakSet<object>();
// A debug measurement took about 0.24 ms to clear one 64-clip strip.
// Bound rolling work to two such clears and matching additions until matched desktop timing.
const MAX_REMOVED_CLIPS = 128;
const MAX_CLIP_MUTATIONS = 256;

function warn(backend: object, ownsProject: () => boolean): void {
    if (nativeLiveGraphSession.backend !== backend || !ownsProject() || warnedBackends.has(backend)) return;
    warnedBackends.add(backend);
    notifyUser('Stop and play again to refresh native playback for this clip edit.', 'warning');
}

function sameMaterial(a: Clip, b: Clip): boolean {
    const withoutPlacement = (clip: Clip) => {
        const { trackId, startBeat, endBeat, loopOriginBeat, audioLoopPassOriginBeat, ...material } = clip;
        return material;
    };
    return valuesEqual(withoutPlacement(a), withoutPlacement(b));
}

/** Enqueues only a committed single-clip move; the installed source remains authoritative. */
export function requestNativeLiveClipMove(request: Request): void {
    const owner = nativeLiveGraphSession.backend;
    if (
        !owner ||
        !nativeLiveGraphSession.rolling ||
        !nativeLiveGraphSession.audibleCarrier ||
        !transportStore.value?.isPlaying ||
        nativeLiveGraphSession.startsPending > 0
    )
        return;
    if (
        !nativeLiveGraphSession.carriedStripIds.has(request.sourceTrackId) &&
        !nativeLiveGraphSession.carriedStripIds.has(request.targetTrackId)
    )
        return;
    const pending = generations.get(owner) ?? new Map<string, number>();
    generations.set(owner, pending);
    const generation = (pending.get(request.clipId) ?? 0) + 1;
    pending.set(request.clipId, generation);
    void queueOnNativeLiveGraphSession(async () => {
        if (
            pending.get(request.clipId) !== generation ||
            !request.ownsProject() ||
            nativeLiveGraphSession.backend !== owner
        )
            return;
        const session = nativeLiveGraphSession;
        if (
            !session.rolling ||
            !session.audibleCarrier ||
            !transportStore.value?.isPlaying ||
            session.startsPending > 0
        )
            return;
        if (readRecordingEngaged()) {
            warn(owner, request.ownsProject);
            return;
        }
        const source = session.clipProgrammeSource;
        const clip = request.readCommittedClip();
        if (!source || !clip || clip.type !== 'audio') {
            warn(owner, request.ownsProject);
            return;
        }
        if (
            source.flatTempoBpm === null ||
            tempoMapStore.value?.changes.length !== 0 ||
            transportStore.value?.tempo !== source.flatTempoBpm
        ) {
            warn(owner, request.ownsProject);
            return;
        }
        const oldTrack = source.stripTracks.find((track) =>
            track.clips.some((candidate) => candidate.id === request.clipId)
        );
        const oldClip = oldTrack?.clips.find((candidate) => candidate.id === request.clipId);
        const target = source.stripTracks.find((track) => track.id === request.targetTrackId);
        if (
            !oldTrack ||
            !oldClip ||
            !target ||
            clip.trackId !== target.id ||
            !sameMaterial(oldClip, clip) ||
            clip.startBeat !== request.expectedStartBeat ||
            clip.endBeat !== request.expectedEndBeat ||
            Math.abs(oldClip.endBeat - oldClip.startBeat - (clip.endBeat - clip.startBeat)) >
                Number.EPSILON * Math.max(1, Math.abs(oldClip.endBeat), Math.abs(clip.endBeat)) * 4 ||
            ![request.sourceTrackId, oldTrack.id, target.id].every(
                (id) => session.carriedStripIds.has(id) && source.scheduledStripIds.has(id)
            ) ||
            [oldTrack, target].some(
                (track) => track.kind !== 'audio' || track.frozen || track.freezeState.status !== 'unfrozen'
            ) ||
            takeLaneStore.value?.lanes.some((lane) => lane.trackId === oldTrack.id || lane.trackId === target.id)
        ) {
            warn(owner, request.ownsProject);
            return;
        }
        if (oldTrack.id === target.id && valuesEqual(oldClip, clip)) return;
        const ids = new Set([oldTrack.id, target.id]);
        const removed = [...ids].reduce((sum, id) => sum + (id ? (source.installedClipCounts.get(id) ?? 0) : 0), 0);
        if (removed > MAX_REMOVED_CLIPS) {
            warn(owner, request.ownsProject);
            return;
        }
        const rows = source.stripTracks.map((track) => {
            if (!ids.has(track.id)) return track;
            if (oldTrack.id === target.id)
                return {
                    ...track,
                    clips: track.clips.map((candidate) => (candidate.id === request.clipId ? clip : candidate)),
                };
            const clips = track.clips.filter((candidate) => candidate.id !== request.clipId);
            if (track.id === target.id) clips.push(clip);
            return { ...track, clips };
        });
        const affected = rows.filter((track) => ids.has(track.id));
        const loop = session.loopEnabled && session.loopRegion ? session.loopRegion : null;
        const programme = readLiveGraphProgramme({
            stripTracks: affected,
            attachedInstanceIds: new Set(),
            sampleRate: source.sampleRate,
            compensationDelaysByStripId: session.compensationDelaysByStripId,
            loopRegion: loop,
        });
        const playbacks = affected.flatMap((track) => programme.playbacksByStripId.get(track.id) ?? []);
        const pass = nativeLiveAutomationWriter.pass;
        if (
            programme.exclusions.length ||
            affected.some((track) => programme.webVoicedStripIds.has(track.id)) ||
            removed + playbacks.length > MAX_CLIP_MUTATIONS ||
            !pass ||
            (!pass.looping &&
                playbacks.some((playback) => playback.startTime + playback.durationSeconds > pass.programmeEndSeconds))
        ) {
            warn(owner, request.ownsProject);
            return;
        }
        const commands: AudioGraphCommand[] = affected.flatMap((track) => [
            { kind: 'clear-clips' as const, trackId: track.id },
            ...(programme.playbacksByStripId.get(track.id) ?? []).map((playback) => ({
                kind: 'schedule-clip' as const,
                playback,
            })),
        ]);
        const result = await owner.apply({ schemaVersion: 1, commands });
        if (result.application !== 'applied') {
            warn(owner, request.ownsProject);
            return;
        }
        if (session.backend !== owner || session.clipProgrammeSource !== source || !request.ownsProject()) return;
        const counts = new Map(source.installedClipCounts);
        for (const track of affected) counts.set(track.id, programme.playbacksByStripId.get(track.id)?.length ?? 0);
        session.clipProgrammeSource = { ...source, stripTracks: rows, installedClipCounts: counts };
    })
        .catch((error: unknown) => {
            logger.warn(new Error('Native clip move could not be applied', { cause: error }));
            warn(owner, request.ownsProject);
        })
        .finally(() => {
            if (pending.get(request.clipId) === generation) pending.delete(request.clipId);
        });
}
