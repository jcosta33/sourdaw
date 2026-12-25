import { type AppAction } from '#/utils/handlerContract';

import { type ProjectContext } from '../models/ProjectContext';

import { hasBareRootPosition } from './agentReference/groundingStrategies/hasBareRootPosition';
import { hasChordVocabulary } from './agentReference/groundingStrategies/hasChordVocabulary';
import { maskChordPrompt } from './agentReference/groundingStrategies/maskChordPrompt';

export const UNPLANNED_CHORD_MENTION_NOTICE =
    'Note: the request mentions a chord-like term, and this batch did not add a chord.';

function addsChordOrMidiNotes(actions: readonly AppAction[]): boolean {
    return actions.some(
        (action) =>
            action.type === 'addChordEvent' ||
            (action.type === 'addNotes' && action.payload.notes.length > 0) ||
            (action.type === 'editMidiNotes' && action.payload.operations.some((op) => op.type === 'insert'))
    );
}

/**
 * Returns a neutral, non-refusing advisory when the prompt mentions a chord-like
 * token (outside quoted labels and project names) and the planned batch adds
 * neither a chord event nor MIDI notes.
 */
export function readUnplannedChordMentionNotice(input: {
    prompt: string;
    actions: readonly AppAction[];
    context: ProjectContext;
}): string | null {
    if (addsChordOrMidiNotes(input.actions)) {
        return null;
    }

    const masked = maskChordPrompt(input.prompt, input.context);
    if (hasChordVocabulary(masked) || hasBareRootPosition(masked)) {
        return UNPLANNED_CHORD_MENTION_NOTICE;
    }

    return null;
}
