import { type ProjectData, type ProjectTrack } from './projectDataContract';

function hasAutomationPoints(project: ProjectData): boolean {
    const lanes = project.automation?.lanes ?? [];
    return lanes.some((lane) => lane.points.length > 0 || (lane.objects ?? []).some((obj) => obj.points.length > 0));
}

function hasTrackSends(tracks: readonly ProjectTrack[]): boolean {
    return tracks.some((track) => (track.sends?.length ?? 0) > 0);
}

function hasClipFades(tracks: readonly ProjectTrack[]): boolean {
    return tracks.some((track) =>
        track.clips.some((clip) => (clip.fadeInBeats ?? 0) > 0 || (clip.fadeOutBeats ?? 0) > 0)
    );
}

function hasClipLoops(tracks: readonly ProjectTrack[]): boolean {
    return tracks.some((track) => track.clips.some((clip) => Boolean(clip.loopEnabled)));
}

function hasClipGain(tracks: readonly ProjectTrack[]): boolean {
    return tracks.some((track) => track.clips.some((clip) => clip.gain !== undefined && clip.gain !== 1));
}

function hasPluginSettings(tracks: readonly ProjectTrack[]): boolean {
    return tracks.some((track) =>
        (track.devices ?? []).some(
            (device) =>
                Object.keys(device.parameterValues ?? {}).length > 0 ||
                Boolean(device.externalStateChunk) ||
                Boolean(device.deviceState)
        )
    );
}

export function collectDawProjectExportOmissions(project: ProjectData): string[] {
    const omitted: string[] = [];
    const tracks = project.arrangement?.tracks ?? [];

    if (hasAutomationPoints(project)) {
        omitted.push('automation');
    }
    if (hasTrackSends(tracks)) {
        omitted.push('sends');
    }
    if (hasClipFades(tracks)) {
        omitted.push('clip fades');
    }
    if (hasClipLoops(tracks)) {
        omitted.push('clip loops');
    }
    if (hasClipGain(tracks)) {
        omitted.push('clip gain');
    }
    if (hasPluginSettings(tracks)) {
        omitted.push('plug-in settings');
    }

    return omitted;
}
