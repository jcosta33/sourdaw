import { setDeviceStateCopiers, setDeviceStateFactories } from '#/modules/Arrangement/useCases';
import { createDefaultToasterDeviceState } from '#/modules/Toaster/useCases';
import { copyYeastRack } from '#/modules/Yeast/useCases';

/** Wires the state the device modules own into Arrangement's creation and duplication paths. */
export function registerDeviceStatePorts(): void {
    setDeviceStateFactories({ toaster: createDefaultToasterDeviceState });
    setDeviceStateCopiers({ yeast: copyYeastRack });
}
