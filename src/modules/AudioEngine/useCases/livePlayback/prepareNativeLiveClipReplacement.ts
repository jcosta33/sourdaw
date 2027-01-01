import { logger } from '#/infra/logger/appLogger';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { type AudioGraphCommand } from '../../models/AudioGraphBackend';

import { capacityExcludedClipIds } from './capacityExcludedClipIds';
import { installedClipCounts } from './installedClipCounts';
import { logProgrammeExclusions } from './logProgrammeExclusions';
import { type LoopSeconds } from './loopSeamFrames';
import { nativeLiveGraphSession, type NativeClipProgrammeSource } from './nativeLiveGraphSessionState';
import { type LiveGraphProgramme, type LiveGraphProgrammeExclusion } from './projectLiveGraphProgramme';
import { readLiveGraphProgramme } from './readLiveGraphProgramme';

export type PreparedNativeLiveClipReplacement =
    | Readonly<{ kind: 'none' }>
    | Readonly<{ kind: 'refused-capacity' }>
    | Readonly<{
          kind: 'ready';
          source: NativeClipProgrammeSource;
          commands: readonly AudioGraphCommand[];
          tempoReprojectionSafe: boolean;
          commit: () => void;
      }>;

function clipReplacementCommands(
    source: NativeClipProgrammeSource,
    programme: LiveGraphProgramme
): AudioGraphCommand[] {
    return source.stripTracks
        .filter((track) => source.scheduledStripIds.has(track.id))
        .flatMap((track): AudioGraphCommand[] => [
            { kind: 'clear-clips', trackId: track.id },
            ...(programme.playbacksByStripId.get(track.id) ?? []).map((playback): AudioGraphCommand => ({
                kind: 'schedule-clip',
                playback,
            })),
        ]);
}

function supportsTempoReprojection(source: NativeClipProgrammeSource, programme: LiveGraphProgramme): boolean {
    if (
        source.tempoReprojectionSafe !== true ||
        programme.webVoicedStripIds.size > 0 ||
        programme.bakedStripIds.size > 0
    ) {
        return false;
    }
    if (programme.exclusions.some((exclusion) => !source.capacityExcludedClipIds.has(exclusion.subjectId))) {
        return false;
    }
    return source.stripTracks.every((track) => {
        if (!source.scheduledStripIds.has(track.id)) {
            return true;
        }
        return (
            track.freezeState.status !== 'frozen' &&
            track.clips.every((clip) => {
                if (clip.type !== 'audio') {
                    return true;
                }
                if (clip.audioOffsetSeconds === undefined && (clip.audioOffsetBeats ?? 0) !== 0) {
                    return false;
                }
                return (
                    !clip.loopEnabled ||
                    (clip.audioLoopStartSeconds !== undefined &&
                        clip.audioLoopPassEntrySeconds !== undefined &&
                        clip.audioLoopPassOriginBeat !== undefined)
                );
            })
        );
    });
}

function newlyDroppedForCapacity(
    source: NativeClipProgrammeSource,
    exclusions: readonly LiveGraphProgrammeExclusion[]
): readonly LiveGraphProgrammeExclusion[] {
    return exclusions.filter(
        (exclusion) =>
            exclusion.cause === 'clip-capacity' &&
            source.scheduledStripIds.has(exclusion.stripId) &&
            !source.capacityExcludedClipIds.has(exclusion.subjectId)
    );
}

function refuseReplacement(dropped: readonly LiveGraphProgrammeExclusion[]): void {
    for (const exclusion of dropped) {
        logger.warn(`[nativeLiveGraph] loop edit kept the previous clip cuts: ${exclusion.reason}`);
    }
    notifyUser(
        'The loop region changed, but a clip would need more native clip slots than its track has to play ' +
            'across the new loop. Playback keeps the clips placed for the previous loop until you play again.',
        'warning'
    );
}

/**
 * Prepare a clip re-cut for `loopRegion` without mutating installed session
 * state until the caller's fenced engine batch applies (#7741).
 */
export function prepareNativeLiveClipReplacement(loopRegion: LoopSeconds | null): PreparedNativeLiveClipReplacement {
    const source = nativeLiveGraphSession.clipProgrammeSource;
    if (!nativeLiveGraphSession.backend || !source || source.scheduledStripIds.size === 0) {
        return { kind: 'none' };
    }
    const programme = readLiveGraphProgramme({
        stripTracks: source.stripTracks,
        attachedInstanceIds: new Set(),
        sampleRate: source.sampleRate,
        compensationDelaysByStripId: nativeLiveGraphSession.compensationDelaysByStripId,
        loopRegion,
    });
    const dropped = newlyDroppedForCapacity(source, programme.exclusions);
    if (dropped.length > 0) {
        refuseReplacement(dropped);
        return { kind: 'refused-capacity' };
    }
    const exclusionsToLog = programme.exclusions.filter((exclusion) => source.scheduledStripIds.has(exclusion.stripId));
    const commands = clipReplacementCommands(source, programme);
    return {
        kind: 'ready',
        source,
        commands,
        tempoReprojectionSafe: supportsTempoReprojection(source, programme),
        commit: () => {
            logProgrammeExclusions(exclusionsToLog);
            if (nativeLiveGraphSession.clipProgrammeSource === source) {
                nativeLiveGraphSession.clipProgrammeSource = {
                    ...source,
                    flatTempoBpm: source.flatTempoBpm === programme.flatTempoBpm ? source.flatTempoBpm : null,
                    installedClipCounts: installedClipCounts(commands),
                    capacityExcludedClipIds: capacityExcludedClipIds(programme.exclusions),
                    tempoReprojectionSafe: programme.tempoReprojectionSafe === true,
                };
            }
        },
    };
}
