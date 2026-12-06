import { type getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';

import { type ProjectContext } from '../../../models/ProjectContext';
import { LEVEL_CONTROL_WORDS, TRACK_KIND_NOUNS } from '../protectionObjectForms';

import { DETERMINER_PATTERN } from './determinerPattern';
import { findMaskedSpans } from './findMaskedSpans';
import { findRangePhrases } from './findRangePhrases';
import { getLevelClauseWords } from './getLevelClauseWords';
import { getStretchWords } from './getStretchWords';
import { type LevelClause } from './levelClauseTypes';
import { SONG_SECTION_NOUNS } from './levelClauseWords';
import { MUSICAL_TIME_PATTERN } from './musicalTimePattern';
import { namesStretchOfSong } from './namesStretchOfSong';
import { normalizePromptText } from './normalizePromptText';
import { readTokens } from './readTokens';
import { readWords } from './readWords';
import { withSingularForm } from './withSingularForm';

type GroundingCatalogEntry = ReturnType<typeof getExecutableAppActionGroundingCatalog>[number];

const LEVEL_CONTROL_SET: ReadonlySet<string> = new Set(LEVEL_CONTROL_WORDS);
const SECTION_RANGE_PREPOSITIONS: ReadonlySet<string> = new Set([
    'in',
    'during',
    'over',
    'across',
    'throughout',
    'from',
    'into',
    'until',
    'through',
    'before',
    'after',
    'for',
]);
const SONG_SECTION_NOUN_SET: ReadonlySet<string> = new Set(SONG_SECTION_NOUNS);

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
    if (preposition === undefined || !SECTION_RANGE_PREPOSITIONS.has(preposition)) {
        return false;
    }
    const beforePreposition = precedingWords[index - 1]?.word;
    return !(preposition === 'for' && beforePreposition !== undefined && LEVEL_CONTROL_SET.has(beforePreposition));
}

function statesMaskedSongSection(clause: LevelClause, context: ProjectContext): boolean {
    const placeNames = getPlaceNames(context);
    return findMaskedSpans(clause, 0, clause.masked.length).some((span) => {
        const parsed = readsMaskedPlace(readWords(clause.text.slice(span.start, span.end), false), placeNames);
        if (parsed === null) {
            return false;
        }
        const nextWord = readWords(clause.masked.slice(span.end), false)[0]?.word;
        if (nextWord !== undefined && withSingularForm(nextWord).some((form) => TRACK_KIND_NOUNS.has(form))) {
            return false;
        }
        return hasRangePrepositionBefore(
            readWords(clause.masked.slice(0, span.start), false),
            parsed.startsWithDeterminer
        );
    });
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
    return (
        MUSICAL_TIME_PATTERN.test(clause.masked) ||
        findRangePhrases(clause.text, context).length > 0 ||
        statesMaskedSongSection(clause, context) ||
        namesStretchOfSong(
            readTokens(clause, 0, clause.masked.length, context),
            getStretchWords(context),
            getLevelClauseWords(entry, clause.masked)
        )
    );
}
