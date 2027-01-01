import { type AppAction } from '#/utils/handlerContract';

import { type ProjectContext } from '../../models/ProjectContext';
import { formatContextTrackName } from '../plannedActionDescriptions/formatContextTrackName';

/** The section gain lift in words, or `null` until its tracks are materialized. */
export function describeExactTrackGainRange(
    action: Extract<AppAction, { type: 'automateTrackGainRange' }>,
    context: ProjectContext
): string | null {
    if (!action.payload.expectedTracks) {
        return null;
    }
    const targets = action.payload.expectedTracks
        .map((track) => {
            const trackName = formatContextTrackName(track.trackId, context) ?? track.trackName;
            return `"${trackName}" ${String(track.gain)}→${String(track.gain * 10 ** (action.payload.gainDb / 20))}`;
        })
        .join(', ');
    return `Lift ${targets} by ${String(action.payload.gainDb)} dB only in ${action.payload.sectionName} beats ${String(action.payload.startBeat)}–${String(action.payload.endBeat)}`;
}
