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
import { protectionMemberRanges } from './readProtectionMemberEnd';
import { MEMBER_SEPARATOR, protectionSlots, type Range, type Slot } from './readProtectionSlots';
import { readRequestTargetTrackIds } from './readRequestTargetTrackIds';
import { RESERVED_SELECTION } from './readSelectionPhrases';

/**
 * How collective members are read, or null where they read as ordinary words. `rest` holds the tracks the rest
 * of the mix stands for, all but the ones the request edits; it is null where the rest of the mix alone is
 * inert (a refinement's text).
 */
export type CollectiveReading = { rest: CollectiveTrackIds | null } | null;

/** A member is read with the word before it, which is its verb when the slot starts after one. */
function asksChange(masked: string, { start, end }: Range): boolean {
    const wordBefore = masked.slice(0, start).search(/\S+\s*$/u);
    return (
        protectionSlots.statesAction(masked.slice(start, end)) ||
        (wordBefore >= 0 && protectionSlots.statesAction(masked.slice(wordBefore, end)))
    );
}

/**
 * What a slot states as a protection: all of one with opening words, and in one with none ("turn the Vocals
 * down and the rest stays unchanged") only the members that ask for no change.
 */
function readStatedRanges(masked: string, slot: Slot): Range[] {
    if (slot.lead !== null) {
        return [slot];
    }
    return protectionMemberRanges.read(masked, slot).filter((member) => !asksChange(masked, member));
}

/** The text that states protections, with the excepted clauses the slots cut apart. */
function readProtectionClauseRanges(masked: string, slots: readonly Slot[]): Range[] {
    return [...slots.flatMap((slot) => readStatedRanges(masked, slot)), ...exceptedRestClauses.read(masked)];
}

/**
 * A protection with its opening and closing words, where a selection phrase ("as it is") points at nothing.
 * One with no opening words closes from where its subject ends, taking its stay verb with it.
 */
function readWholeProtectionRanges(masked: string, slot: Slot): Range[] {
    if (slot.lead !== null) {
        return [slot.clause];
    }
    const closer = slot.closerRange === null ? [] : [{ start: slot.end, end: slot.closerRange.end }];
    return [...readStatedRanges(masked, slot), ...closer];
}

/** Longer than any rest-of-mix or plural form with its controls ("the faders of the rest"). */
const COLLECTIVE_PHRASE_WORDS = 6;

/** Whether some run of the words is a rest-of-mix or plural form the member reader knows. */
function statesCollective(tokens: readonly Token[]): boolean {
    const anyRest = { all: [], buses: [] };
    return tokens.some((_, start) =>
        tokens
            .slice(start, start + COLLECTIVE_PHRASE_WORDS)
            .some(
                (_word, last) => readCollectiveProtectionMember(tokens.slice(start, start + last + 1), anyRest) !== null
            )
    );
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
    return !tokens.some(isName) || statesUnnamedKind(tokens) || statesCollective(tokens);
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
    slots: readonly Slot[],
    references: Parameters<typeof readRequestTargetTrackIds>[0],
    context: ProjectContext
): boolean {
    const protections = [
        ...slots.flatMap((slot) => readWholeProtectionRanges(masked, slot)),
        ...exceptedRestClauses.read(masked),
    ];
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
 * when it names no track to change outside its protection clauses, since nothing says what "else" or "them"
 * leaves out, and unless every instruction there names its own target.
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
    const clauses = readProtectionClauseRanges(masked, slots);
    const { edited } = readRequestTargetTrackIds(references, clauses, context, scanned);
    if (edited.size === 0 || pointsAtUnnamedTarget(masked, slots, references, context)) {
        return null;
    }
    if (input.readsRestOfMix === false) {
        return { rest: null };
    }
    const untouched = context.tracks.filter((track) => !edited.has(track.id));
    const buses = untouched.filter((track) => track.kind === 'bus');
    return { rest: { all: untouched.map((track) => track.id), buses: buses.map((track) => track.id) } };
}
