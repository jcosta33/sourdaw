import { modulationDisplayDependencies, type ModulationDisplayDependencies } from './modulationDisplayDependencies';

export function readModulationDisplayDependencies(): ModulationDisplayDependencies {
    const dependencies = modulationDisplayDependencies.value;
    if (!dependencies) {
        throw new Error('Modulation display dependencies are not registered');
    }
    return dependencies;
}
