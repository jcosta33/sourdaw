export type MixerAutomationParameter = 'gain' | 'pan';

type AppliedMixerValue = {
    laneId: string;
    value: number;
};

export const appliedMixerValues = new Map<string, Map<MixerAutomationParameter, AppliedMixerValue>>();

export function recordAppliedMixerValue(
    trackId: string,
    parameter: MixerAutomationParameter,
    laneId: string,
    value: number
): void {
    let values = appliedMixerValues.get(trackId);
    if (!values) {
        values = new Map();
        appliedMixerValues.set(trackId, values);
    }
    values.set(parameter, { laneId, value });
}

export function clearAppliedMixerValues(): void {
    appliedMixerValues.clear();
}
