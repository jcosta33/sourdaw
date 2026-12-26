import { getFactoryPresets } from '#/modules/Arrangement/useCases';

import { type ProjectContext } from '../models/ProjectContext';
import { escapeRegExp } from '../transformers/escapeRegExp';

function blankExactNames(text: string, names: readonly string[]): string {
    const sorted = [...new Set(names.map((name) => name.trim()).filter((name) => name.length > 0))].toSorted(
        (left, right) => right.length - left.length
    );
    return sorted.reduce((masked, name) => {
        const pattern = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(name)}(?![\\p{L}\\p{N}])`, 'giu');
        return masked.replaceAll(pattern, (match) => ' '.repeat(match.length));
    }, text);
}

/**
 * Masks exact project object, device, and preset names in text, preserving offsets.
 */
export function maskProjectObjectNames(text: string, context: ProjectContext, _clauseSeparator: RegExp): string {
    const names = [
        ...context.tracks.flatMap((track) => [
            ...track.devices.map((device) => device.name ?? ''),
            ...track.clips.map((clip) => clip.name),
        ]),
        ...(context.availableDeviceTypes ?? []).map((device) => device.name),
        ...(context.markers ?? []).map((marker) => marker.name),
        ...(context.sections ?? []).map((section) => section.name),
        ...(context.adjustmentLayers ?? []).map((layer) => layer.name),
        ...getFactoryPresets().map((preset) => preset.name),
    ];
    return blankExactNames(text, names);
}
