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
import { MEMBER_SEPARATOR, protectionSlots, type Range, type Slot } from './readProtectionSlots';
import { readRequestTargetTrackIds } from './readRequestTargetTrackIds';
import { RESERVED_SELECTION } from './readSelectionPhrases';

/**
 * How collective members are read, or null where they read as ordinary words. `rest` holds the tracks the rest
 * of the mix stands for, all but the ones the request edits; it is null where the rest of the mix alone is
 * inert (a refinement's text).
 */
export type CollectiveReading = { rest: CollectiveTrackIds | null } | null;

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
    // A slot with no opening words ("and the rest stays unchanged") may hold the change too, so it is read as
    // instructions.
    const opened = slots.filter((slot) => slot.lead !== null);
    const excepted = exceptedRestClauses.read(masked);
    const { edited } = readRequestTargetTrackIds(references, [...opened, ...excepted], context, scanned);
    const protections = [...opened.map((slot) => slot.clause), ...excepted];
    if (edited.size === 0 || pointsAtUnnamedTarget(masked, protections, references, context)) {
        return null;
    }
    if (input.readsRestOfMix === false) {
        return { rest: null };
    }
    const untouched = context.tracks.filter((track) => !edited.has(track.id));
    const buses = untouched.filter((track) => track.kind === 'bus');
    return { rest: { all: untouched.map((track) => track.id), buses: buses.map((track) => track.id) } };
}
