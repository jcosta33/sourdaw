import { readStatedQuantities, type StatedQuantity } from './readStatedQuantities';
import { type TimePhraseSpan } from './requestTimePhrase';
import { TIME_POSITION_ANCHORS } from './timePositionAnchors';

/** The words naming a unit of musical or clock time, as a pattern source. */
export const TIME_UNIT_WORDS =
    'bars?|beats?|measures?|downbeats?|seconds?|secs?|milliseconds?|ms|minutes?|mins?|ticks?';

const TIME_UNIT_WORD = new RegExp(String.raw`\b(?:${TIME_UNIT_WORDS})\b`, 'giu');

/** Each family of the position-anchor lexicon, read as a whole phrase. */
const POSITION_ANCHOR_SCANNERS = TIME_POSITION_ANCHORS.map(
    ({ pattern }) => new RegExp(String.raw`(?<![\p{L}\p{N}])(?:${pattern})(?![\p{L}\p{N}])`, 'giu')
);

/** "the second" before a noun is an ordinal ("the second chorus"), never a length of time. */
const ORDINAL_SECOND = /^second$/iu;
const ORDINAL_SECOND_OPENER = /\bthe\s+$/iu;

/** A part of a target named by its share of it: "the second half", "halfway". */
const PORTION_PHRASE = /\b(?:first|second|last|other)\s+half\b|\bhalfway\b/giu;

/** A share of a bar or beat: "half a bar", "a quarter of a beat". */
const FRACTION_OF_UNIT =
    /\b(?:half|quarter|third|eighth|sixteenth)\s+(?:of\s+)?(?:an?|the)\s+(?:bar|beat|measure)\b/giu;

/** A length written as a note value: "a quarter note", "dotted eighth notes", "8th-note triplets". */
const NOTE_VALUE =
    /\b(?:dotted\s+)?(?:whole|half|quarter|eighth|sixteenth|8th|16th|32nd)[-\s]+notes?(?:[-\s]+triplets?)?\b/giu;

/** The number words a count of times is spelled with, as a pattern source. */
const REPETITION_NUMBER_WORDS =
    'one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|dozen';

/** A repetition: "once", "twice", "thrice", or a figure or number word before "times" ("3 times", "four times"). */
const REPETITION_PHRASE = new RegExp(
    String.raw`(?<![\p{L}\p{N}])(?:once|twice|thrice|(?:\p{Nd}+(?:[.,]\p{Nd}+)?|${REPETITION_NUMBER_WORDS})\s+times)(?![\p{L}\p{N}])`,
    'giu'
);

const TIME_UNITS: ReadonlySet<StatedQuantity['unit']> = new Set(['beat', 'bar', 'clock']);

type ReadStretch = { start: number; end: number };

function isRead(stretches: readonly ReadStretch[], index: number): boolean {
    return stretches.some((stretch) => index >= stretch.start && index < stretch.end);
}

function isOrdinalSecond(text: string, word: RegExpExecArray): boolean {
    return ORDINAL_SECOND.test(word[0]) && ORDINAL_SECOND_OPENER.test(text.slice(0, word.index));
}

function toSpan(match: RegExpExecArray): TimePhraseSpan {
    return { kind: 'unresolved-time', start: match.index, end: match.index + match[0].length };
}

/** Each place on the timeline the text names in words, by the first anchor family that reads it. */
function readPositionAnchors(text: string): TimePhraseSpan[] {
    const anchors: TimePhraseSpan[] = [];
    for (const scanner of POSITION_ANCHOR_SCANNERS) {
        for (const match of text.matchAll(scanner)) {
            if (!anchors.some((read) => match.index < read.end && read.start < match.index + match[0].length)) {
                anchors.push(toSpan(match));
            }
        }
    }
    return anchors;
}

/** Each repetition the text states: no command declares a repetition, so none consumes one. */
export function readRepetitionPhrases(text: string): TimePhraseSpan[] {
    return Array.from(text.matchAll(REPETITION_PHRASE), (match): TimePhraseSpan => ({
        kind: 'repetition',
        start: match.index,
        end: match.index + match[0].length,
    }));
}

/** Whether the whole text, trimmed, is one repetition. */
export function isRepetitionPhrase(text: string): boolean {
    const trimmed = text.trim().normalize('NFKC');
    const [only, ...others] = readRepetitionPhrases(trimmed);
    return only !== undefined && others.length === 0 && only.start === 0 && only.end === trimmed.length;
}

/**
 * Each time the text states that no figure resolves: a count spelled in words ("two bars"), a share of a unit
 * ("half a bar"), a note value ("a quarter note"), a place on the timeline named in words ("at the end", "from
 * here"), a unit word nothing else reads ("bar five", "the last bar"), a portion of a target ("the second
 * half") and a repetition ("twice", "3 times").
 */
export function readWordedTimePhrases(text: string): TimePhraseSpan[] {
    const quantities = readStatedQuantities(text);
    const spelled = quantities
        .filter((quantity) => quantity.written === 'words' && TIME_UNITS.has(quantity.unit))
        .map((quantity): TimePhraseSpan => ({ kind: 'unresolved-time', ...quantity.extent }));
    const shares = [
        ...Array.from(text.matchAll(FRACTION_OF_UNIT), toSpan),
        ...Array.from(text.matchAll(NOTE_VALUE), toSpan),
        ...readPositionAnchors(text),
    ];
    const read = [...quantities.map((quantity) => quantity.extent), ...shares];
    const unreadUnitWords = Array.from(text.matchAll(TIME_UNIT_WORD))
        .filter((word) => !isRead(read, word.index) && !isOrdinalSecond(text, word))
        .map(toSpan);
    const portions = Array.from(text.matchAll(PORTION_PHRASE), toSpan);
    return [...spelled, ...shares, ...unreadUnitWords, ...portions, ...readRepetitionPhrases(text)];
}
