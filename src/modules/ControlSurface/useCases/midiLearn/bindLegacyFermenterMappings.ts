import { type MidiMapping } from '../../stores/midiLearnStore';

import { midiLearnDependenciesHolder } from './midiLearnDependencies';
import { resolveFermenterTarget } from './resolveFermenterTarget';

/**
 * Bind legacy `fermenterGlobalParam` mappings that lack a `deviceId` to the
 * first Fermenter present in the loaded project. Mappings that already carry a
 * `deviceId` (or other target types) are left untouched.
 */
export function bindLegacyFermenterMappings(mappings: readonly MidiMapping[]): {
    mappings: readonly MidiMapping[];
    changed: boolean;
} {
    const hasUnboundFermenterMapping = mappings.some(
        (mapping) => mapping.targetType === 'fermenterGlobalParam' && mapping.deviceId === undefined
    );
    if (!hasUnboundFermenterMapping) {
        return { mappings, changed: false };
    }

    const deps = midiLearnDependenciesHolder.current;
    if (!deps) {
        return { mappings, changed: false };
    }

    const target = resolveFermenterTarget(deps, undefined);
    if (!target) {
        return { mappings, changed: false };
    }

    return {
        mappings: mappings.map((mapping) => {
            if (mapping.targetType === 'fermenterGlobalParam' && mapping.deviceId === undefined) {
                return { ...mapping, deviceId: target.deviceId };
            }
            return mapping;
        }),
        changed: true,
    };
}
