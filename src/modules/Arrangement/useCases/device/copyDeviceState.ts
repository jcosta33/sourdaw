import { deviceStateCopiers } from './deviceStateCopiers';

/** Copies the device's module-kept state onto its copy, returning the rollback; a type with no copier has none. */
export function copyDeviceState(
    source: { id: string; type: string },
    target: { id: string; type: string }
): (() => void) | null {
    const copier = deviceStateCopiers.read('copyDeviceState')[source.type];
    return copier ? copier(source.id, target.id) : null;
}
