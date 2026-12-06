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

function readsSectionSpanNoun(
    words: readonly { word: string }[]
): { noun: string; startsWithDeterminer: boolean } | null {
    const first = words[0];
    const second = words[1];
    if (words.length === 1 && first !== undefined) {
        return { noun: first.word, startsWithDeterminer: false };
    }
    if (words.length === 2 && first !== undefined && second !== undefined && DETERMINER_PATTERN.test(first.word)) {
        return { noun: second.word, startsWithDeterminer: true };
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

function statesMaskedSongSection(clause: LevelClause): boolean {
    return findMaskedSpans(clause, 0, clause.masked.length).some((span) => {
        const parsed = readsSectionSpanNoun(readWords(clause.text.slice(span.start, span.end), false));
        if (parsed === null || !withSingularForm(parsed.noun).some((form) => SONG_SECTION_NOUN_SET.has(form))) {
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
        statesMaskedSongSection(clause) ||
        namesStretchOfSong(
            readTokens(clause, 0, clause.masked.length, context),
            getStretchWords(context),
            getLevelClauseWords(entry, clause.masked)
        )
    );
}
