import { type AudioGraphCommand } from '../../models/AudioGraphBackend';
import { capacityExcludedClipIds } from './capacityExcludedClipIds';
import { clipReplacementCommands } from './clipReplacementCommands';
import { installedClipCounts } from './installedClipCounts';
import { type LoopSeconds } from './loopSeamFrames';
import { nativeLiveGraphSession, type NativeClipProgrammeSource } from './nativeLiveGraphSessionState';
import { newlyDroppedForCapacity } from './newlyDroppedForCapacity';
import { readLiveGraphProgramme } from './readLiveGraphProgramme';

/** Prepare one replacement against the current project clock without publishing it. */
export function prepareNativeTempoLoopProgramme(
    source: NativeClipProgrammeSource,
    loopRegion: LoopSeconds
): Readonly<{ commands: AudioGraphCommand[]; nextSource: NativeClipProgrammeSource }> | null {
    if (source.tempoReprojectionSafe !== true) {
        return null;
    }
    for (const previous of source.stripTracks) {
        if (!source.scheduledStripIds.has(previous.id)) {
            continue;
        }
        if (
            previous.freezeState.status === 'frozen' ||
            previous.clips.some(
                (clip) =>
                    clip.type === 'audio' &&
                    ((clip.audioOffsetSeconds === undefined && (clip.audioOffsetBeats ?? 0) !== 0) ||
                        (clip.loopEnabled &&
                            (clip.audioLoopStartSeconds === undefined ||
                                clip.audioLoopPassEntrySeconds === undefined ||
                                clip.audioLoopPassOriginBeat === undefined)))
            )
        ) {
            return null;
        }
    }
    const programme = readLiveGraphProgramme({
        stripTracks: source.stripTracks,
        attachedInstanceIds: new Set(),
        sampleRate: source.sampleRate,
        compensationDelaysByStripId: nativeLiveGraphSession.compensationDelaysByStripId,
        loopRegion,
    });
    if (newlyDroppedForCapacity(source, programme.exclusions).length > 0) {
        throw new Error('The new tempo cannot retain the installed native clip programme');
    }
    if (programme.webVoicedStripIds.size > 0 || programme.bakedStripIds.size > 0) {
        return null;
    }
    if (programme.exclusions.some((exclusion) => !source.capacityExcludedClipIds.has(exclusion.subjectId))) {
        throw new Error('The new tempo cannot retain the installed native clip programme');
    }
    const commands = clipReplacementCommands(source, programme);
    return {
        commands,
        nextSource: {
            ...source,
            flatTempoBpm: programme.flatTempoBpm ?? null,
            installedClipCounts: installedClipCounts(commands),
            capacityExcludedClipIds: capacityExcludedClipIds(programme.exclusions),
            tempoReprojectionSafe: programme.tempoReprojectionSafe === true,
        },
    };
}
