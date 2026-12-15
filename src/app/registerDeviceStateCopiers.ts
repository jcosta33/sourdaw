import { setDeviceStateCopiers } from '#/modules/Arrangement/useCases';
import { copyYeastRack } from '#/modules/Yeast/useCases';

/** Fills the device-state copiers Arrangement cannot import: modules that keep a device's state keyed by its id. */
export function registerDeviceStateCopiers(): void {
    setDeviceStateCopiers({ yeast: copyYeastRack });
}
