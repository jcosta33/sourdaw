import { getChordVocabularyPatterns } from './getChordVocabularyPatterns';

const CHORD_WORD = /\bchords?\b/iu;

/** A root-shaped token: a suffixed root, or a bare root that a quality or the word chord follows. */
function hasRootToken(text: string): boolean {
    const patterns = getChordVocabularyPatterns();
    return (
        patterns.suffixedRoot.test(text) ||
        Array.from(text.matchAll(patterns.bareRoot)).some((root) =>
            patterns.afterRoot.test(text.slice(root.index + root[0].length))
        )
    );
}

/** Whether the text talks of a chord: the word chord, a quality phrase, or a root-shaped token. */
export function hasChordVocabulary(text: string): boolean {
    return CHORD_WORD.test(text) || getChordVocabularyPatterns().quality.test(text) || hasRootToken(text);
}
