import { type ProjectContext } from '../../models/ProjectContext';

/** The name of every object in the project, which a value or fragment read in the text never runs into. */
export function getProjectObjectNames(context: ProjectContext): string[] {
    const trackNames = context.tracks.flatMap((track) => [
        track.name,
        ...track.clips.map((clip) => clip.name),
        ...track.devices.flatMap((device) => (device.name === undefined ? [] : [device.name])),
    ]);
    const laneNames = (context.automationLanes ?? []).map((lane) => lane.name);
    const layerNames = (context.adjustmentLayers ?? []).map((layer) => layer.name);
    return [...trackNames, ...laneNames, ...layerNames];
}
