import { keptLinkedDeviceParameterValues, linkedDeviceParameterValues } from '#/modules/Arrangement/useCases';
import { nativeGlutenModulation } from '#/modules/AudioEngine/ports';
import { updateDeviceParameters } from '#/modules/AudioEngine/useCases';
import { compoundModulationRestorePort } from '#/modules/Automation/ports';
import {
    cancelModulationRedelivery,
    isGlutenLeafModulated,
    requestModulationRedelivery,
} from '#/modules/Automation/useCases';
import { readOwnedAppliedAutomationValue } from '#/modules/Transport/useCases';

export function registerCompoundModulationRestore(): void {
    nativeGlutenModulation.fill({
        isOwned: isGlutenLeafModulated,
        request: requestModulationRedelivery,
        cancel: cancelModulationRedelivery,
    });
    compoundModulationRestorePort.configure({
        kept: keptLinkedDeviceParameterValues,
        derive: linkedDeviceParameterValues,
        readAutomation: readOwnedAppliedAutomationValue,
        write: updateDeviceParameters,
    });
}
