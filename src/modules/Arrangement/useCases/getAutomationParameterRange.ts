import { resolveAutomationParameter } from './resolveAutomationParameter';

type GetAutomationParameterRangeInput = {
    trackId: string;
    parameterTargetId: string;
};

export function getAutomationParameterRange({
    trackId,
    parameterTargetId,
}: GetAutomationParameterRangeInput): { minValue: number; maxValue: number } | null {
    const parameter = resolveAutomationParameter({ trackId, parameterTargetId });
    if (
        !parameter ||
        !Number.isFinite(parameter.minValue) ||
        !Number.isFinite(parameter.maxValue) ||
        parameter.maxValue <= parameter.minValue
    ) {
        return null;
    }

    return { minValue: parameter.minValue, maxValue: parameter.maxValue };
}
