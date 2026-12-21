import { getChordVocabularyPatterns } from './getChordVocabularyPatterns';

/** A word directly before the phrase that makes it a name or a key ("marker Am7", "in C major"). */
const NAME_OR_KEY_LEAD = /(?<![\p{L}\p{N}])(?:marker|section|track|clip|bus|scene|in|of|to)\s+$/iu;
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
 * Whether the text places a chord at a beat or bar: a worded shorthand (Dm7), or a root with a quality or the
 * chord word, directly followed by its position, and not introduced as a name or a key.
 */
export function namesAPlacedChord(text: string): boolean {
    const { bareRoot, shorthandRoot, afterRootPosition } = getChordVocabularyPatterns();
    function isPlaced(start: number, end: number): boolean {
        return !NAME_OR_KEY_LEAD.test(text.slice(0, start)) && afterRootPosition.test(text.slice(end));
    }
    const shorthands = Array.from(text.matchAll(new RegExp(shorthandRoot.source, 'gu'))).some((chord) => {
        const end = chord.index + chord[0].length;
        return isPlaced(chord.index, end + (CHORD_WORD_AFTER.exec(text.slice(end))?.[0].length ?? 0));
    });
    return (
        shorthands ||
        Array.from(text.matchAll(bareRoot)).some((root) => {
            const end = root.index + root[0].length;
            const tail = readRootTail(text.slice(end));
            return tail !== null && isPlaced(root.index, end + tail);
        })
    );
}
