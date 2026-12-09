import { TRACK_KIND_NOUNS } from '../protectionObjectForms';

import { ARTICLE } from './determinerPattern';
import { getRetractionCues } from './getRetractionCues';
import { PROJECT_REFERENCE_MASK_GLYPH } from './maskProjectReferences';

const NAMED_OBJECT_PHRASE = new RegExp(
    `(\\b${ARTICLE}\\s+)((?:[\\p{L}\\p{N}]+\\s+){1,3})(?=(?:${[...TRACK_KIND_NOUNS].join('|')})(?![\\p{L}\\p{N}]))`,
    'giu'
);

/**
 * The words a determiner and a track kind noun enclose ("the Oops Pad track") are the object's name, which
 * project-reference masking cannot hide when the project holds no such object. Only spans holding a
 * retraction cue are blanked, leaving type/descriptor phrases ("an audio track") intact for intent matching.
 */
export function withoutEnclosedNames(masked: string): string {
    return masked.replaceAll(NAMED_OBJECT_PHRASE, (phrase, opening: string, name: string) => {
        if (getRetractionCues(name.toLocaleLowerCase()).length > 0) {
            return opening + PROJECT_REFERENCE_MASK_GLYPH.repeat(name.length);
        }
        return phrase;
    });
}
