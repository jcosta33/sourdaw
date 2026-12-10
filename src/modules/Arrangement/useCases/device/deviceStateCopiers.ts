type Rollback = () => void;

/** Copies the state a module keeps for one device (keyed by device id) onto the device copied from it. */
export type DeviceStateCopier = (sourceDeviceId: string, targetDeviceId: string) => Rollback;

/**
 * The registered copiers by device type, held between `setDeviceStateCopiers` and `copyDeviceState`.
 * Some devices keep state outside the track, in their own module's document slot keyed by device id (a
 * Yeast rack). Arrangement may not import those modules, so the composition root (`#/app`) registers
 * one copier per device type.
 */
export const deviceStateCopiersByType = new Map<string, DeviceStateCopier>();
