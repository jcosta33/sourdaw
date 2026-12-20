import { type AudioGraphCommand } from '../../models/AudioGraphBackend';
import { type NativeClipProgrammeSource } from './nativeLiveGraphSessionState';
import { type LiveGraphProgramme } from './projectLiveGraphProgramme';

export function clipReplacementCommands(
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
