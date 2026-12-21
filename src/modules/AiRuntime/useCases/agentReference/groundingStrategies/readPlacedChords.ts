import { getChordVocabularyPatterns } from './getChordVocabularyPatterns';
import { type PlacedRoot, placeRoot } from './placeRoot';

const CHORD_WORD_AFTER = /^\s+chords?(?![\p{L}\p{N}])/iu;

/** What follows a bare root up to the end of its chord phrase, or null when nothing makes the root a chord. */
function readRootTail(after: string): number | null {
    const { quality } = getChordVocabularyPatterns();
    const qualityLength = new RegExp(String.raw`^\s+(?:${quality.source})`, 'iu').exec(after)?.[0].length ?? 0;
    const wordLength = CHORD_WORD_AFTER.exec(after.slice(qualityLength))?.[0].length ?? 0;
    const length = qualityLength + wordLength;
    return length > 0 ? length : null;
}

/**
 * Every chord the text places at a beat or bar: a worded shorthand (Dm7), or a root with a quality or the chord
 * word, directly followed by its position, and not introduced by a name or key lead.
 */
export function readPlacedChords(text: string): PlacedRoot[] {
    const { bareRoot, shorthandRoot } = getChordVocabularyPatterns();
    const shorthands = Array.from(text.matchAll(new RegExp(shorthandRoot.source, 'gu'))).flatMap((chord) => {
        const end = chord.index + chord[0].length;
        const wordLength = CHORD_WORD_AFTER.exec(text.slice(end))?.[0].length ?? 0;
        return placeRoot(text, chord, end + wordLength, chord.groups?.root ?? '');
    });
    const worded = Array.from(text.matchAll(bareRoot)).flatMap((root) => {
        const end = root.index + root[0].length;
        const tail = readRootTail(text.slice(end));
        return tail === null ? [] : placeRoot(text, root, end + tail, root[0]);
    });
    return [...shorthands, ...worded].filter((chord) => !chord.hasNameOrKeyLead);
}
