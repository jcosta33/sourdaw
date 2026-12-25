import {
    getExecutableAppActionGroundingCatalog,
    getExecutableAppActionGroundingRules,
} from '#/modules/Command/useCases';

import { blankRanges } from '../blankRanges';
import { LEVEL_CONTROL_WORDS, TRACK_KIND_NOUNS } from '../protectionObjectForms';

import { escapeRegExp } from './escapeRegExp';
import { findQuotedLabelSpans } from './findQuotedLabelSpans';
import { REFERENCE_PLACEHOLDER } from './findReferencedIntentPhrase';
import { hasChordVocabulary } from './hasChordVocabulary';
import { hasMaskedQuotation } from './hasMaskedQuotation';
import { hasUnreadMark } from './hasUnreadMark';
import {
    NAMED_KIND_NOUNS,
    OWNED_ARGUMENT_WORDS,
    OWNED_OPENER_WORDS,
    UNIT_WORDS,
    WORDS_AFTER_ROOT,
} from './ownedArgumentVocabulary';
import {
    type PlannedCommandOpening,
    readOpeningRawIndex,
    readPlannedCommandOpening,
} from './readPlannedCommandOpening';
import { resolveClauseActionIntent } from './resolveClauseActionIntent';

/** Minimal shape of a planned tool call needed to verify consumed quoted arguments. */
export type PlannedCallSummary = {
    name: string;
    arguments: Readonly<Record<string, unknown>>;
};

/** A figure: a number, optionally followed by a unit of the vocabulary ("100", "6db", "50%"). */
const FIGURE = /^\p{N}+(?:db|%|percent|hz|khz|ms|bpm)?$/u;

const CHORD_QUALITY = '(?:maj|min|dim|aug|sus|add|m)';
/** One suffix part: a quality with its digits ("m7", "sus4"), a flat degree ("b5"), digits ("7") or a bare quality. */
const CHORD_SUFFIX_PART = `(?:(?:${CHORD_QUALITY}|b)?\\d+|${CHORD_QUALITY})`;

/**
 * A chord shorthand in either case: a root letter, an optional accidental (# b ♯ ♭) and suffix parts ("am7",
 * "Cmaj7", "g7", "Bbm7", "G7sus4", "Dm7b5", "f#", "dm"). A bare letter ("B") or a letter with a bare ASCII
 * flat ("Db") is no shorthand, since it may be a name or a unit.
 */
const CHORD_SHORTHAND = new RegExp(`^[a-g](?:[#♯♭]\\d*|[#♯♭b]?(?:${CHORD_SUFFIX_PART})+)$`, 'iu');

const OWNED_OPENER = `(?:(?:${[...OWNED_OPENER_WORDS].map(escapeRegExp).join('|')})\\s+)*`;
const TRACK_KIND = `(?:${[...TRACK_KIND_NOUNS].map(escapeRegExp).join('|')})`;
const LEVEL_CONTROL = `(?:${LEVEL_CONTROL_WORDS.map(escapeRegExp).join('|')})`;
const REFERENCED_PERCENT_LEVEL_CLAUSE = new RegExp(
    `^${OWNED_OPENER}set\\s+(?:the\\s+)?(?:${TRACK_KIND}\\s+)?□+(?:\\s+(?:the\\s+)?${LEVEL_CONTROL})?\\s+to\\s+\\p{N}+(?:\\.\\p{N}+)?\\s*(?:%|percent)(?:\\s+please)?$`,
    'iu'
);
const NEGATED_COMMAND_PREFIX = /^(?:(?:please|just|and|then)\s+)*(?:do\s+not|don['’]t|never)\s+/iu;
const REFERRING_WORD = /\b(?:it|them|those|that|this)\b/iu;

/** Whether the token is a word of the chord vocabulary, so it is never dropped as a name. */
function isChordWord(token: string): boolean {
    return CHORD_SHORTHAND.test(token) || hasChordVocabulary(token);
}

/** A masked project reference, as the tokens carry it. */
const MASKED_TOKEN = /^□/u;

/** Words that stand between a name slot and the name: "mute the Drums". */
const NAME_ARTICLES: ReadonlySet<string> = new Set(['the', 'a', 'an']);

/**
 * The tokens of the text, lower-cased, in order. A token that mixes letters and digits ("Am7") stays one,
 * and a masked project reference, quoted or not, is a token of its own, never split away.
 */
function readTokens(text: string): string[] {
    return (text.match(/□+|[\p{L}\p{N}%]+/gu) ?? []).map(readToken);
}

/** The exact spelling of the D flat chord root, which no decibel unit is written as ("dB", "db", "DB"). */
const D_FLAT_SPELLING = 'Db';

/** A token lower-cased, except the D flat spelling, which reads as a chord root and never as the unit "db". */
function readToken(token: string): string {
    return token === D_FLAT_SPELLING ? 'd♭' : token.toLowerCase();
}

/** The tokens of an intent phrase, preserving `{reference}` placeholders intact. */
function readPhraseTokens(phrase: string): string[] {
    return (phrase.match(/\{reference\}|□+|[\p{L}\p{N}%]+/gu) ?? []).map((token) =>
        token === REFERENCE_PLACEHOLDER ? token : readToken(token)
    );
}

type PhraseMatchInfo = {
    end: number;
    slotPrefixIndices: ReadonlySet<number>;
};

/**
 * Where the opening phrase ends among the tokens: the position of its last matched word, the words of the
 * phrase read in order from the first token ("turn □ down" ends at "down"). A `{reference}` placeholder
 * matches one masked token, optionally preceded by "the" and a track kind noun.
 */
function findPhraseMatch(tokens: readonly string[], phraseTokens: readonly string[]): PhraseMatchInfo {
    const slotPrefixIndices = new Set<number>();
    let matched = 0;
    let end = 0;
    let position = 0;
    while (position < tokens.length && matched < phraseTokens.length) {
        const expected = phraseTokens[matched];
        const token = tokens[position] ?? '';
        if (expected === REFERENCE_PLACEHOLDER) {
            const skipped: number[] = [];
            let cursor = position;
            if (tokens[cursor] === 'the') {
                skipped.push(cursor);
                cursor += 1;
            }
            const candidateKind = tokens[cursor];
            if (candidateKind !== undefined && TRACK_KIND_NOUNS.has(candidateKind)) {
                skipped.push(cursor);
                cursor += 1;
            }
            const masked = tokens[cursor];
            if (masked !== undefined && MASKED_TOKEN.test(masked)) {
                for (const skippedIndex of skipped) {
                    slotPrefixIndices.add(skippedIndex);
                }
                end = cursor;
                matched += 1;
                position = cursor + 1;
                continue;
            }
            position += 1;
            continue;
        }
        if (token === expected) {
            end = position;
            matched += 1;
        }
        position += 1;
    }
    return { end, slotPrefixIndices };
}

/**
 * Whether the masked reference at the position stands in a name slot. Inside the matched opening phrase's own
 * span (between its first and last matched word, as in "turn □ down") or directly after the phrase's last
 * word, past articles ("mute the Drums"), it is the command's name. Past that point it counts only directly
 * after a kind noun ("marker B"), past articles. Anywhere else it may be a chord root that the masking hid ("mute Drums D"), so it is unread.
 */
function isInNameSlot(tokens: readonly string[], position: number, phraseEnd: number): boolean {
    if (position < phraseEnd) {
        return true;
    }
    let governorPosition = position - 1;
    while (governorPosition >= 0 && NAME_ARTICLES.has(tokens[governorPosition] ?? '')) {
        governorPosition -= 1;
    }
    const governor = tokens[governorPosition];
    return governor !== undefined && (governorPosition === phraseEnd || NAMED_KIND_NOUNS.has(governor));
}

/** Whether the token at the position is a figure, so a unit word right after it folds into that figure. */
function isFigureAt(tokens: readonly string[], position: number): boolean {
    const token = tokens[position];
    return token !== undefined && FIGURE.test(token);
}

/** The words of the text: its tokens without the figures, which state no word. */
function readWords(text: string): string[] {
    return readTokens(text).filter((token) => !FIGURE.test(token));
}

/**
 * The one kind noun whose name stays unmasked: marker names are not project references, so a single bare
 * token after it is the name. The names of a track, a bus or a clip are masked, so after those only a masked
 * token counts as a name and any bare word is read as the words it is.
 */
const BARE_NAME_KIND_NOUN = 'marker';

type KeptWord = {
    token: string;
    introducesNameSlot: boolean;
    inReferencePrefix: boolean;
};

/**
 * The words of the tokens with each unquoted name dropped: the one token a marker directly governs
 * ("marker B"), read in the original order before any figure is removed, so a figure between the noun and a
 * word ("marker 3 chord") never lets that word pass as a name. A word of the chord vocabulary is never a name.
 * The name of a track, a bus or a clip is dropped only as a masked token.
 */
function withoutNameWords(
    tokens: readonly string[],
    phraseEnd: number,
    slotPrefixIndices: ReadonlySet<number>
): KeptWord[] {
    const kept: KeptWord[] = [];
    for (const [position, token] of tokens.entries()) {
        if (UNIT_WORDS.has(token) && isFigureAt(tokens, position - 1)) {
            continue;
        }
        if (MASKED_TOKEN.test(token)) {
            if (isInNameSlot(tokens, position, phraseEnd)) {
                continue;
            }
        } else {
            const governor = tokens[position - 1];
            const isName = governor === BARE_NAME_KIND_NOUN && !OWNED_ARGUMENT_WORDS.has(token) && !isChordWord(token);
            if (isName) {
                continue;
            }
        }
        if (FIGURE.test(token)) {
            continue;
        }
        const next = tokens[position + 1];
        const introducesNameSlot =
            next !== undefined && MASKED_TOKEN.test(next) && isInNameSlot(tokens, position + 1, phraseEnd);
        kept.push({ token, introducesNameSlot, inReferencePrefix: slotPrefixIndices.has(position) });
    }
    return kept;
}

/**
 * Whether an article stands as one: it directly introduces a masked name slot ("mute a Drums"), or a word
 * follows "a" or "an" that is no preposition a chord root takes. A segment-final "a" with no name slot
 * has nothing to introduce, so it may be a root ("set tempo to 100 A").
 */
function isArticleAt(words: readonly KeptWord[], index: number): boolean {
    const current = words[index];
    if (current === undefined || (current.token !== 'a' && current.token !== 'an')) {
        return true;
    }
    if (current.introducesNameSlot) {
        return true;
    }
    const next = words[index + 1];
    return next !== undefined && !WORDS_AFTER_ROOT.has(next.token);
}

/**
 * Whether every word of the segment is the command's own: the courtesy before its phrase, the words of
 * the phrase, and the closed argument vocabulary after it.
 */
function hasOnlyOwnedWords({ text, phrase, index }: PlannedCommandOpening): boolean {
    const before = readWords(text.slice(0, index));
    if (!before.every((word) => OWNED_OPENER_WORDS.has(word))) {
        return false;
    }
    const phraseTokens = readPhraseTokens(phrase);
    const phraseWords = new Set(phraseTokens.filter((token) => token !== REFERENCE_PLACEHOLDER));
    const tokens = readTokens(text.slice(index));
    const phraseMatch = findPhraseMatch(tokens, phraseTokens);
    const words = withoutNameWords(tokens, phraseMatch.end, phraseMatch.slotPrefixIndices);
    return words.every(
        (word, position) =>
            (word.inReferencePrefix || OWNED_ARGUMENT_WORDS.has(word.token) || phraseWords.has(word.token)) &&
            isArticleAt(words, position)
    );
}

/** The segment without the marks a figure carries: a percent sign and a slash directly between two digits. */
function withoutFigureMarks(segment: string): string {
    return segment.replaceAll('%', '').replaceAll(/(?<=\p{N})\/(?=\p{N})/gu, '');
}

/**
 * Blanks quoted `text-after-connector` argument values in `segment` when the raw quote stands directly
 * after the rule's connector and its unquoted text equals a planned call's argument for the same action.
 */
function blankConsumedQuotedConnectorArgument(
    segment: string,
    rawSegment: string | undefined,
    opening: PlannedCommandOpening,
    plannedCalls: readonly PlannedCallSummary[] | undefined
): string {
    if (rawSegment === undefined || rawSegment.length !== segment.length || plannedCalls === undefined) {
        return segment;
    }
    const rules = getExecutableAppActionGroundingRules(opening.actionType)?.valueRules ?? [];
    const connectorRules = rules.filter(
        (rule): rule is Extract<typeof rule, { kind: 'text-after-connector' }> => rule.kind === 'text-after-connector'
    );
    if (connectorRules.length === 0) {
        return segment;
    }
    const rawQuotes = findQuotedLabelSpans(rawSegment);
    if (rawQuotes.length === 0) {
        return segment;
    }
    const leadingTrim = segment.length - opening.text.length;
    const searchStart = leadingTrim + opening.index;
    const consumedCallIndices = new Set<number>();
    const spansToBlank: { start: number; end: number }[] = [];
    for (const rule of connectorRules) {
        const connectorPattern = new RegExp(`\\b${escapeRegExp(rule.connector)}\\s+`, 'giu');
        connectorPattern.lastIndex = searchStart;
        for (const match of rawSegment.matchAll(connectorPattern)) {
            if (rawQuotes.some((quote) => match.index >= quote.start && match.index < quote.end)) {
                continue;
            }
            const quoteStart = match.index + match[0].length;
            const quote = rawQuotes.find((candidate) => candidate.start === quoteStart);
            if (quote === undefined) {
                continue;
            }
            const innerText = rawSegment.slice(quote.start + 1, quote.end - 1);
            const matchingCallIndex = plannedCalls.findIndex(
                (call, callIndex) =>
                    !consumedCallIndices.has(callIndex) &&
                    call.name === opening.actionType &&
                    call.arguments[rule.argument] === innerText
            );
            if (matchingCallIndex >= 0) {
                consumedCallIndices.add(matchingCallIndex);
                spansToBlank.push(quote);
            }
        }
    }
    return spansToBlank.length === 0 ? segment : blankRanges(segment, spansToBlank, ' ');
}

/** Whether a masked segment states a referenced percent level (`set Vocals volume to 60%`). */
export function isReferencedPercentLevelClause(segment: string): boolean {
    return (
        !hasMaskedQuotation(segment) &&
        !hasUnreadMark(withoutFigureMarks(segment)) &&
        REFERENCED_PERCENT_LEVEL_CLAUSE.test(segment.trim())
    );
}

/**
 * Whether a masked segment is a negated command for an action not present in the planned batch,
 * containing no chord vocabulary, quotation, unread mark, or referring word.
 */
export function isNegatedUnplannedCommand(segment: string, plannedActionNames: readonly string[]): boolean {
    const trimmed = segment.trim();
    const prefix = NEGATED_COMMAND_PREFIX.exec(trimmed);
    if (prefix === null) {
        return false;
    }
    const remainder = trimmed.slice(prefix[0].length);
    if (
        hasMaskedQuotation(remainder) ||
        hasUnreadMark(withoutFigureMarks(remainder)) ||
        hasChordVocabulary(remainder) ||
        REFERRING_WORD.test(remainder)
    ) {
        return false;
    }
    const intent = resolveClauseActionIntent(remainder, getExecutableAppActionGroundingCatalog());
    if (intent === null || intent.actionType === 'addChordEvent' || plannedActionNames.includes(intent.actionType)) {
        return false;
    }
    const index = readOpeningRawIndex(remainder, intent.index);
    if (index === null) {
        return false;
    }
    return hasOnlyOwnedWords({
        actionType: intent.actionType,
        text: remainder,
        phrase: intent.phrase,
        index,
        ...(intent.referenceSlot === undefined ? {} : { referenceSlot: intent.referenceSlot }),
    });
}

/**
 * Whether another command owns the whole segment: it resolves to a command other than a chord add, the
 * batch holds a call of that command, the segment holds no masked quotation (quote marks around blanks, which
 * is free text the masking hid), and every word after the opening words belongs to the closed argument
 * vocabulary. Any other word may carry a chord, so it leaves the segment unowned. A quotation that holds only
 * project names stays unblanked and is admitted, since each name sits in a name slot (`mute "Drums"`). A
 * quoted `text-after-connector` argument is blanked before these checks when it exactly equals the planned
 * call's argument value for that action. Beside a chord, another command's segment also holds no naming
 * phrase ("named", "called", "titled" are not in the vocabulary): named words are free text that may carry a
 * chord request, and refusing a command that names what it creates is a kept over-refusal. A percent sign is
 * the unit of a figure ("50%") and a slash directly between two digits joins the figures of a time signature
 * ("3/4"); the token reader judges each figure, so both are taken out before the mark check here and nowhere
 * else.
 */
export function isOwnedByOtherCommand(
    segment: string,
    plannedActionNames: readonly string[],
    rawSegment?: string,
    plannedCalls?: readonly PlannedCallSummary[]
): boolean {
    if (plannedActionNames.includes('setTrackGain') && isReferencedPercentLevelClause(segment)) {
        return true;
    }
    if (isNegatedUnplannedCommand(segment, plannedActionNames)) {
        return true;
    }
    const opening = readPlannedCommandOpening(segment, plannedActionNames);
    if (opening === null) {
        return false;
    }
    const cleanedSegment = blankConsumedQuotedConnectorArgument(segment, rawSegment, opening, plannedCalls);
    const leadingTrim = segment.length - opening.text.length;
    const cleanedOpening: PlannedCommandOpening =
        cleanedSegment === segment ? opening : { ...opening, text: cleanedSegment.slice(leadingTrim) };
    return (
        !hasMaskedQuotation(cleanedSegment) &&
        !hasUnreadMark(withoutFigureMarks(cleanedSegment)) &&
        hasOnlyOwnedWords(cleanedOpening)
    );
}
