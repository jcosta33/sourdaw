import { scheduleTrackGain } from '#/modules/AudioEngine/useCases';
import { dbToGain } from '#/utils/audioLevelLaw';

type ScheduleComposedTrackGainAutomationInput = {
    trackId: string;
    vcaGroupId?: string | null;
    value: number;
    minValue: number;
    time: number;
};

export function scheduleComposedTrackGainAutomation({
    trackId,
    value,
    minValue,
    time,
}: ScheduleComposedTrackGainAutomationInput): void {
    const linearGain = minValue < 0 ? dbToGain(value) : value;
    scheduleTrackGain(trackId, linearGain, time);
}
