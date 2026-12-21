/**
 * Place the running play's clips again for a loop region that moved (#7610).
 *
 * A compensated clip is cut at the loop seam (`splitPlaybackAtLoopSeam`), so
 * the parts the engine holds name the region they were cut for. When the
 * region moves, or looping turns on or off, every strip that holds clips gets
 * a `clear-clips` and its programme again in one batch, cut for the region the
 * engine now plays — one visibility, so no block renders a strip with its
 * clips half replaced.
 *
 * The programme is read from the tracks the play started with and placed at
 * the compensation it started with, so the clips land where the notes and
 * automation of the same play already are; the delay does not change during a
 * play. Only the strips the installed batch scheduled clips on are touched:
 * the carrier law decided those when the play started, and a loop edit does
 * not move a strip between carriers.
 *
 * The re-placement is whole or not at all. A loop shorter than the one the
 * play started on can cut a clip into more parts than its strip has slots
 * for; the producer then drops that clip, and installing the rest would
 * silence a clip the musician is hearing. So when the new cut drops a clip
 * the installed programme was sounding, nothing is sent: the clips stay cut
 * for the region before the edit, and the musician is told why.
 *
 * Runs inside the caller's session command, never queued on its own: it
 * belongs to the maps write that moved the region.
 */

import { logger } from '#/infra/logger/appLogger';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { type AudioGraphCommand } from '../../models/AudioGraphBackend';

import { applyNativeClipBatch } from './applyNativeClipBatch';
import { capacityExcludedClipIds } from './capacityExcludedClipIds';
import { installedClipCounts } from './installedClipCounts';
import { logProgrammeExclusions } from './logProgrammeExclusions';
import { type LoopSeconds } from './loopSeamFrames';
import { nativeLiveGraphSession, type NativeClipProgrammeSource } from './nativeLiveGraphSessionState';
import { type LiveGraphProgramme, type LiveGraphProgrammeExclusion } from './projectLiveGraphProgramme';
import { readLiveGraphProgramme } from './readLiveGraphProgramme';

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

/** The clips the installed programme sounds that the new cut has no room for. */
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

export async function replaceNativeLiveClipProgramme(loopRegion: LoopSeconds | null): Promise<boolean> {
    const backend = nativeLiveGraphSession.backend;
    const source = nativeLiveGraphSession.clipProgrammeSource;
    if (!backend || !source || source.scheduledStripIds.size === 0) {
        return false;
    }
    const programme = readLiveGraphProgramme({
        stripTracks: source.stripTracks,
        // Audio clips are placed whatever the engine holds; the attach state
        // only decides which MIDI strips Web Audio voices, which this batch
        // does not touch.
        attachedInstanceIds: new Set(),
        sampleRate: source.sampleRate,
        compensationDelaysByStripId: nativeLiveGraphSession.compensationDelaysByStripId,
        loopRegion,
    });
    const dropped = newlyDroppedForCapacity(source, programme.exclusions);
    if (dropped.length > 0) {
        refuseReplacement(dropped);
        return false;
    }
    // The re-read drops what session start would drop (it is the same
    // producer), so the clips it cannot carry are absent from the batch; say so
    // for the strips this batch replaces, as session start does for all.
    logProgrammeExclusions(programme.exclusions.filter((exclusion) => source.scheduledStripIds.has(exclusion.stripId)));
    const commands = clipReplacementCommands(source, programme);
    const result = await applyNativeClipBatch({ backend, source, batch: { schemaVersion: 1, commands } });
    if (result.application !== 'applied') {
        // A confirmed refusal keeps the previous cuts. An uncertain result
        // cannot establish what the engine holds, so the shared apply helper
        // drops the installed-source proof until the next play.
        logger.warn('[nativeLiveGraph] clip re-placement for the new loop region did not apply', {
            reason: result.reason,
        });
        return false;
    }
    if (nativeLiveGraphSession.clipProgrammeSource === source) {
        nativeLiveGraphSession.clipProgrammeSource = {
            ...source,
            flatTempoBpm: source.flatTempoBpm === programme.flatTempoBpm ? source.flatTempoBpm : null,
            installedClipCounts: installedClipCounts(commands),
            capacityExcludedClipIds: capacityExcludedClipIds(programme.exclusions),
        };
        return true;
    }
    return false;
}
