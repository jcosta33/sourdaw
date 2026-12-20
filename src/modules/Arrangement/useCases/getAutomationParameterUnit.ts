import { resolveAutomationParameter } from './resolveAutomationParameter';

type GetAutomationParameterUnitInput = {
    trackId: string;
    parameterTargetId: string;
};

/**
 * The unit a resolved automation parameter is displayed in: '' for a unitless
 * descriptor parameter, null when the target does not resolve to one.
 */
export function getAutomationParameterUnit({
    trackId,
    parameterTargetId,
}: GetAutomationParameterUnitInput): string | null {
    return resolveAutomationParameter({ trackId, parameterTargetId })?.unit ?? null;
}
