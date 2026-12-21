import { type ProjectContext } from '../../models/ProjectContext';
import { scanPromptQuotedText } from '../../transformers/promptParser/promptQuotedText';

import { addExceptedRestProtection, readExceptedRestRanges } from './addExceptedRestProtection';
import { blankRanges } from './blankRanges';
import { PROJECT_REFERENCE_MASK_GLYPH } from './groundingStrategies/maskProjectReferences';
import { protectionAccumulator, type Accumulator } from './protectionAccumulator';
import { protectionCandidates } from './protectionCandidates';
import {
    CONNECTIVE_WORDS,
    KIND_NOUNS,
    PROJECT_SETTING,
    REST_OF_MIX,
    TRACK_KIND_NOUNS,
    protectionObjectForms,
    type ProtectableObjectName,
    type Token,
} from './protectionObjectForms';
import { protectsNothing } from './protectsNothing';
import { readCollectiveProtectionMember } from './readCollectiveProtectionMember';
import { heldCloserConsumption } from './readHeldCloserConsumption';
import { protectionMemberRanges, type MemberRange } from './readProtectionMemberEnd';
import { countLeadingVerbs, protectionSlots, statesAction, type Range, type Slot } from './readProtectionSlots';
import { readRequestTargetTrackIds } from './readRequestTargetTrackIds';
import { readRoleFamilyProtection, type RoleTrackIds } from './readRoleFamilyProtection';
import { RESERVED_SELECTION, SELECTION_PHRASES, fullyStatesTrackMember } from './readSelectionPhrases';
import { slotReferences, type NamedRange } from './readSlotReferences';
import { readTrackPosition } from './readTrackPosition';
import { unreadHeldClauses } from './readUnreadHeldClauses';
import { refinementRequestReading } from './refinementRequestReading';
import { refuseUnreadCollectiveMember } from './refuseUnreadCollectiveMember';
import { resolveWorkflowTrackIds } from './resolveWorkflowTrackIds';
import { type BoundMember, type SelectionMember, type SlotReading } from './SlotReading';

/**
 * An explicit protection is a preservation clause ("leave Keys alone", "with Bass unchanged", "Keys
 * stays as is"), a prohibition ("do not change the fader of Strings", "without touching Keys",
 * "no changes to Keys", "skip Keys") or a carve-out ("except the second one", "..., not the vocals").
 * Its closing words are the refinement grammar's own closed forms.
 *
 * Protection wording cannot tell a project object that is absent from a quality, a brand or a name
 * nobody asked about ("leave the Kick alone" may name a track or a sound), so a reference refuses
 * only in a form that unambiguously names a project object and binds to none: a control of it
 * ("the fader of Ghost", "Ghost's fader"), a singular kind of it ("the Ghost track"), a position
 * ("the first track", "track 2") the shared resolver does not bind, or a selection phrase ("this
 * track", "it") with nothing selected or named. A bare name, a quality, a plural category ("the
 * Audio tracks"), title case, quoted text and any capitalization are no target. Project names are read
 * whole before the text is cut at punctuation or a stop word, so "Dr. Beat" and "Home Alone" bind as
 * the names they are.
 *
 * A member that is a role family word alone ("leave the drums alone", "the drum tracks", "the
 * drums' faders"), outside every project name and quotation, keeps every track the shared selector
 * resolver places in that family, as naming each of them would; one that is a whole canonical role
 * phrase ("the backing vocals", "the kick track") keeps the tracks of that role alone.
 *
 * In a closed protection a member that is the rest of the mix ("everything else", "the rest", "the
 * others"), alone or after controls ("the faders of the rest"), keeps every project track but the
 * request's own targets, and with no target named it is unresolved, since nothing says what "else"
 * leaves out. A plural pronoun or quantifier ("them", "these", "both", "all of them", "their faders")
 * binds to no one object and is always unresolved. "The selected tracks" binds the one selected track.
 */

export type ProtectionReading = {
    /** Fully consumed, resolved track/control clauses; every other original span still belongs to the clip reader. */
    resolvedTrackClauses: Range[];
    /** Every reference of a protection that names a project object by one of the object forms and binds to none. */
    unresolved: string[];
    /**
     * Each held-state word (`locked`, `frozen`, `fixed`, `safe`, `as it was`, `as they were`) after a protection or
     * stay verb that this reader did not read as a closer, as the original request's text from the verb through the
     * word. A protection phrased in a way the reader does not understand, which a caller refuses rather than drops.
     */
    unreadHeldClauses: string[];
    /** Tracks a protection leaves wholly alone: bound by name, through the selection, or as a VCA group's members. */
    protectedTrackIds: string[];
    /** The part of `protectedTrackIds` a protection names by track name alone. */
    namedTrackIds: string[];
    /** Tracks a protection leaves alone only through the operations it names ("keep its pan as is"). */
    protectedControls: Array<{
        trackId: string;
        actionTypes: string[];
        /** Every operation except these is protected when present. */
        exceptActionTypes?: string[];
    }>;
};

export type ProtectionReadOptions = {
    requireUniqueTrackOwners?: boolean;
    /**
     * Whether "everything else" and its forms keep the other tracks (default true). A refinement's text reads
     * them inert: its own grammar consumes the phrase as protecting nothing, since a refinement only changes
     * pending commands and asks about any addition beside it.
     */
    readsRestOfMix?: boolean;
};

const { isControl, readObjectForm, readTokens } = protectionObjectForms;
const { createAccumulator, exemptControls, exemptRestMembers, protectControls, readControlActions } =
    protectionAccumulator;

/**
 * How collective members are read, or null where they read as ordinary words. `restTrackIds` is every track
 * the rest of the mix stands for, or null where it alone is inert (a refinement's text).
 */
type CollectiveReading = { restTrackIds: readonly string[] | null } | null;

/**
 * The text that states protections: every slot with opening words, the excepted clauses the slots cut apart,
 * and, in a slot with none ("turn the Vocals down and the rest stays unchanged"), the members that ask for
 * no change. A member is read with the word before it, which is its verb when the slot starts after one.
 */
function readProtectionClauseRanges(masked: string, slots: readonly Slot[]): Range[] {
    const asksChange = ({ start, end }: Range): boolean => {
        const wordBefore = masked.slice(0, start).search(/\S+\s*$/u);
        return (
            statesAction(masked.slice(start, end)) || (wordBefore >= 0 && statesAction(masked.slice(wordBefore, end)))
        );
    };
    const stated = slots.flatMap((slot) =>
        slot.lead === null ? protectionMemberRanges.read(masked, slot).filter((member) => !asksChange(member)) : [slot]
    );
    return [...stated, ...readExceptedRestRanges(masked)];
}

type MemberReading =
    | { kind: 'ignore' }
    | { kind: 'unbound'; text: string }
    | { kind: 'position'; text: string }
    | { kind: 'controls'; controls: string[] }
    | { kind: 'bound'; controls: string[]; onlyNames: boolean }
    | { kind: 'variant'; trackIds: string[] }
    | { kind: 'family'; trackIds: string[]; controls: string[]; restPhrase?: string }
    | { kind: 'selection'; phrase: string; scope: 'any' | 'track'; controls: string[]; pronoun: boolean };

const isBoundToken = (token: Token) => token.text.includes(PROJECT_REFERENCE_MASK_GLYPH);

type MemberInput = {
    tokens: readonly Token[];
    phrase: string;
    slot: Slot;
    possessive: boolean;
    objects: readonly ProtectableObjectName[];
};

/** What one member of a protection's list names: a position, a selection, a bound object, or an unbound object form. */
function readMember(input: MemberInput): MemberReading {
    const { phrase, slot, possessive, objects } = input;
    const tokens = input.tokens.slice(countLeadingVerbs(input.tokens));
    const lowered = tokens.map((token) => token.lower).join(' ');
    if (REST_OF_MIX.test(lowered) || PROJECT_SETTING.test(lowered)) {
        return { kind: 'ignore' };
    }
    const content = tokens.filter((token) => !CONNECTIVE_WORDS.has(token.lower));
    const controls = content.filter((token) => isControl(token.lower)).map((token) => token.lower);
    const position = slot.strict ? readTrackPosition(lowered) : undefined;
    if (position !== undefined) {
        const leftover = lowered
            .replace(position, ' ')
            .split(/\s+/u)
            .filter(
                (word) => word.length > 0 && !CONNECTIVE_WORDS.has(word) && !isControl(word) && !KIND_NOUNS.has(word)
            );
        if (leftover.length === 0) {
            return { kind: 'position', text: position.replace(/^the\s+/u, '') };
        }
    }
    const selectionPhrase = content
        .filter((token) => !isControl(token.lower))
        .map((token) => token.lower)
        .join(' ');
    const scope = SELECTION_PHRASES.get(selectionPhrase);
    if (scope !== undefined && slot.strict) {
        return {
            kind: 'selection',
            phrase,
            scope,
            controls,
            pronoun: selectionPhrase === 'it' || selectionPhrase === 'its',
        };
    }
    if (tokens.some(isBoundToken)) {
        // "the Drums clip" or "the Drums plugin" names an object on the track, never the track itself.
        const onlyNames = content.every(
            (token) => isBoundToken(token) || isControl(token.lower) || TRACK_KIND_NOUNS.has(token.lower)
        );
        return { kind: 'bound', controls, onlyNames };
    }
    // An object form names a project object only in a closed protection: "keep the Kick level punchy" protects nothing.
    const form = slot.strict ? readObjectForm(tokens, possessive, objects) : null;
    if (form !== null) {
        return form;
    }
    if (content.length > 0 && content.every((token) => isControl(token.lower))) {
        return { kind: 'controls', controls };
    }
    return { kind: 'ignore' };
}

type SlotMemberState = {
    reading: SlotReading;
    namedBefore: boolean;
    pendingControls: string[];
    lastOwner: { controls: string[] } | null;
};

/** Track candidates named in full, with mixed object candidates kept outside consumed track-only spans. */
function readBoundTrackMember(
    member: MemberReading,
    references: readonly NamedRange[],
    range: Range,
    trackIds: ReadonlySet<string>
): { member: BoundMember; complete: boolean; uniqueOwner: boolean } | null {
    if (member.kind !== 'bound' || !member.onlyNames) {
        return null;
    }
    const memberReferences = references.filter(
        (reference) => reference.start >= range.start && reference.end <= range.end
    );
    const [only] = memberReferences;
    // Separate references do not establish one owner: a named device or a route destination must
    // not buy track authority. One shared name conservatively keeps every track candidate it denotes.
    if (memberReferences.length !== 1 || only === undefined) {
        return null;
    }
    const owners = Array.from(only.denotes).filter((id) => trackIds.has(id));
    if (owners.length === 0) {
        return null;
    }
    return {
        member: { trackIds: owners, controls: [...member.controls], byName: true },
        complete: owners.length === only.denotes.size,
        uniqueOwner: only.denotes.size === 1,
    };
}

function parseSlotMember(input: {
    prompt: string;
    blanked: string;
    masked: string;
    slot: Slot;
    range: MemberRange;
    objects: readonly ProtectableObjectName[];
    familyTrackIds: RoleTrackIds;
    collective: CollectiveReading;
}): { member: MemberReading; tokens: Token[]; complete: boolean } {
    const { prompt, blanked, masked, slot, range, objects, familyTrackIds, collective: reads } = input;
    const raw = readTokens(blanked, masked, range);
    const isPossessiveS = (token: Token, index: number) => token.lower === 's' && index > 0;
    const tokens = raw.filter((token, index) => !isPossessiveS(token, index));
    const phrase = prompt.slice(range.start, range.end).trim();
    // A contained match cannot discharge an explicitly quoted owner such as the missing "Bass Amp".
    const incompleteQuotedOwner = raw.some((token) => token.quoted && !isBoundToken(token));
    const original = readTokens(prompt, masked, range).filter((token, index) => !isPossessiveS(token, index));
    const unboundOwner =
        slot.strict && incompleteQuotedOwner ? readObjectForm(original, raw.some(isPossessiveS), objects) : null;
    // A quoted member never names a family, so a quoted owner is read by the object forms alone.
    const family = slot.strict ? readFamilyMember(tokens, familyTrackIds) : null;
    if (family !== null) {
        return { member: family, tokens, complete: true };
    }
    if (slot.strict && reads !== null) {
        const collective = readCollectiveProtectionMember(tokens.slice(countLeadingVerbs(tokens)), reads.restTrackIds);
        if (collective !== null) {
            return {
                member: collective,
                tokens,
                complete: collective.kind === 'family' || fullyStatesTrackMember(tokens),
            };
        }
    }
    const member = unboundOwner ?? readMember({ tokens, phrase, slot, possessive: raw.some(isPossessiveS), objects });
    const words = { tokens: raw.slice(countLeadingVerbs(raw)), original: original.slice(countLeadingVerbs(original)) };
    const refused = refuseUnreadCollectiveMember(member, slot, words, reads?.restTrackIds ?? null);
    return { member: refused, tokens, complete: fullyStatesTrackMember(tokens) };
}

/** A member naming a role family, read after its protection verbs. */
function readFamilyMember(tokens: readonly Token[], familyTrackIds: RoleTrackIds): MemberReading | null {
    const family = readRoleFamilyProtection(tokens.slice(countLeadingVerbs(tokens)), familyTrackIds);
    if (family === null) {
        return null;
    }
    return { kind: 'family', ...family };
}

/** Attach one member to its owner, keeping unresolved continuation spans out of track-only evidence. */
function applySlotMember(
    state: SlotMemberState,
    range: MemberRange,
    parsed: ReturnType<typeof parseSlotMember>,
    references: readonly NamedRange[],
    trackIds: ReadonlySet<string>
): void {
    const { member, tokens, complete } = parsed;
    state.reading.complete &&= complete;
    if (range.afterThen && !complete && member.kind !== 'variant' && member.kind !== 'family') {
        state.reading.unreadContinuations.push({ start: range.start, end: range.end });
        if (member.kind === 'unbound' || member.kind === 'position') {
            state.reading.unresolved.push(member.text);
        }
        return;
    }
    if (member.kind === 'controls') {
        if (state.lastOwner === null) {
            state.pendingControls.push(...member.controls);
        } else {
            state.lastOwner.controls.push(...member.controls);
        }
    } else if (member.kind === 'selection') {
        const selection = {
            ...member,
            anaphoric: member.pronoun && member.phrase.toLocaleLowerCase().startsWith('its') && state.namedBefore,
        };
        state.reading.selection.push(selection);
        state.lastOwner = adoptControls(selection, state.pendingControls);
        state.pendingControls = [];
    } else {
        applyOwnerMember(state, member, (bound) => readBoundTrackMember(bound, references, range, trackIds));
    }
    state.namedBefore ||= tokens.some(isBoundToken);
}

/** Attach a member naming an owner, or one it cannot bind, giving it the controls listed before it. */
function applyOwnerMember(
    state: SlotMemberState,
    member: MemberReading,
    readBound: (member: MemberReading) => ReturnType<typeof readBoundTrackMember>
): void {
    const pending = state.pendingControls;
    state.pendingControls = [];
    state.lastOwner = null;
    if (member.kind === 'unbound' || member.kind === 'position') {
        state.reading.unresolved.push(member.text);
    } else if (member.kind === 'variant') {
        state.reading.bound.push({ trackIds: member.trackIds, controls: [], byName: true });
    } else if (member.kind === 'family') {
        const family: BoundMember = {
            trackIds: member.trackIds,
            controls: [...member.controls],
            byName: false,
        };
        if (member.restPhrase !== undefined) {
            family.restPhrase = member.restPhrase;
        }
        state.reading.bound.push(family);
        state.lastOwner = adoptControls(family, pending);
    } else {
        const owner = readBound(member);
        state.reading.complete &&= owner !== null && owner.complete;
        if (owner !== null) {
            state.reading.uniqueTrackOwners &&= owner.uniqueOwner;
            state.reading.bound.push(owner.member);
            state.lastOwner = adoptControls(owner.member, pending);
        }
    }
}

/** What a member can change in a slot's reading, as one comparable text: any difference means it read something. */
function readingSignature(state: SlotMemberState): string {
    const { bound, selection, controls, unresolved, unreadContinuations } = state.reading;
    const ownedControls = [...bound, ...selection].map((member) => member.controls.length);
    return [
        bound.length,
        selection.length,
        controls.length,
        unresolved.length,
        unreadContinuations.length,
        state.pendingControls.length,
        ...ownedControls,
    ].join(',');
}

/** What one member leaves for the held closers: the closer it shed, and whether its list leaves a named member unread. */
function recordMemberClosers(input: {
    state: SlotMemberState;
    masked: string;
    range: MemberRange;
    references: readonly NamedRange[];
    namesBoundToken: boolean;
    readSomething: boolean;
    parked: boolean;
}): void {
    const { state, masked, range, readSomething, parked } = input;
    const { reading } = state;
    // A closer a member shed counts as read only when that member read something. The guard below is a backstop
    // behind `namedMemberUnread`, which already withholds held closers for every member that reads nothing, so no
    // prompt reaches it alone.
    reading.lastMemberRead = readSomething;
    if (reading.lastMemberRead) {
        reading.strippedClosers.push(range.stripped);
    }
    reading.namedMemberUnread ||= heldCloserConsumption.leavesHeldCloserUnread({
        masked,
        range,
        namesBoundToken: input.namesBoundToken,
        references: input.references,
        readNothing: !readSomething || parked,
    });
    // A member parked after `then` changes the signature but protects nothing.
    if (readSomething && !parked) {
        reading.readRanges.push({ start: range.start, end: range.end });
    }
}

function readSlotMembers(input: {
    prompt: string;
    blanked: string;
    masked: string;
    slot: Slot;
    references: readonly NamedRange[];
    context: ProjectContext;
    objects: readonly ProtectableObjectName[];
    familyTrackIds: RoleTrackIds;
    collective: CollectiveReading;
}): SlotReading {
    const { prompt, blanked, masked, slot, references, context, objects, familyTrackIds, collective } = input;
    const trackIds = new Set(context.tracks.map((track) => track.id));
    const reading: SlotReading = {
        complete: true,
        uniqueTrackOwners: true,
        nonTrackReferences: slotReferences.readNonTrackReferences(slot, references, trackIds, context),
        unreadContinuations: [],
        strippedClosers: [],
        lastMemberRead: true,
        namedMemberUnread: false,
        readRanges: [],
        unresolved: [],
        selection: [],
        bound: [],
        controls: [],
    };
    const bounds = protectionMemberRanges.read(masked, slot);
    // Controls listed before their owner ("the fader and pan of Vocals") wait for it; ones after an owner that
    // names a control ("the Vocals pan and fader") join it. An owner protected whole never narrows to them.
    const state: SlotMemberState = {
        reading,
        namedBefore: false,
        pendingControls: [],
        lastOwner: null,
    };
    for (const range of bounds) {
        if (range.resetsOwner) {
            reading.complete &&= state.pendingControls.length === 0;
            state.pendingControls = [];
            state.lastOwner = null;
        }
        const parsed = parseSlotMember({
            prompt,
            blanked,
            masked,
            slot,
            range,
            objects,
            familyTrackIds,
            collective,
        });
        const before = readingSignature(state);
        const parkedBefore = reading.unreadContinuations.length;
        applySlotMember(state, range, parsed, references, trackIds);
        // A member parked as an unread continuation after `then` changes the signature but protects nothing.
        const parked = reading.unreadContinuations.length > parkedBefore;
        recordMemberClosers({
            state,
            masked,
            range,
            references,
            namesBoundToken: parsed.tokens.some(isBoundToken),
            readSomething: readingSignature(state) !== before,
            parked,
        });
        reading.namedMemberUnread ||= heldCloserConsumption.leavesHeldCloserUnreadForLeadingControl(masked, range, {
            kind: parsed.member.kind,
            controls: parsed.member.kind === 'bound' ? parsed.member.controls : [],
            complete: parsed.complete,
        });
    }
    if (slot.memberSeparators.length > 0 && state.pendingControls.length > 0) {
        reading.complete = false;
    }
    reading.controls.push(...state.pendingControls);
    return reading;
}

/** Gives an owner naming a control the controls listed before it, and returns it when later controls may join it. */
function adoptControls<Owner extends { controls: string[] }>(owner: Owner, pending: readonly string[]): Owner | null {
    if (owner.controls.length === 0) {
        return null;
    }
    owner.controls.unshift(...pending);
    return owner;
}

function hasSelectedClip(context: ProjectContext): boolean {
    return context.selectedClipId !== null || context.selectedClipIds.length > 0;
}

/** Whether a selection phrase has something to bind to: a track-scoped one needs a selected track. */
function bindsToSelection(scope: 'any' | 'track', hasSelectedTrack: boolean, context: ProjectContext): boolean {
    if (scope === 'track') {
        return hasSelectedTrack;
    }
    return hasSelectedTrack || hasSelectedClip(context);
}

type SelectionContext = { context: ProjectContext; targetTrackIds: ReadonlySet<string>; protects: boolean };

/** Reads what each selection phrase of a slot binds to: the request's one named target, the selection, or nothing. */
function readSelectionMembers(
    selection: readonly SelectionMember[],
    where: SelectionContext,
    found: Accumulator
): void {
    const { context, targetTrackIds, protects } = where;
    const selectedTrack = context.tracks.find((track) => track.id === context.selectedTrackId);
    for (const member of selection) {
        if (member.anaphoric) {
            continue;
        }
        if (member.pronoun && targetTrackIds.size > 1) {
            found.unresolved.add(member.phrase);
            continue;
        }
        const [ownTarget] = targetTrackIds;
        if (member.pronoun && ownTarget !== undefined) {
            // "it" and "its" point at the request's one named target, whose own change a bare protection of it cannot forbid.
            const namesOperations =
                member.controls.length > 0 &&
                member.controls.every((control) => readControlActions(control) !== undefined);
            if (protects && namesOperations) {
                protectControls(found, ownTarget, member.controls);
            }
            continue;
        }
        if (!bindsToSelection(member.scope, selectedTrack !== undefined, context)) {
            found.unresolved.add(member.phrase);
        } else if (protects && selectedTrack !== undefined) {
            protectControls(found, selectedTrack.id, member.controls);
        }
    }
}

/**
 * What a bound track name protects: the whole track, or only the operations its controls name. A role
 * family beside a track the request names as its target means the rest of that family ("brighten the
 * Overheads but leave the drums alone"), and an `otherwise` clause exempts every member's targets. The rest
 * of the mix also leaves out the tracks whose clips or devices the request names.
 */
function protectBoundMembers(
    bound: readonly BoundMember[],
    found: Accumulator,
    targets: ReturnType<typeof readRequestTargetTrackIds>,
    otherwise: boolean
): void {
    for (const member of bound) {
        const isRestOfMix = member.restPhrase !== undefined;
        // "Everything else" leaves out what the request changes; with no target outside the slots, nothing
        // says what that is.
        if (member.restPhrase !== undefined && targets.edited.size === 0) {
            found.unresolved.add(member.restPhrase);
            continue;
        }
        const exemptsTargets = otherwise || !member.byName;
        const targetTrackIds = isRestOfMix ? targets.edited : targets.named;
        for (const trackId of member.trackIds.filter((id) => !exemptsTargets || !targetTrackIds.has(id))) {
            protectControls(found, trackId, member.controls);
            if (isRestOfMix) {
                found.restTrackIds.add(trackId);
            }
            if (member.controls.length === 0 && member.byName) {
                found.namedTrackIds.add(trackId);
            }
        }
    }
}

function hasResolvedTrackOwners(reading: SlotReading, requireUniqueTrackOwners: boolean | undefined): boolean {
    return (
        reading.complete && (!requireUniqueTrackOwners || reading.uniqueTrackOwners) && reading.unresolved.length === 0
    );
}

/**
 * Reads every explicit protection clause of the request. A protection that names a project object by
 * an object form and binds to none is reported unresolved; one that binds reports what it keeps: a
 * track by name, the selected track, the request's one named target or a VCA group's members.
 * Requiring unique owners withholds only consumed spans; conservative protection facts stay intact.
 */
export function readExplicitProtections(
    prompt: string,
    context: ProjectContext,
    options: ProtectionReadOptions = {}
): ProtectionReading {
    return readProtectionClauses(prompt, context, options).reading;
}

/** The whole clauses, from their protection verb, that this reader reads as protecting nothing. */
export const inertProtectionClauses = {
    read: (prompt: string, context: ProjectContext, options: { readsRestOfMix?: boolean } = {}): Range[] =>
        readProtectionClauses(prompt, context, options).inertClauses,
} as const;

/** The project references the request states, leaving out those an unquoted reserved selection phrase covers. */
function readNonSelectionReferences(
    prompt: string,
    scanned: string,
    context: ProjectContext
): ReturnType<typeof refinementRequestReading.references> {
    const candidates = [
        ...refinementRequestReading.candidates(context),
        ...protectionCandidates.extraCandidates(context),
    ];
    const reservedSelections = Array.from(scanned.matchAll(RESERVED_SELECTION), (match) => ({
        start: match.index,
        end: match.index + match[0].length,
    }));
    return refinementRequestReading
        .references(prompt, candidates)
        .filter(
            (reference) =>
                !reservedSelections.some(
                    (selection) => reference.start < selection.end && reference.end > selection.start
                )
        );
}

function readProtectionClauses(
    prompt: string,
    context: ProjectContext,
    options: ProtectionReadOptions
): { reading: ProtectionReading; inertClauses: Range[] } {
    const scanned = scanPromptQuotedText(prompt).maskedText;
    const references = readNonSelectionReferences(prompt, scanned, context);
    const blanked = blankRanges(prompt, references);
    // Every scanner span and string slice uses UTF16 offsets, including the two units of an astral character.
    const masked = blanked
        .split('')
        .map((character, index) => (scanned[index] === prompt[index] ? character : ' '))
        .join('');
    const vcaGroups = new Map((context.vcaGroups ?? []).map((group) => [group.id, group.trackIds]));
    // Keep each protection separate until its own carve-out is read, so it cannot relax an earlier clause.
    const readings: Accumulator[] = [];
    const resolvedTrackClauses: Range[] = [];
    const inertClauses: Range[] = [];
    let found = createAccumulator();
    const slots = protectionSlots.read(masked);
    const objects = protectionCandidates.protectableObjects(context);
    const familyTrackIds: RoleTrackIds = (predicate) =>
        resolveWorkflowTrackIds(context, 'protection-role', { all: [predicate] });
    const targets = readRequestTargetTrackIds(references, slots, context, scanned);
    const targetTrackIds = targets.named;
    // The one gate for every collective reading: a request that names no track to change outside its
    // protection clauses reads as it would without them, since nothing says what "else" or "them" leaves out.
    const clauses = readProtectionClauseRanges(masked, slots);
    const collective: CollectiveReading =
        readRequestTargetTrackIds(references, clauses, context, scanned).edited.size === 0
            ? null
            : { restTrackIds: options.readsRestOfMix === false ? null : context.tracks.map((track) => track.id) };
    let wholeBeforeCarveOut: string[] = [];
    const closerReads: { consumed: Range[]; withheld: Range[] }[] = [];
    const skippedStretches = heldCloserConsumption.skippedStretches(prompt, scanned, masked);
    for (const slot of slots) {
        if (!slot.exempts) {
            found = createAccumulator();
            readings.push(found);
        }
        const reading = readSlotMembers({
            prompt,
            blanked,
            masked,
            slot,
            references,
            context,
            objects,
            familyTrackIds,
            collective,
        });
        skippedStretches.record(slot, reading);
        for (const reference of reading.unresolved) {
            found.unresolved.add(reference);
        }
        // A slot that states members but binds no object ("keep the Overall Level locked") consumes no closers.
        const slotProtectsNothing = protectsNothing(slot, masked, reading);
        closerReads.push(heldCloserConsumption.consume(slot, reading, slotProtectsNothing, masked));
        readSelectionMembers(reading.selection, { context, targetTrackIds, protects: !slot.exempts }, found);
        const carvesOutTrack = slot.exempts && wholeBeforeCarveOut.length > 0 && reading.controls.length > 0;
        if (slot.exempts) {
            exemptControls(found, wholeBeforeCarveOut, reading.controls);
            exemptRestMembers(found, reading.bound);
        }
        wholeBeforeCarveOut = [];
        if (!slot.exempts) {
            if (slot.strict) {
                // "Leave the Drums alone otherwise" keeps everything but the request's own targets.
                protectBoundMembers(reading.bound, found, targets, slot.otherwise);
                for (const trackId of slotReferences.readVcaMemberTracks(
                    references,
                    slot,
                    vcaGroups,
                    reading.unreadContinuations
                )) {
                    found.wholeTrackIds.add(trackId);
                }
                wholeBeforeCarveOut = [...found.wholeTrackIds];
            }
        }
        const resolvesOwner = found.wholeTrackIds.size > 0 || found.controls.size > 0 || carvesOutTrack;
        if (
            slot.completeRange !== null &&
            hasResolvedTrackOwners(reading, options.requireUniqueTrackOwners) &&
            resolvesOwner &&
            (reading.controls.length === 0 || carvesOutTrack)
        ) {
            resolvedTrackClauses.push(slot.completeRange);
        }
        if (slotProtectsNothing) {
            inertClauses.push(slot.clause);
        }
    }
    const heldClauses = unreadHeldClauses.read(
        prompt,
        masked,
        closerReads.flatMap((read) => read.consumed),
        closerReads.flatMap((read) => read.withheld)
    );
    const reading = composeProtectionReading(readings, resolvedTrackClauses, heldClauses);
    return {
        reading: addExceptedRestProtection(reading, prompt, masked, (collective?.restTrackIds ?? null) !== null),
        inertClauses,
    };
}

/** The protection reading every clause's accumulated protections add up to. */
function composeProtectionReading(
    readings: readonly Accumulator[],
    resolvedTrackClauses: Range[],
    heldClauses: string[]
): ProtectionReading {
    return {
        resolvedTrackClauses,
        unresolved: [...new Set(readings.flatMap((reading) => [...reading.unresolved]))],
        unreadHeldClauses: heldClauses,
        protectedTrackIds: [
            ...new Set(readings.flatMap((reading) => [...reading.wholeTrackIds, ...reading.namedTrackIds])),
        ],
        namedTrackIds: [...new Set(readings.flatMap((reading) => [...reading.namedTrackIds]))],
        protectedControls: readings.flatMap((reading) => [
            ...Array.from(reading.controls, ([trackId, actions]) => ({ trackId, actionTypes: [...actions] })),
            ...reading.complements,
        ]),
    };
}
