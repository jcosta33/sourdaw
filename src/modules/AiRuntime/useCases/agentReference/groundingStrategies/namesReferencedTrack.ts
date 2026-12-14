import { MIX_LEVEL_NOUNS } from '../protectionObjectForms';

import { isTrackKindNoun } from './isTrackKindNoun';
import { type ClauseWord } from './levelClauseTypes';

/**
 * Whether a word after a reference names that track: a kind noun, or a mix noun no device parameter's
 * name wrote ("the Drums mix" beside a Mix parameter names that parameter).
 */
export function namesReferencedTrack(token: ClauseWord): boolean {
    if (isTrackKindNoun(token.word)) {
        return true;
    }
    return MIX_LEVEL_NOUNS.includes(token.word) && !token.inName;
}
