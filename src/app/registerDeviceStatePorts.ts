import { setDeviceStateFactories } from '#/modules/Arrangement/useCases';
import { createDefaultToasterDeviceState } from '#/modules/Toaster/useCases';

import { registerDeviceStateCopiers } from './registerDeviceStateCopiers';

/** Wires the state the device modules own into Arrangement's creation and duplication paths. */
export function registerDeviceStatePorts(): void {
    setDeviceStateFactories({ toaster: createDefaultToasterDeviceState });
    registerDeviceStateCopiers();
}
