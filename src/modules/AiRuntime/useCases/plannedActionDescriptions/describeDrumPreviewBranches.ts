import { type AppAction } from '#/utils/handlerContract';

import { type ProjectContext } from '../../models/ProjectContext';

import { formatContextTrackName } from './formatContextTrackName';

export function describeDrumPreviewBranches(
    action: Extract<AppAction, { type: 'createDrumPreviewBranches' }>,
    context: ProjectContext
): string {
    const candidates = action.payload.candidates
        .map((candidate) => `"${candidate.branchName}" (${candidate.recipe})`)
        .join(', ');
    const kickTrackName = formatContextTrackName(action.payload.kick.trackId, context) ?? action.payload.kick.trackName;
    return `Create exactly three preview branches for "${action.payload.sectionName}" (beats ${String(action.payload.sectionStartBeat)}–${String(action.payload.sectionEndBeat)}): ${candidates}; preserve Kick track "${kickTrackName}" clip "${action.payload.kick.clipName}" exactly; vary only Snare clip "${action.payload.snare.clipName}" and Hi-Hat clip "${action.payload.hiHat.clipName}"; keep the source branch active and unchanged`;
}
