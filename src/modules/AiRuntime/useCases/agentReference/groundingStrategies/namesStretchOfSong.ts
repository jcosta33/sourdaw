import { DETERMINER_PATTERN } from './determinerPattern';
import { type ClauseToken } from './levelClauseTypes';
import { withSingularForm } from './withSingularForm';

/**
 * Whether the words name a stretch of the song rather than how the level moves. A stretch word the level
 * also states names a stretch only after a determiner ("in the drop"), so "drop Drums by 3 dB" and "turn
 * Drums up" beside a section called "Build Up" stay the level's own words.
 */
export function namesStretchOfSong(
    tokens: readonly ClauseToken[],
    stretchWords: ReadonlySet<string>,
    levelWords: ReadonlySet<string>
): boolean {
    return tokens.some((token, index) => {
        if (token.kind !== 'word' || !withSingularForm(token.word).some((form) => stretchWords.has(form))) {
            return false;
        }
        const previous = tokens[index - 1];
        return !levelWords.has(token.word) || (previous?.kind === 'word' && DETERMINER_PATTERN.test(previous.word));
    });
}
