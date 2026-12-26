import { updateDeviceParameters } from '#/modules/AudioEngine/useCases';
import { compoundModulationRestorePort } from '#/modules/Automation/ports';
import { readOwnedAppliedAutomationValue } from '#/modules/Transport/useCases';

export function registerCompoundModulationRestore(): void {
    compoundModulationRestorePort.configure({
        readAutomation: readOwnedAppliedAutomationValue,
        write: updateDeviceParameters,
    });
}
