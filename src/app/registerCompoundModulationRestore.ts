import { keptLinkedDeviceParameterValues, linkedDeviceParameterValues } from '#/modules/Arrangement/useCases';
import { updateDeviceParameters } from '#/modules/AudioEngine/useCases';
import { compoundModulationRestorePort } from '#/modules/Automation/ports';
import { readOwnedAppliedAutomationValue } from '#/modules/Transport/useCases';

export function registerCompoundModulationRestore(): void {
    compoundModulationRestorePort.configure({
        kept: keptLinkedDeviceParameterValues,
        derive: linkedDeviceParameterValues,
        readAutomation: readOwnedAppliedAutomationValue,
        write: updateDeviceParameters,
    });
}
