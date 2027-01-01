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

function blankDeviceParameterNamesInClause(clause: string, context: ProjectContext): string {
    const devices = [
        ...(context.availableDeviceTypes ?? []).map((device) => ({
            name: device.name,
            params: (device.parameters ?? []).flatMap((param) => [param.id, param.name]),
        })),
        ...context.tracks.flatMap((track) =>
            track.devices.map((device) => ({
                name: device.name ?? '',
                params: (device.parameters ?? []).flatMap((param) => [param.id, param.name]),
            }))
        ),
    ];
    let result = clause;
    for (const device of devices) {
        const trimmed = device.name.trim();
        if (trimmed.length === 0 || device.params.length === 0) {
            continue;
        }
        const devicePattern = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(trimmed)}(?![\\p{L}\\p{N}])`, 'iu');
        if (devicePattern.test(result)) {
            result = blankExactNames(result, device.params);
        }
    }
    return result;
}

/**
 * Masks exact project object, device, device-parameter (when its device is named in the same
 * clause), and preset names in text, preserving offsets.
 */
export function maskProjectObjectNames(text: string, context: ProjectContext, clauseSeparator: RegExp): string {
    const splitFlags = clauseSeparator.flags.includes('u') ? clauseSeparator.flags : `${clauseSeparator.flags}u`;
    const withParamsMasked = text
        .split(new RegExp(`(${clauseSeparator.source})`, splitFlags))
        .map((segment, index) => (index % 2 === 0 ? blankDeviceParameterNamesInClause(segment, context) : segment))
        .join('');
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
    return blankExactNames(withParamsMasked, names);
}
