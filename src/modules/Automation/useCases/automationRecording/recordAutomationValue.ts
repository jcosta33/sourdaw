import { recordAutomationSample } from './recordAutomationSample';

export function recordAutomationValue(
    trackId: string,
    parameterId: string,
    value: number,
    beat: number,
    recordingOwner?: symbol
): void {
    recordAutomationSample({ trackId, parameterId, value, beat, recordingOwner });
}
