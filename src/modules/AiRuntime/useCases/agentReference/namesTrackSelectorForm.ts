import { type ProjectContextTrack } from '../../models/ProjectContext';
import { SEMANTIC_COMMAND_LIST_ROLE_FAMILIES } from '../../models/SemanticCommandList';

import { findAgentReferenceNameSpans } from './findAgentReferenceNameSpans';
import { findNamedRoleFamilies } from './findNamedRoleFamilies';
import { listNameWords } from './listNameWords';
import { PHRASED_ROLES } from './phrasedRoles';
import { STATED_NAME_FORMS } from './readStatedNaming';
import { refinementRequestReading } from './refinementRequestReading';

function statesPhrase(masked: string, phrase: string): boolean {
    return findAgentReferenceNameSpans(masked, phrase, STATED_NAME_FORMS, []).length > 0;
}

/**
 * A word of a name the request's ordinary language shares states no track: a single character ("2" of
 * Synth 2 in "add 2 compressors"), or an article ("a" of Synth A in "add a compressor").
 */
function isStopWord(word: string): boolean {
    return word.length === 1 || refinementRequestReading.articles.includes(word);
}

/**
 * Whether the request states one whole word of the track's name, in either number ("the pads" for
 * Warm Pad); a word that merely starts one ("to" of Toms) states nothing.
 */
function statesTrackWord(masked: string, track: ProjectContextTrack): boolean {
    return listNameWords(track.name).some((word) => !isStopWord(word) && statesPhrase(masked, word));
}

/** Whether a family word heads its phrase or modifies the next word: "the drums", "the drum tracks". */
function statesRoleFamily(masked: string): boolean {
    const uses = findNamedRoleFamilies(masked, SEMANTIC_COMMAND_LIST_ROLE_FAMILIES);
    return uses.named.length > 0 || uses.modifying.length > 0;
}

/**
 * Whether text with every object name masked states a role, in either number: a canonical role phrase
 * ("the lead vocal") or a role family word ("the drums", "the drum tracks").
 */
export function namesRole(masked: string): boolean {
    return PHRASED_ROLES.some((role) => statesPhrase(masked, role)) || statesRoleFamily(masked);
}

/**
 * Whether text with every object name masked states tracks in a form a selector reads beside whole
 * names: a role (`namesRole`) or a whole word, other than a stop word, of one of the tracks' names
 * ("the pad" for Synth Pad).
 */
export function namesTrackSelectorForm(masked: string, tracks: readonly ProjectContextTrack[]): boolean {
    return namesRole(masked) || tracks.some((track) => statesTrackWord(masked, track));
}
