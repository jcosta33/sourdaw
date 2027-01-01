import { modulationDisplayDependencies, type ModulationDisplayDependencies } from './modulationDisplayDependencies';

export function setModulationDisplayDependencies(value: ModulationDisplayDependencies): void {
    modulationDisplayDependencies.value = value;
}
