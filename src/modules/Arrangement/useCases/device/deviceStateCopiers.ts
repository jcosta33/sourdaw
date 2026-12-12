/** Copies the state a module keeps for one device (keyed by device id) onto the device copied from it. */
export type DeviceStateCopier = (sourceDeviceId: string, targetDeviceId: string) => () => void;

type DeviceStateCopiers = Readonly<Record<string, DeviceStateCopier>>;

let registeredCopiers: DeviceStateCopiers | null = null;

/**
 * Some devices keep state outside the track, in their own module's document slot keyed by device id (a
 * Yeast rack). Arrangement may not import those modules, so the composition root
 * (`#/app/registerDeviceStateCopiers`) fills one copier per device type once at boot, before any
 * command can run.
 */
export function setDeviceStateCopiers(copiers: DeviceStateCopiers): void {
    registeredCopiers = copiers;
}

export const deviceStateCopiers = {
    /**
     * Reading before registration throws rather than copying nothing: an unfilled port would let a
     * duplicate commit with its devices' module-kept state silently missing.
     */
    read(caller: string): DeviceStateCopiers {
        if (registeredCopiers === null) {
            throw new Error(
                `${caller}: device state copiers are not registered; call registerDeviceStateCopiers() from #/app/registerDeviceStateCopiers (bootstrap does this)`
            );
        }
        return registeredCopiers;
    },
};
