import { escapeRegExp } from '../../../transformers/escapeRegExp';

import { DETERMINER_PATTERN } from './determinerPattern';
import { SONG_SECTION_NOUNS } from './levelClauseWords';
import { PROJECT_REFERENCE_MASK_GLYPH } from './maskProjectReferences';
import { type TimePhraseSpan } from './requestTimePhrase';
import { SECTION_RANGE_PREPOSITIONS } from './sectionRangePrepositions';
import { withSingularForm } from './withSingularForm';

/**
 * The word that picks one of the places sharing a name or kind, standing between a determiner and the place:
 * "the second chorus", "the 2nd chorus", "the last Big Finish", "the previous marker".
 */
const PLACE_ORDINAL = String.raw`first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|eleventh|twelfth|next|previous|prior|last|final|\p{Nd}+(?:st|nd|rd|th)`;

const ORDINAL_WORD = new RegExp(`^(?:${PLACE_ORDINAL})$`, 'iu');

/** An ordinal standing right before a place, which is part of that place's reference. */
const ORDINAL_BEFORE_PLACE = new RegExp(String.raw`(?<![\p{L}\p{N}])(?:${PLACE_ORDINAL})\s+$`, 'iu');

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

/** The place read with the ordinal right before it, so the reference resolves or refuses the ordinal with it. */
function withOrdinal(text: string, place: TimePhraseSpan): TimePhraseSpan {
    const ordinal = ORDINAL_BEFORE_PLACE.exec(text.slice(0, place.start));
    return ordinal === null ? place : { ...place, start: ordinal.index };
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
    const opener = ORDINAL_WORD.test(before) ? (words[index - 2] ?? '') : before;
    return DETERMINER_PATTERN.test(opener) || STRETCH_OPENERS.has(opener);
}

/**
 * Each kind of section the text names after a word that opens one, so "drop a linked copy" names none. The words
 * are runs of letters and the ordinals written with digits ("2nd"), so a kind glued to a figure ("the chorus2")
 * is still read.
 */
function readSectionKinds(text: string): TimePhraseSpan[] {
    const words = [...text.matchAll(/\p{Nd}+(?:st|nd|rd|th)(?![\p{L}\p{N}])|\p{L}+/giu)];
    const lowered = words.map((word) => word[0].toLowerCase());
    return words.flatMap((word, index): TimePhraseSpan[] => {
        const namesKind = withSingularForm(lowered[index] ?? '').some((form) => SECTION_KINDS.has(form));
        if (!namesKind || !opensStretch(lowered, index)) {
            return [];
        }
        return [{ kind: 'section', start: word.index, end: word.index + word[0].length }];
    });
}

/**
 * Every section or marker the text names, by the project's own name or by a kind of section, with the ordinal
 * before it and the number after it that pick one of a shared name or kind ("the second chorus", "the last Big
 * Finish", "Chorus 2"). A project name is read in the text before object names are blanked and kept unless an
 * object name covers all of it, so the longer name wins: "Verse 2" is the section even beside a clip named
 * "Verse", while a track named "Chorus Lead" names no Chorus section.
 */
export function readPlaceTimePhrases(
    masked: string,
    unmasked: string,
    placeNames: readonly string[]
): TimePhraseSpan[] {
    const named = readNamedPlaces(unmasked, placeNames).filter((place) => !isWhollyMasked(masked, place));
    const kinds = readSectionKinds(masked).filter((kind) => !overlapsAny(named, kind.start, kind.end));
    return [...named, ...kinds].map((place) => withSectionNumber(masked, withOrdinal(masked, place)));
}
