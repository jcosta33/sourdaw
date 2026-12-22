import { type ProjectContext } from '../../models/ProjectContext';

import { exceptedRestClauses } from './addExceptedRestProtection';
import { blankRanges } from './blankRanges';
import { denotesTrackOrContent } from './denotesTrackOrContent';
import { getPromptClauses } from './groundingStrategies/getPromptClauses';
import { isTrackKindNoun } from './groundingStrategies/isTrackKindNoun';
import { PROJECT_REFERENCE_MASK_GLYPH } from './groundingStrategies/maskProjectReferences';
import { namesRole } from './namesRole';
import { protectionObjectForms, type Token } from './protectionObjectForms';
import { readCollectiveProtectionMember, type CollectiveTrackIds } from './readCollectiveProtectionMember';
import { CLOSER_WORDS, MEMBER_SEPARATOR, protectionSlots, type Range, type Slot } from './readProtectionSlots';
import { readRequestTargetTrackIds } from './readRequestTargetTrackIds';
import { RESERVED_SELECTION } from './readSelectionPhrases';
import { findCollectiveMarker } from './refuseUnreadCollectiveMember';

/**
 * How collective members are read, or null where they read as ordinary words. `rest` holds the tracks the rest
 * of the mix stands for, all but the ones the request edits or excepts; it is null where the rest of the mix
 * alone is inert (a refinement's text).
 */
export type CollectiveReading = { rest: CollectiveTrackIds | null } | null;

/** Longer than any rest-of-mix or plural form with its controls ("the faders of the rest"). */
const COLLECTIVE_PHRASE_WORDS = 6;

/** Where the first rest-of-mix or plural form the member reader knows ends, taken at its longest. */
function findCollectivePhraseEnd(tokens: readonly Token[]): number | null {
    const anyRest = { all: [], buses: [] };
    for (const start of tokens.keys()) {
        const run = tokens.slice(start, start + COLLECTIVE_PHRASE_WORDS);
        const last = run.findLast(
            (_word, index) => readCollectiveProtectionMember(run.slice(0, index + 1), anyRest) !== null
        );
        if (last !== undefined) {
            return last.end;
        }
    }
    return null;
}

const CLOSING_WORD = new RegExp(String.raw`\b(?:${CLOSER_WORDS})\b`, 'iu');

/**
 * Where a slot's collective protection ends: at its closing word, or at its collective phrase where it has
 * none. Null where the slot states no collective protection.
 */
function findCollectiveProtectionEnd(masked: string, slot: Slot): number | null {
    if (!slot.strict) {
        return null;
    }
    const tokens = protectionObjectForms.readTokens(masked, masked, slot);
    const phraseEnd = findCollectivePhraseEnd(tokens);
    if (slot.lead !== 'verb') {
        return phraseEnd;
    }
    // Only a clause a protection verb opens has the backstop, so its marker words count too.
    const collectiveEnd = phraseEnd ?? findCollectiveMarker(tokens)?.end;
    if (collectiveEnd === undefined) {
        return null;
    }
    const closer = CLOSING_WORD.exec(masked.slice(collectiveEnd, slot.clause.end));
    return closer === null ? collectiveEnd : collectiveEnd + closer.index + closer[0].length;
}

function isName(token: Token | undefined): boolean {
    return token !== undefined && token.text.includes(PROJECT_REFERENCE_MASK_GLYPH);
}

/** Whether a track kind noun stands apart from every name: "every audio track", not "the Vocals track". */
function statesUnnamedKind(tokens: readonly Token[]): boolean {
    return tokens.some(
        (token, index) => isTrackKindNoun(token.lower) && !isName(tokens[index - 1]) && !isName(tokens[index + 1])
    );
}

/**
 * Whether one instruction clause of the request, with the names of tracks and their content written as mask
 * glyphs, has a target it does not name.
 */
function lacksOwnTarget(instruction: string, clause: Range): boolean {
    const text = instruction.slice(clause.start, clause.end);
    if (protectionSlots.isAside(text)) {
        return false;
    }
    const tokens = protectionObjectForms.readTokens(instruction, instruction, clause);
    return !tokens.some(isName) || statesUnnamedKind(tokens) || findCollectivePhraseEnd(tokens) !== null;
}

/** The request's instruction clauses, cut where a sentence, a connector or a list ends one. */
function readInstructionClauses(instruction: string): Range[] {
    const sentences = instruction.replaceAll(/[!?:]/gu, ';');
    return getPromptClauses(sentences, sentences).flatMap(({ start, masked }) => {
        const separators = Array.from(masked.matchAll(MEMBER_SEPARATOR));
        const starts = [0, ...separators.map((separator) => separator.index + separator[0].length)];
        const ends = [...separators.map((separator) => separator.index), masked.length];
        return starts.map((from, index) => ({ start: start + from, end: start + (ends[index] ?? masked.length) }));
    });
}

/**
 * Whether the request, outside its protections, also points at something it does not name: a clause or a
 * kind of track with no project name, a plural or the rest of the mix, the selection, a role or a VCA group.
 * Which tracks that changes is not read here, so none can be called untouched.
 */
function pointsAtUnnamedTarget(
    masked: string,
    protections: readonly Range[],
    references: Parameters<typeof readRequestTargetTrackIds>[0],
    context: ProjectContext
): boolean {
    // A lane, marker, section or adjustment layer is nothing on a track, so its name is blanked. A quoted name
    // is already blank in `masked`, so each name of a track or its content is written back as glyphs.
    const trackNames = references.filter((reference) =>
        context.tracks.some((track) => denotesTrackOrContent(track, reference.denotes))
    );
    const unnamed = blankRanges(masked, references, ' ');
    const instruction = blankRanges(blankRanges(unnamed, trackNames), protections, ' ');
    if (readInstructionClauses(instruction).some((clause) => lacksOwnTarget(instruction, clause))) {
        return true;
    }
    const groupIds = new Set((context.vcaGroups ?? []).map((group) => group.id));
    const namesGroup = references.some(
        (reference) =>
            !protections.some(({ start, end }) => reference.start >= start && reference.end <= end) &&
            Array.from(reference.denotes).some((id) => groupIds.has(id))
    );
    return namesGroup || instruction.search(RESERVED_SELECTION) !== -1 || namesRole(instruction);
}

/**
 * The one gate for every collective reading. A request reads as it would without its collective members
 * unless its first collective protection is the last thing in it, it names a track to change outside its
 * protection clauses, since nothing else says what "else" or "them" leaves out, and every instruction there
 * names its own target.
 */
export function readCollectiveReading(input: {
    references: Parameters<typeof readRequestTargetTrackIds>[0];
    masked: string;
    slots: readonly Slot[];
    context: ProjectContext;
    scanned: string;
    readsRestOfMix: boolean | undefined;
}): CollectiveReading {
    const { references, masked, slots, context, scanned } = input;
    // A slot with no opening words ("and the rest stays unchanged") may hold the change too, so it is read as
    // instructions.
    const opened = slots.filter((slot) => slot.lead !== null);
    const excepted = exceptedRestClauses.read(masked);
    // Infinity where the request states no collective protection, which leaves nothing after it.
    const protectionEnd = Math.min(
        ...excepted.map((clause) => clause.end),
        ...opened.flatMap((slot) => findCollectiveProtectionEnd(masked, slot) ?? [])
    );
    if (!exceptedRestClauses.endsRequest(masked.slice(protectionEnd))) {
        return null;
    }
    const { edited } = readRequestTargetTrackIds(references, [...opened, ...excepted], context, scanned);
    const protections = [...opened.map((slot) => slot.clause), ...excepted];
    if (edited.size === 0 || pointsAtUnnamedTarget(masked, protections, references, context)) {
        return null;
    }
    if (input.readsRestOfMix === false) {
        return { rest: null };
    }
    // All that can name a track after the protection is its exception, which the rest of the mix leaves out too.
    const later = references.filter((reference) => reference.start >= protectionEnd);
    const exceptedIds = new Set(later.flatMap((reference) => Array.from(reference.denotes)));
    const untouched = context.tracks.filter(
        (track) => !edited.has(track.id) && !denotesTrackOrContent(track, exceptedIds)
    );
    const buses = untouched.filter((track) => track.kind === 'bus');
    return { rest: { all: untouched.map((track) => track.id), buses: buses.map((track) => track.id) } };
}
