import { type ProjectContext } from '../../../models/ProjectContext';

import { CHORD_POSITION_PREPOSITION } from './chordPositionPreposition';
import { getChordVocabulary, SENTENCE_END, STRAY_QUANTITY } from './chordReaderParts';
import {
    CHORD_LIST_REASON,
    CHORD_OUTSIDE_REASON,
    CHORD_WITHDRAWN_REASON,
    CLAUSE_COORDINATOR,
    readChordTalkOutside,
} from './chordResidue';
import { escapeRegExp } from '../../../transformers/escapeRegExp';
import { findCommandBoundary } from './findCommandBoundary';
import { hasUnreadWords } from './hasUnreadWords';
import { isNegatedBefore } from './isNegatedBefore';
import { type PlannedCallSummary } from './isOwnedByOtherCommand';
import { longestFirst } from './longestFirst';
import { maskChordPrompt } from './maskChordPrompt';
import { maskQuotedLabels } from './maskQuotedLabels';
import { readBarPositionBeat } from './readBarPositionBeat';
import { splitChordClauses } from './splitChordClauses';

export type ChordListMember = { beat: number; root: number; quality: string };

/**
 * `list` pairs the members of one coordinated chord list with the members of one coordinated position
 * list, in order. `refused` is a list the reader recognises but cannot pair exactly. `none` is no list.
 */
export type ChordListReading =
    | { kind: 'list'; members: readonly ChordListMember[]; positionsAreBars: boolean }
    | { kind: 'refused'; reason: string }
    | { kind: 'none' };

const NONE: ChordListReading = { kind: 'none' };
const UNPAIRED: ChordListReading = { kind: 'refused', reason: CHORD_LIST_REASON };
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
 * Why a list is not the request's one chord request, or null when it is: it is not negated, the words of
 * its own part of the sentence (up to a coordinator that hands over to another command) are filler or a
 * quantity, and no chord talk, clause or list stands anywhere else.
 */
function readListRefusal(
    prompt: string,
    masked: string,
    {
        index,
        length,
        plannedActionNames,
        plannedCalls,
    }: {
        index: number;
        length: number;
        plannedActionNames: readonly string[];
        plannedCalls: readonly PlannedCallSummary[];
    },
    context: ProjectContext
): string | null {
    const sentence = getSentence(masked, index);
    const local = index - sentence.start;
    const before = sentence.text.slice(0, local);
    const lastCoordinator = Array.from(before.matchAll(CLAUSE_COORDINATOR)).at(-1);
    const ownBefore =
        lastCoordinator === undefined ? before : before.slice(lastCoordinator.index + lastCoordinator[0].length);
    const projectMasked = maskChordPrompt(prompt, context);
    const afterEnd = findCommandBoundary(
        projectMasked,
        index + length,
        sentence.start + sentence.text.length,
        plannedActionNames
    );
    const own = `${ownBefore} ${masked.slice(index + length, afterEnd)}`;
    if (isNegatedBefore(before)) {
        return CHORD_WITHDRAWN_REASON;
    }
    if (hasUnreadWords(own) || STRAY_QUANTITY.test(own)) {
        return CHORD_LIST_REASON;
    }
    const outside = readChordTalkOutside(projectMasked, prompt, [{ start: index, end: index + length }], {
        actionNames: plannedActionNames,
        calls: plannedCalls,
    });
    if (outside !== null) {
        return outside;
    }
    const remainder = masked.slice(0, index) + ' '.repeat(length) + masked.slice(index + length);
    const holdsAnotherChord =
        splitChordClauses(remainder, context, plannedActionNames).length > 0 ||
        readChordList(remainder, context, plannedActionNames, plannedCalls).kind !== 'none';
    return holdsAnotherChord ? CHORD_OUTSIDE_REASON : null;
}

function pairMembers(
    roots: readonly (readonly [number, string])[],
    positions: readonly (number | null)[],
    unit: string
): ChordListReading {
    const beats = positions.filter((position): position is number => position !== null);
    if (roots.length < 2 || roots.length !== positions.length || beats.length !== positions.length) {
        return UNPAIRED;
    }
    if (new Set(beats).size !== beats.length) {
        return UNPAIRED;
    }
    return {
        kind: 'list',
        positionsAreBars: unit.startsWith('bar'),
        members: beats.flatMap((beat, index) => {
            const named = roots[index];
            return named === undefined ? [] : [{ root: named[0], quality: named[1], beat }];
        }),
    };
}

/** "Add C, F and G chords at bars 1, 2 and 3": bare roots read as major, paired with the positions in order. */
function readRootsThenPositions(
    prompt: string,
    context: ProjectContext,
    plannedActionNames: readonly string[],
    plannedCalls: readonly PlannedCallSummary[]
): ChordListReading {
    const { names } = getChordVocabulary();
    const root = getRootPattern(names);
    const pattern = new RegExp(
        String.raw`\b${VERB}\s+(${root}(?:${JOINER}${root})+)\s+chords\s+${CHORD_POSITION_PREPOSITION}\s+(bars?|beats?)\s+(${NUMBER}(?:${JOINER}${NUMBER})*)`,
        'u'
    );
    const masked = maskQuotedLabels(prompt);
    const match = pattern.exec(masked);
    if (match === null) {
        return NONE;
    }
    const refusal = readListRefusal(
        prompt,
        masked,
        { index: match.index, length: match[0].length, plannedActionNames, plannedCalls },
        context
    );
    if (refusal !== null) {
        return { kind: 'refused', reason: refusal };
    }
    const [, rootList, unit, figureList] = match;
    if (rootList === undefined || unit === undefined || figureList === undefined) {
        return UNPAIRED;
    }
    const rootSpellings = rootList.split(new RegExp(JOINER, 'u'));
    const pitchClasses = rootSpellings
        .map((spelling) => readRootPitchClass(spelling.trim(), names))
        .filter((pitchClass): pitchClass is number => pitchClass !== null);
    const figures = figureList.split(new RegExp(JOINER, 'u')).map((figure) => Number(figure));
    if (pitchClasses.length !== rootSpellings.length) {
        return UNPAIRED;
    }
    return pairMembers(
        pitchClasses.map((pitchClass) => [pitchClass, 'major'] as const),
        figures.map((figure) => resolvePosition(unit, figure, context)),
        unit
    );
}

/** "Add chords C major at beat 0 and F minor at beat 4": each member states its own root, quality and position. */
function readNamedMembers(
    prompt: string,
    context: ProjectContext,
    plannedActionNames: readonly string[],
    plannedCalls: readonly PlannedCallSummary[]
): ChordListReading {
    const { names, phrases } = getChordVocabulary();
    const root = getRootPattern(names);
    const quality = getQualityPattern(phrases);
    const item = String.raw`(${root})\s+(${quality})\s+${CHORD_POSITION_PREPOSITION}\s+(beat|bar)\s+(${NUMBER})`;
    const pattern = new RegExp(String.raw`\b${VERB}\s+chords\s+${item}(?:${JOINER}${item})+`, 'u');
    const masked = maskQuotedLabels(prompt);
    const match = pattern.exec(masked);
    if (match === null) {
        return NONE;
    }
    const refusal = readListRefusal(
        prompt,
        masked,
        { index: match.index, length: match[0].length, plannedActionNames, plannedCalls },
        context
    );
    if (refusal !== null) {
        return { kind: 'refused', reason: refusal };
    }
    const itemPattern = new RegExp(item, 'gu');
    const found = Array.from(match[0].matchAll(itemPattern));
    const members = found.flatMap(([, rootText, qualityText, unit, figure]) => {
        if (rootText === undefined || qualityText === undefined || unit === undefined) {
            return [];
        }
        const root = readRootPitchClass(rootText, names);
        const quality = readQualityName(qualityText, phrases);
        return root === null || quality === null ? [] : [{ root, quality, unit, figure: Number(figure) }];
    });
    const units = [...new Set(members.map((member) => member.unit))];
    const [unit] = units;
    if (unit === undefined || units.length !== 1 || members.length !== found.length) {
        return UNPAIRED;
    }
    return pairMembers(
        members.map((member) => [member.root, member.quality] as const),
        members.map((member) => resolvePosition(member.unit, member.figure, context)),
        unit
    );
}

/** The one reader of a coordinated chord list; the single-chord form is read by `readChordClause`. */
export function readChordList(
    prompt: string,
    context: ProjectContext,
    plannedActionNames: readonly string[],
    plannedCalls: readonly PlannedCallSummary[] = []
): ChordListReading {
    const rootsThenPositions = readRootsThenPositions(prompt, context, plannedActionNames, plannedCalls);
    if (rootsThenPositions.kind !== 'none') {
        return rootsThenPositions;
    }
    return readNamedMembers(prompt, context, plannedActionNames, plannedCalls);
}
