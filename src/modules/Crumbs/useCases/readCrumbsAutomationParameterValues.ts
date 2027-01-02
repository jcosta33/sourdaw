import { resolveCrumbsProjectParameters } from '../stores/crumbsStore';

/**
 * Complete Crumbs parameter base values for automation admission and base
 * restoration, filling omitted persisted keys with their declared defaults.
 */
export function readCrumbsAutomationParameterValues(device: {
    parameterValues: Readonly<Record<string, number>>;
}): Readonly<Record<string, number>> {
    return resolveCrumbsProjectParameters(device.parameterValues);
}
