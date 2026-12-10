import { DETERMINER_PATTERN } from './determinerPattern';
import { escapeRegExp } from './escapeRegExp';
import { SONG_SECTION_NOUNS } from './levelClauseWords';
import { type TimePhraseSpan } from './requestTimePhrase';
import { SECTION_RANGE_PREPOSITIONS } from './sectionRangePrepositions';
import { withSingularForm } from './withSingularForm';

/** The words between a determiner and the section kind it names: "the second chorus", "the last verse". */
const ORDINAL_WORDS: ReadonlySet<string> = new Set([
    'first',
    'second',
    'third',
    'fourth',
    'fifth',
    'next',
    'last',
    'final',
]);

const STRETCH_OPENERS: ReadonlySet<string> = new Set([...SECTION_RANGE_PREPOSITIONS, 'every', 'each', 'except']);

const SECTION_KINDS: ReadonlySet<string> = new Set(SONG_SECTION_NOUNS);

function overlapsAny(spans: readonly TimePhraseSpan[], start: number, end: number): boolean {
    return spans.some((span) => start < span.end && span.start < end);
}

/** Each place the project names, read whole and longest first, so "Chorus 2" is never read as "Chorus". */
function readNamedPlaces(text: string, placeNames: readonly string[]): TimePhraseSpan[] {
    const longestFirst = placeNames
        .filter((name) => name.length > 0)
        .toSorted((left, right) => right.length - left.length);
    const places: TimePhraseSpan[] = [];
    for (const name of longestFirst) {
        const pattern = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(name)}(?![\\p{L}\\p{N}])`, 'giu');
        for (const match of text.matchAll(pattern)) {
            const end = match.index + match[0].length;
            if (!overlapsAny(places, match.index, end)) {
                places.push({ kind: 'section', start: match.index, end });
            }
        }
    }
    return places;
}

/** Whether a word stands where a stretch of the song is named: "the chorus", "in the second verse", "for chorus". */
function opensStretch(words: readonly string[], index: number): boolean {
    const before = words[index - 1] ?? '';
    const opener = ORDINAL_WORDS.has(before) ? (words[index - 2] ?? '') : before;
    return DETERMINER_PATTERN.test(opener) || STRETCH_OPENERS.has(opener);
}

/** Each kind of section the text names after a word that opens one, so "drop a linked copy" names none. */
function readSectionKinds(text: string): TimePhraseSpan[] {
    const words = [...text.matchAll(/\p{L}+/gu)];
    const lowered = words.map((word) => word[0].toLowerCase());
    return words.flatMap((word, index): TimePhraseSpan[] => {
        const namesKind = withSingularForm(lowered[index] ?? '').some((form) => SECTION_KINDS.has(form));
        if (!namesKind || !opensStretch(lowered, index)) {
            return [];
        }
        return [{ kind: 'section', start: word.index, end: word.index + word[0].length }];
    });
}

/** Every section or marker the text names, by the project's own name or by a kind of section. */
export function readPlaceTimePhrases(text: string, placeNames: readonly string[]): TimePhraseSpan[] {
    const named = readNamedPlaces(text, placeNames);
    const kinds = readSectionKinds(text).filter((kind) => !overlapsAny(named, kind.start, kind.end));
    return [...named, ...kinds];
}
