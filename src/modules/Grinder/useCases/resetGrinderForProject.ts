import { grinderStore } from '../stores/grinderStore';
import { grinderTelemetryStore } from '../stores/grinderTelemetryStore';

import { grinderNeuralHydration } from './grinderNeuralHydrationState';
import { rectifierHeavyInstallations } from './grinderParamBridge/rectifierHeavyInstallationState';

/**
 * End every Grinder instance at a project switch. The persistent patch state,
 * volatile telemetry, and live neural hydration fences are keyed per device
 * instance and must not leak across a New Project or a project load (§13.1).
 */
export function resetGrinderForProject(): void {
    grinderNeuralHydration.resetForProject();
    rectifierHeavyInstallations.clear();
    grinderStore.set({});
    grinderTelemetryStore.set({});
}
