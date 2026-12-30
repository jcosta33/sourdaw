import { type ModulationDependencies, modulationDependenciesPort } from './modulationDependencies';

export function readAutomationValues(
    device: Parameters<NonNullable<ModulationDependencies['resolveAutomationValues']>>[0]
) {
    const resolve = modulationDependenciesPort.read().resolveAutomationValues;
    return resolve ? resolve(device) : device.parameterValues;
}
