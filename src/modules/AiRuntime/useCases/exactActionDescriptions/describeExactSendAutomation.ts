import { type AppAction } from '#/utils/handlerContract';

import { type ProjectContext } from '../../models/ProjectContext';
import { formatContextTrackName } from '../plannedActionDescriptions/formatContextTrackName';

import { formatDecibelsFromGain } from './formatDecibelsFromGain';

/** The tail send automation in words, or `null` until its ranges and tracks are materialized. */
export function describeExactSendAutomation(
    action: Extract<AppAction, { type: 'automateSendRanges' }>,
    context: ProjectContext
): string | null {
    if (!action.payload.ranges || !action.payload.expectedTracks) {
        return null;
    }
    const targets = action.payload.expectedTracks
        .map((track) => {
            const trackName = formatContextTrackName(track.trackId, context) ?? track.trackName;
            return `"${trackName}" ${formatDecibelsFromGain(track.sendLevel)}→${String(action.payload.targetLevelDb)} dB`;
        })
        .join(', ');
    const ranges = action.payload.ranges
        .map(
            (range) =>
                `"${range.sectionName}" ramp beats ${String(range.automationStartBeat)}–${String(range.endBeat)}`
        )
        .join(', ');
    const busName = formatContextTrackName(action.payload.busId, context) ?? action.payload.busName ?? 'bus';
    return `Automate sends to "${busName}" over the final ${String(action.payload.tailBars)} bars: ${targets}; ${ranges}; restore base levels at each section end`;
}
