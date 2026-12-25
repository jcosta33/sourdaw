import { type ProjectContext } from '../../../models/ProjectContext';

import { maskProjectReferences } from './maskProjectReferences';
import { normalizePromptText } from './normalizePromptText';

function isBareMasterReference(reference: string): boolean {
    return normalizePromptText(reference) === 'master';
}

/**
 * The project's objects other than the master, less any whose whole name is the bare word "master":
 * a synth parameter named "Master" cannot tell the master apart from itself, so it never hides it.
 */
function getOtherThanMasterReferences(context: ProjectContext): ProjectContext {
    return {
        ...context,
        tracks: context.tracks
            .filter((track) => track.kind !== 'master' && !isBareMasterReference(track.name))
            .map((track) => ({
                ...track,
                clips: track.clips.filter((clip) => !isBareMasterReference(clip.name)),
                devices: track.devices.map((device) => ({
                    ...device,
                    id: isBareMasterReference(device.id) ? '' : device.id,
                    type: isBareMasterReference(device.type) ? '' : device.type,
                    parameters: device.parameters?.filter(
                        (parameter) => !isBareMasterReference(parameter.id) && !isBareMasterReference(parameter.name)
                    ),
                })),
            })),
    };
}

/** Masks every project reference other than the master itself, leaving bare "master" readable. */
export function maskNonMasterReferences(text: string, context: ProjectContext): string {
    return maskProjectReferences(text, getOtherThanMasterReferences(context));
}
