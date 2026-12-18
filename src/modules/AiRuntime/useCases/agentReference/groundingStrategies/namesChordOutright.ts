import { getChordVocabularyPatterns } from './getChordVocabularyPatterns';

const CHORD_WORD = /\bchords?\b/iu;

/**
 * Whether the text names a chord outright: the word chord, a worded shorthand (Dm, Am7, Cmaj7), or a bare
 * root that a quality or the word chord follows. A quality word alone ("more major") and a note name with
 * an octave (C4, G4) name no chord.
 */
export function namesChordOutright(text: string): boolean {
    const patterns = getChordVocabularyPatterns();
    return (
        CHORD_WORD.test(text) ||
        patterns.shorthandRoot.test(text) ||
        Array.from(text.matchAll(patterns.bareRoot)).some((root) =>
            patterns.afterRoot.test(text.slice(root.index + root[0].length))
        )
    );
}
