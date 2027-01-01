import { type AppAction } from '#/utils/handlerContract';

import { type ProjectContext } from '../../models/ProjectContext';
import { findContextClip } from '../../transformers/findContextClip';

import { formatContextTrackName } from './formatContextTrackName';

export function describeMovedClip(action: Extract<AppAction, { type: 'moveClip' }>, context: ProjectContext): string {
    const clip = findContextClip(context, action.payload.clipId);
    const trackName = formatContextTrackName(action.payload.trackId, context);
    if (clip && trackName !== null) {
        return `Move clip "${clip.name}" to track "${trackName}" at beat ${String(action.payload.startBeat)}`;
    }
    return `Move clip to beat ${String(action.payload.startBeat)}`;
}
