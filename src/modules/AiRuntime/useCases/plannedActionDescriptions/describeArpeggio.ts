import { type AppAction } from '#/utils/handlerContract';

import { type ProjectContext } from '../../models/ProjectContext';

import { formatContextTrackName } from './formatContextTrackName';

/** The syncopated arpeggio in words, or `null` until its scope facts are materialized. */
export function describeArpeggio(
    action: Extract<AppAction, { type: 'arpeggiate' }>,
    context: ProjectContext
): string | null {
    if (
        !action.payload.expectedTrackId ||
        !action.payload.trackName ||
        !action.payload.clipName ||
        !action.payload.expectedNotes ||
        !action.payload.addedNotes
    ) {
        return null;
    }
    const trackName = formatContextTrackName(action.payload.expectedTrackId, context) ?? action.payload.trackName;
    return `Track "${trackName}", clip "${action.payload.clipName}": add ${String(action.payload.addedNotes.length)} syncopated offbeat eighth-note arpeggio notes; preserve ${String(action.payload.expectedNotes.length)} source notes, absolute voicing, velocities, expression, and harmonic boundaries`;
}
