import { type getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';

import { type ProjectContext } from '../../../models/ProjectContext';
import { LEVEL_CONTROL_WORDS, TRACK_KIND_NOUNS } from '../protectionObjectForms';

import { DETERMINER_PATTERN } from './determinerPattern';
import { findMaskedSpans } from './findMaskedSpans';
import { findRangePhrases } from './findRangePhrases';
import { getLevelClauseWords } from './getLevelClauseWords';
import { type ClauseToken, type LevelClause } from './levelClauseTypes';
import { SONG_SECTION_NOUNS } from './levelClauseWords';
import { MUSICAL_TIME_PATTERN } from './musicalTimePattern';
import { namesStretchOfSong } from './namesStretchOfSong';
import { normalizePromptText } from './normalizePromptText';
import { readTokens } from './readTokens';
import { readWords } from './readWords';
import { SECTION_RANGE_PREPOSITIONS } from './sectionRangePrepositions';
import { withSingularForm } from './withSingularForm';

type GroundingCatalogEntry = ReturnType<typeof getExecutableAppActionGroundingCatalog>[number];

const LEVEL_CONTROL_SET: ReadonlySet<string> = new Set(LEVEL_CONTROL_WORDS);
const SECTION_RANGE_PREPOSITION_SET: ReadonlySet<string> = new Set([...SECTION_RANGE_PREPOSITIONS, 'at']);
const SONG_SECTION_NOUN_SET: ReadonlySet<string> = new Set(SONG_SECTION_NOUNS);
const UNIT_WORDS: ReadonlySet<string> = new Set(['db', 'lu', 'lufs']);

function getPlaceNames(context: ProjectContext): ReadonlySet<string> {
    const names = [
        ...(context.sections ?? []).map((section) => section.name),
        ...(context.markers ?? []).map((marker) => marker.name),
    ];
    return new Set(names.map(normalizePromptText).filter((name) => name.length > 0));
}

function isSongSectionNoun(word: string): boolean {
    return withSingularForm(word).some((form) => SONG_SECTION_NOUN_SET.has(form));
}

function isTrackKindWord(word: string | undefined): boolean {
    return word !== undefined && withSingularForm(word).some((form) => TRACK_KIND_NOUNS.has(form));
}

function readsMaskedPlace(
    words: readonly { word: string }[],
    placeNames: ReadonlySet<string>
): { startsWithDeterminer: boolean } | null {
    const first = words[0];
    if (first === undefined) {
        return null;
    }
    const fullName = words.map((token) => token.word).join(' ');
    if (placeNames.has(fullName) || (words.length === 1 && isSongSectionNoun(first.word))) {
        return { startsWithDeterminer: false };
    }
    const second = words[1];
    if (second !== undefined && DETERMINER_PATTERN.test(first.word)) {
        const afterDeterminer = words
            .slice(1)
            .map((token) => token.word)
            .join(' ');
        if (placeNames.has(afterDeterminer) || (words.length === 2 && isSongSectionNoun(second.word))) {
            return { startsWithDeterminer: true };
        }
    }
    return null;
}

function hasRangePrepositionBefore(
    precedingWords: readonly { word: string }[],
    startsWithDeterminer: boolean
): boolean {
    let index = precedingWords.length - 1;
    const lastWord = precedingWords[index]?.word;
    if (!startsWithDeterminer && lastWord !== undefined && DETERMINER_PATTERN.test(lastWord)) {
        index -= 1;
    }
    const preposition = precedingWords[index]?.word;
    if (preposition === undefined || !SECTION_RANGE_PREPOSITION_SET.has(preposition)) {
        return false;
    }
    const beforePreposition = precedingWords[index - 1]?.word;
    return !(preposition === 'for' && beforePreposition !== undefined && LEVEL_CONTROL_SET.has(beforePreposition));
}

function statesMaskedSongSection(clause: LevelClause, placeNames: ReadonlySet<string>): boolean {
    return findMaskedSpans(clause, 0, clause.masked.length).some((span) => {
        const parsed = readsMaskedPlace(readWords(clause.text.slice(span.start, span.end), false), placeNames);
        if (parsed === null) {
            return false;
        }
        const nextWord = readWords(clause.masked.slice(span.end), false)[0]?.word;
        if (isTrackKindWord(nextWord)) {
            return false;
        }
        return hasRangePrepositionBefore(
            readWords(clause.masked.slice(0, span.start), false),
            parsed.startsWithDeterminer
        );
    });
}

function matchesWordRun(tokens: readonly ClauseToken[], start: number, run: readonly string[]): boolean {
    return run.every((word, offset) => {
        const token = tokens[start + offset];
        return token?.kind === 'word' && token.word === word;
    });
}

function findUnmaskedPlaceLength(
    tokens: readonly ClauseToken[],
    start: number,
    placeRuns: readonly (readonly string[])[]
): number {
    const matchedRun = placeRuns.find((run) => matchesWordRun(tokens, start, run));
    if (matchedRun !== undefined) {
        return matchedRun.length;
    }
    const current = tokens[start];
    return current?.kind === 'word' && isSongSectionNoun(current.word) ? 1 : 0;
}

function trailingAdjacentWords(tokens: readonly ClauseToken[], end: number): Array<{ word: string }> {
    const words: Array<{ word: string }> = [];
    for (let index = end - 1; index >= 0; index -= 1) {
        const token = tokens[index];
        if (token?.kind !== 'word') {
            break;
        }
        words.unshift({ word: token.word });
    }
    return words;
}

function statesUnmaskedSongSection(tokens: readonly ClauseToken[], placeNames: ReadonlySet<string>): boolean {
    const placeRuns = Array.from(placeNames, (name) => name.split(' ')).toSorted(
        (left, right) => right.length - left.length
    );
    return tokens.some((_token, index) => {
        const length = findUnmaskedPlaceLength(tokens, index, placeRuns);
        if (length === 0) {
            return false;
        }
        const next = tokens[index + length];
        const nextWord = next?.kind === 'word' ? next.word : undefined;
        if (isTrackKindWord(nextWord) || (nextWord !== undefined && UNIT_WORDS.has(nextWord))) {
            return false;
        }
        return hasRangePrepositionBefore(trailingAdjacentWords(tokens, index), false);
    });
}

/**
 * Whether a standalone clause names one of the project's sections or markers directly (with an
 * optional leading determiner) rather than using an ordinary level word that happens to match.
 */
function statesStandalonePlaceName(
    tokens: readonly ClauseToken[],
    placeNames: ReadonlySet<string>,
    levelWords: ReadonlySet<string>
): boolean {
    const words: string[] = [];
    for (const token of tokens) {
        if (token.kind !== 'word') {
            return false;
        }
        words.push(token.word);
    }
    const [headWord] = words;
    const stripped = headWord !== undefined && DETERMINER_PATTERN.test(headWord) ? words.slice(1) : words;
    if (stripped.length === 0) {
        return false;
    }
    const [firstWord] = stripped;
    if (stripped.length === 1 && firstWord !== undefined && levelWords.has(firstWord)) {
        return false;
    }
    return placeNames.has(stripped.join(' '));
}

/**
 * Whether a clause limits a level to part of the song: it states a unit of musical time, a range
 * ("over 4 bars", "in <section>") or a stretch of the song ("in the chorus").
 */
export function statesLevelRange(input: {
    clause: LevelClause;
    context: ProjectContext;
    entry: GroundingCatalogEntry;
}): boolean {
    const { clause, context, entry } = input;
    const placeNames = getPlaceNames(context);
    const tokens = readTokens(clause, 0, clause.masked.length, context);
    const levelWords = getLevelClauseWords(entry, clause.masked);
    return (
        MUSICAL_TIME_PATTERN.test(clause.masked) ||
        findRangePhrases(clause.text, context).length > 0 ||
        statesMaskedSongSection(clause, placeNames) ||
        statesUnmaskedSongSection(tokens, placeNames) ||
        statesStandalonePlaceName(tokens, placeNames, levelWords) ||
        namesStretchOfSong(tokens, SONG_SECTION_NOUN_SET, levelWords)
    );
}
