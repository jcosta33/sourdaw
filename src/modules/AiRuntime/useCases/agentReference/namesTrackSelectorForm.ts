import { type ProjectContextTrack } from '../../models/ProjectContext';

import { listNameWords } from './listNameWords';
import { namesRole } from './namesRole';
import { refinementRequestReading } from './refinementRequestReading';
import { statesPhrase } from './statesPhrase';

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

/**
 * Whether text with every object name masked states tracks in a form a selector reads beside whole
 * names: a role (`namesRole`) or a whole word, other than a stop word, of one of the tracks' names
 * ("the pad" for Synth Pad).
 */
export function namesTrackSelectorForm(masked: string, tracks: readonly ProjectContextTrack[]): boolean {
    return namesRole(masked) || tracks.some((track) => statesTrackWord(masked, track));
}
