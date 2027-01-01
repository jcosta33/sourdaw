import { type AppAction } from '#/utils/handlerContract';

import { type ProjectContext } from '../../models/ProjectContext';

import { formatContextTrackName } from './formatContextTrackName';

export function describeSendRange(
    action: Extract<AppAction, { type: 'automateSendRange' }>,
    context: ProjectContext
): string {
    const targetDescriptions = (action.payload.expectedSends ?? []).map((send) => {
        const trackName = formatContextTrackName(send.trackId, context);
        const lowered = send.level * 10 ** (-action.payload.reductionDb / 20);
        const target = trackName ? `"${trackName}"` : 'track';
        return `${target} ${String(send.level)}→${String(lowered)}`;
    });
    const busName = action.payload.busName ?? formatContextTrackName(action.payload.busId, context) ?? 'bus';
    const range =
        action.payload.startBeat === undefined || action.payload.endBeat === undefined
            ? action.payload.sectionName
            : `${action.payload.sectionName} beats ${String(action.payload.startBeat)}–${String(action.payload.endBeat)}`;
    return `Lower sends to "${busName}" by ${String(action.payload.reductionDb)} dB only in ${range}: ${targetDescriptions.join(', ')}`;
}
