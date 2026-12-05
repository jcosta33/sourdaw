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
 * automation of the same play already are. Only the strips the installed
 * batch scheduled clips on are touched: the carrier law decided those when
 * the play started, and a loop edit does not move a strip between carriers.
 *
 * Runs inside the caller's session command, never queued on its own: it
 * belongs to the maps write that moved the region.
 */

import { logger } from '#/infra/logger/appLogger';

import { type AudioGraphCommand } from '../../models/AudioGraphBackend';

import { logProgrammeExclusions } from './logProgrammeExclusions';
import { nativeLiveGraphSession, type NativeClipProgrammeSource } from './nativeLiveGraphSessionState';
import { type LiveGraphProgramme } from './projectLiveGraphProgramme';
import { readLiveGraphProgramme } from './readLiveGraphProgramme';
import { type LoopSeconds } from './splitPlaybackAtLoopSeam';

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

export async function replaceNativeLiveClipProgramme(loopRegion: LoopSeconds | null): Promise<void> {
    const backend = nativeLiveGraphSession.backend;
    const source = nativeLiveGraphSession.clipProgrammeSource;
    if (!backend || !source || source.scheduledStripIds.size === 0) {
        return;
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
    // The re-read drops what session start would drop (it is the same
    // producer), so the clips it cannot carry are absent from the batch; say so
    // for the strips this batch replaces, as session start does for all.
    logProgrammeExclusions(programme.exclusions.filter((exclusion) => source.scheduledStripIds.has(exclusion.stripId)));
    const result = await backend.apply({ schemaVersion: 1, commands: clipReplacementCommands(source, programme) });
    if (result.application !== 'applied') {
        // A refused batch leaves the clips cut for the previous region until
        // the next play places them again; one that needs reconciling is the
        // backend's to report like any other. Either way the musician hears
        // the loop as it played before the edit, which is worth a trace.
        logger.warn('[nativeLiveGraph] clip re-placement for the new loop region did not apply', {
            reason: result.reason,
        });
    }
}
