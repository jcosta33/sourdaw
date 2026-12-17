import { type ProjectContext } from '../../../models/ProjectContext';

import { getChordVocabulary, longestFirst, SENTENCE_END, STRAY_QUANTITY } from './chordReaderParts';
import { escapeRegExp } from './escapeRegExp';
import { maskQuotedLabels } from './maskQuotedLabels';
import { hasChordTalkOutside, hasUnreadWords, isNegatedBefore, maskChordPrompt } from './chordResidue';
import { readBarPositionBeat, splitChordClauses } from './readChordClause';

export type ChordListMember = { beat: number; root: number; quality: string };

/**
 * `list` pairs the members of one coordinated chord list with the members of one coordinated position
 * list, in order. `refused` is a list the reader recognises but cannot pair exactly. `none` is no list.
 */
export type ChordListReading =
    { kind: 'list'; members: readonly ChordListMember[] } | { kind: 'refused' } | { kind: 'none' };

const NONE: ChordListReading = { kind: 'none' };
const REFUSED: ChordListReading = { kind: 'refused' };
const NUMBER = String.raw`\d+(?:\.\d+)?`;
const JOINER = String.raw`\s*(?:,\s*and\s+|,\s*|\s+and\s+)`;
const VERB = String.raw`(?:[Aa]dd|[Ii]nsert|[Pp]lace)`;
const NOTE_BOUNDARY = String.raw`\p{L}\p{N}#♯♭`;

function getRootPattern(names: readonly (readonly string[])[]): string {
    const spellings = longestFirst(names.flat());
    return `(?<![${NOTE_BOUNDARY}])(?:${spellings.map(escapeRegExp).join('|')})(?![${NOTE_BOUNDARY}])`;
}

function getQualityPattern(phrases: Readonly<Record<string, readonly string[]>>): string {
    return `(?:${longestFirst(Object.values(phrases).flat()).map(escapeRegExp).join('|')})`;
}

function readRootPitchClass(spelling: string, names: readonly (readonly string[])[]): number | null {
    const matches = names.flatMap((spellings, pitchClass) => (spellings.includes(spelling) ? [pitchClass] : []));
    return matches.length === 1 ? (matches[0] ?? null) : null;
}

function readQualityName(phrase: string, phrases: Readonly<Record<string, readonly string[]>>): string | null {
    const matches = Object.entries(phrases).flatMap(([quality, qualityPhrases]) =>
        qualityPhrases.includes(phrase) ? [quality] : []
    );
    return matches.length === 1 ? (matches[0] ?? null) : null;
}

function resolvePosition(unit: string, figure: number, context: ProjectContext): number | null {
    if (unit.startsWith('beat')) {
        return figure;
    }
    return Number.isInteger(figure) && figure >= 1 ? readBarPositionBeat(figure, context) : null;
}

function getSentence(masked: string, index: number): { text: string; start: number } {
    const before = masked.slice(0, index);
    const lastEnd = Math.max(
        ...Array.from(before.matchAll(new RegExp(SENTENCE_END, 'gu')), (match) => match.index),
        -1
    );
    const start = lastEnd + 1;
    const after = SENTENCE_END.exec(masked.slice(index));
    const end = after === null ? masked.length : index + after.index;
    return { text: masked.slice(start, end), start };
}

/**
 * A list is admitted only when it is the request's one chord request: it is not negated, every other
 * word of its sentence is filler or a quantity, and no other chord clause or list stands elsewhere.
 */
function isReadWhole(
    prompt: string,
    masked: string,
    { index, length }: { index: number; length: number },
    context: ProjectContext
): boolean {
    const sentence = getSentence(masked, index);
    const local = index - sentence.start;
    const before = sentence.text.slice(0, local);
    const after = sentence.text.slice(local + length);
    if (isNegatedBefore(before) || hasUnreadWords(`${before} ${after}`) || STRAY_QUANTITY.test(`${before} ${after}`)) {
        return false;
    }
    if (hasChordTalkOutside(maskChordPrompt(prompt, context), [{ start: index, end: index + length }])) {
        return false;
    }
    const remainder = masked.slice(0, index) + ' '.repeat(length) + masked.slice(index + length);
    return splitChordClauses(remainder, context).length === 0 && readChordList(remainder, context).kind === 'none';
}

function pairMembers(
    roots: readonly (readonly [number, string])[],
    positions: readonly (number | null)[]
): ChordListReading {
    const beats = positions.filter((position): position is number => position !== null);
    if (roots.length < 2 || roots.length !== positions.length || beats.length !== positions.length) {
        return REFUSED;
    }
    if (new Set(beats).size !== beats.length) {
        return REFUSED;
    }
    return {
        kind: 'list',
        members: roots.map(([root, quality], index) => ({ root, quality, beat: beats[index]! })),
    };
}

/** "Add C, F and G chords at bars 1, 2 and 3": bare roots read as major, paired with the positions in order. */
function readRootsThenPositions(prompt: string, context: ProjectContext): ChordListReading {
    const { names } = getChordVocabulary();
    const root = getRootPattern(names);
    const pattern = new RegExp(
        String.raw`\b${VERB}\s+(${root}(?:${JOINER}${root})+)\s+chords\s+(?:at|on)\s+(bars?|beats?)\s+(${NUMBER}(?:${JOINER}${NUMBER})*)`,
        'u'
    );
    const masked = maskQuotedLabels(prompt);
    const match = pattern.exec(masked);
    if (match === null) {
        return NONE;
    }
    if (!isReadWhole(prompt, masked, { index: match.index, length: match[0].length }, context)) {
        return REFUSED;
    }
    const rootSpellings = match[1]!.split(new RegExp(JOINER, 'u'));
    const pitchClasses = rootSpellings.map((spelling) => readRootPitchClass(spelling.trim(), names));
    const figures = match[3]!.split(new RegExp(JOINER, 'u')).map((figure) => Number(figure));
    if (pitchClasses.includes(null)) {
        return REFUSED;
    }
    return pairMembers(
        pitchClasses.map((pitchClass) => [pitchClass!, 'major'] as const),
        figures.map((figure) => resolvePosition(match[2]!, figure, context))
    );
}

/** "Add chords C major at beat 0 and F minor at beat 4": each member states its own root, quality and position. */
function readNamedMembers(prompt: string, context: ProjectContext): ChordListReading {
    const { names, phrases } = getChordVocabulary();
    const root = getRootPattern(names);
    const quality = getQualityPattern(phrases);
    const item = String.raw`(${root})\s+(${quality})\s+(?:at|on)\s+(beat|bar)\s+(${NUMBER})`;
    const pattern = new RegExp(String.raw`\b${VERB}\s+chords\s+${item}(?:${JOINER}${item})+`, 'u');
    const masked = maskQuotedLabels(prompt);
    const match = pattern.exec(masked);
    if (match === null) {
        return NONE;
    }
    if (!isReadWhole(prompt, masked, { index: match.index, length: match[0].length }, context)) {
        return REFUSED;
    }
    const itemPattern = new RegExp(item, 'gu');
    const members = Array.from(match[0].matchAll(itemPattern), (found) => ({
        root: readRootPitchClass(found[1]!, names),
        quality: readQualityName(found[2]!, phrases),
        unit: found[3]!,
        figure: Number(found[4]),
    }));
    const unitCount = new Set(members.map((member) => member.unit)).size;
    if (unitCount !== 1 || members.some((member) => member.root === null || member.quality === null)) {
        return REFUSED;
    }
    return pairMembers(
        members.map((member) => [member.root!, member.quality!] as const),
        members.map((member) => resolvePosition(member.unit, member.figure, context))
    );
}

/** The one reader of a coordinated chord list; the single-chord form is read by `readChordClause`. */
export function readChordList(prompt: string, context: ProjectContext): ChordListReading {
    const rootsThenPositions = readRootsThenPositions(prompt, context);
    return rootsThenPositions.kind === 'none' ? readNamedMembers(prompt, context) : rootsThenPositions;
}
