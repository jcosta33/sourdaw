import { DETERMINER_PATTERN } from './determinerPattern';
import { escapeRegExp } from './escapeRegExp';
import { SONG_SECTION_NOUNS } from './levelClauseWords';
import { PROJECT_REFERENCE_MASK_GLYPH } from './maskProjectReferences';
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

/**
 * The number that picks one of the sections sharing a name ("Chorus 2"), read as part of the place. A figure a
 * unit of time follows ("the chorus 4 bars later") or a clock, decimal or fraction figure is no such number.
 */
const SECTION_NUMBER =
    /^\s+\d{1,2}(?![\p{L}\p{N}]|[:./]\d|\s+(?:bars?|beats?|measures?|seconds?|secs?|ms|minutes?|mins?)\b)/iu;

function overlapsAny(spans: readonly TimePhraseSpan[], start: number, end: number): boolean {
    return spans.some((span) => start < span.end && span.start < end);
}

function withSectionNumber(text: string, place: TimePhraseSpan): TimePhraseSpan {
    const number = SECTION_NUMBER.exec(text.slice(place.end));
    return number === null ? place : { ...place, end: place.end + number[0].length };
}

const WHOLLY_MASKED = new RegExp(`^[${PROJECT_REFERENCE_MASK_GLYPH}\\s]*$`, 'u');

/** Whether an object name the masking blanked covers the whole stretch, so the object, not a place, is named. */
function isWhollyMasked(masked: string, place: TimePhraseSpan): boolean {
    return WHOLLY_MASKED.test(masked.slice(place.start, place.end));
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

/**
 * Each kind of section the text names after a word that opens one, so "drop a linked copy" names none, read with
 * the ordinal that picks one of its kind: "the second chorus".
 */
function readSectionKinds(text: string): TimePhraseSpan[] {
    const words = [...text.matchAll(/\p{L}+/gu)];
    const lowered = words.map((word) => word[0].toLowerCase());
    return words.flatMap((word, index): TimePhraseSpan[] => {
        const namesKind = withSingularForm(lowered[index] ?? '').some((form) => SECTION_KINDS.has(form));
        if (!namesKind || !opensStretch(lowered, index)) {
            return [];
        }
        const ordinal = ORDINAL_WORDS.has(lowered[index - 1] ?? '') ? words[index - 1] : undefined;
        return [{ kind: 'section', start: (ordinal ?? word).index, end: word.index + word[0].length }];
    });
}

/**
 * Every section or marker the text names, by the project's own name or by a kind of section, with the number
 * that picks one of a shared name. A project name is read in the text before object names are blanked and kept
 * unless an object name covers all of it, so the longer name wins: "Verse 2" is the section even beside a clip
 * named "Verse", while a track named "Chorus Vox" names no Chorus section.
 */
export function readPlaceTimePhrases(
    masked: string,
    unmasked: string,
    placeNames: readonly string[]
): TimePhraseSpan[] {
    const named = readNamedPlaces(unmasked, placeNames).filter((place) => !isWhollyMasked(masked, place));
    const kinds = readSectionKinds(masked).filter((kind) => !overlapsAny(named, kind.start, kind.end));
    return [...named, ...kinds].map((place) => withSectionNumber(masked, place));
}
