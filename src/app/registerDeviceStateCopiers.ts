import { setDeviceTemplateStateAdapters } from '#/modules/Arrangement/ports';
import { setDeviceStateCopiers } from '#/modules/Arrangement/useCases';
import { captureYeastTemplateState, copyYeastRack, prepareYeastTemplateRestore } from '#/modules/Yeast/useCases';

/** Fills the device-state copiers Arrangement cannot import: modules that keep a device's state keyed by its id. */
export function registerDeviceStateCopiers(): void {
    setDeviceStateCopiers({ yeast: copyYeastRack });
    setDeviceTemplateStateAdapters({
        yeast: { capture: captureYeastTemplateState, prepareRestore: prepareYeastTemplateRestore },
    });
}
