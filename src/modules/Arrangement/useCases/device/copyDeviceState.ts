import { deviceStateCopiersByType } from './deviceStateCopiers';

/** Copies the device's module-kept state onto its copy, returning the rollback; a type with no copier has none. */
export function copyDeviceState(
    source: { id: string; type: string },
    target: { id: string; type: string }
): (() => void) | null {
    return deviceStateCopiersByType.get(source.type)?.(source.id, target.id) ?? null;
}
