import { appliedModulationValues, modulationRedelivery } from './modulationSlewState';

export function clearAppliedModulationValues(): void {
    appliedModulationValues.clear();
    modulationRedelivery.clear();
}
