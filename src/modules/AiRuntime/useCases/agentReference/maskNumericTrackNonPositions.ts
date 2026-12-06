import { type ProjectContext } from '../../models/ProjectContext';

import { escapeRegExp } from './groundingStrategies/escapeRegExp';
import { maskProjectReferences } from './groundingStrategies/maskProjectReferences';
import { maskQuotedLabels } from './groundingStrategies/maskQuotedLabels';

function getProjectDeviceNames(context: ProjectContext): string[] {
    const names = context.tracks.flatMap((track) =>
        track.devices.flatMap((device) => (device.name === undefined ? [] : [device.name]))
    );
    return Array.from(new Set(names))
        .filter((name) => name.trim().length > 0 && !/^\d+$/u.test(name.trim()))
        .sort((left, right) => right.length - left.length);
}

/**
 * Masks quoted labels, project device names (outside `track ...`), and project references with
 * equal-length runs before numeric track position syntax detection.
 */
export function maskNumericTrackNonPositions(text: string, context: ProjectContext): string {
    const maskedQuoted = maskQuotedLabels(text);
    const maskedDevices = getProjectDeviceNames(context).reduce((current, name) => {
        const pattern = new RegExp(
            `(?<!\\btracks?\\s+)(?<![\\p{L}\\p{N}])${escapeRegExp(name)}(?![\\p{L}\\p{N}])`,
            'giu'
        );
        return current.replaceAll(pattern, (match) => ' '.repeat(match.length));
    }, maskedQuoted);
    return maskProjectReferences(maskedDevices, context);
}
