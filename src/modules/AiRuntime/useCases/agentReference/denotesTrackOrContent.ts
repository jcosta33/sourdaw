import { type ProjectContext } from '../../models/ProjectContext';

/** Whether the ids name the track itself, or a clip or device on it. */
export function denotesTrackOrContent(track: ProjectContext['tracks'][number], ids: ReadonlySet<string>): boolean {
    return (
        ids.has(track.id) ||
        track.clips.some((clip) => ids.has(clip.id)) ||
        track.devices.some((device) => ids.has(device.id))
    );
}
