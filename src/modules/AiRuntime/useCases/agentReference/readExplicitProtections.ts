import { type ProjectContext } from '../../models/ProjectContext';

import { PROJECT_REFERENCE_MASK_GLYPH } from './groundingStrategies/maskProjectReferences';
import { protectionAccumulator, type Accumulator } from './protectionAccumulator';
import { protectionCandidates } from './protectionCandidates';
import {
    CONNECTIVE_WORDS,
    KIND_NOUNS,
    PROJECT_SETTING,
    REST_OF_MIX,
    STATE_TOGGLE_VERBS,
    TRACK_KIND_NOUNS,
    protectionObjectForms,
    type ProtectableObjectName,
    type Token,
} from './protectionObjectForms';
import { RESERVED_SELECTION, SELECTION_PHRASES } from './protectionSelectionPhrases';
import { protectsNothing } from './protectsNothing';
import { heldCloserConsumption } from './readHeldCloserConsumption';
import { protectionMemberRanges, type MemberRange } from './readProtectionMemberEnd';
import { readProtectionPromptMasks } from './readProtectionPromptMasks';
import { PROTECTION_VERB, protectionSlots, type Range, type Slot } from './readProtectionSlots';
import { readRequestTargetTrackIds } from './readRequestTargetTrackIds';
import { readRoleFamilyProtection, type RoleTrackIds } from './readRoleFamilyProtection';
import { slotReferences, type NamedRange } from './readSlotReferences';
import { trackPositions } from './readTrackPosition';
import { unreadHeldClauses } from './readUnreadHeldClauses';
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

const { isControl, readObjectForm, readTokens } = protectionObjectForms;
const { createAccumulator, exemptControls, protectBoundMembers, protectControls, readControlActions } =
    protectionAccumulator;

const PROTECTION_VERB_WORD = new RegExp(String.raw`^${PROTECTION_VERB}$`, 'u');

type MemberReading =
    | { kind: 'ignore' }
    | { kind: 'unbound'; text: string }
    | { kind: 'position'; text: string }
    | { kind: 'handed-off' }
    | { kind: 'controls'; controls: string[] }
    | { kind: 'bound'; controls: string[]; onlyNames: boolean }
    | { kind: 'variant'; trackIds: string[] }
    | { kind: 'family'; trackIds: string[]; controls: string[] }
    | { kind: 'selection'; phrase: string; scope: 'any' | 'track'; controls: string[]; pronoun: boolean };

function countLeadingVerbs(tokens: readonly Token[]): number {
    const firstOther = tokens.findIndex((token) => !PROTECTION_VERB_WORD.test(token.lower));
    return firstOther === -1 ? tokens.length : firstOther;
}

const isBoundToken = (token: Token) => token.text.includes(PROJECT_REFERENCE_MASK_GLYPH);
/** A control word, or in a state prohibition a state verb a member states of its own owner ("or bypass Drums"). */
const isMemberControl = (word: string, slot: Slot) =>
    isControl(word) || (slot.stateVerb !== null && STATE_TOGGLE_VERBS.includes(word));

type MemberInput = {
    tokens: readonly Token[];
    phrase: string;
    slot: Slot;
    possessive: boolean;
    objects: readonly ProtectableObjectName[];
};

/**
 * Whether a member of a negated state verb states only a track position ("don't mute track 2", "or #2", "the 2nd
 * track", "the second track"). The compiled-target authority's negated-action reading holds that position within its
 * own sentence, so the protection reader neither binds it nor reports it unresolved.
 */
function handsOffTrackPosition(input: MemberInput): boolean {
    const { phrase, slot, tokens } = input;
    if (slot.stateVerb === null || tokens.some(isBoundToken) || !trackPositions.states(phrase)) {
        return false;
    }
    const leftover = trackPositions.blank(phrase.toLocaleLowerCase()).match(/[\p{L}\p{N}]+/gu) ?? [];
    return leftover.every((word) => CONNECTIVE_WORDS.has(word) || KIND_NOUNS.has(word) || isMemberControl(word, slot));
}

/** A member that names only a track position, in a closed protection, when nothing beside the position states a control. */
function readPositionMember(lowered: string, slot: Slot): MemberReading | null {
    if (!slot.strict) {
        return null;
    }
    const position = trackPositions.read(lowered);
    if (position === undefined) {
        return null;
    }
    const leftover = lowered
        .replace(position, ' ')
        .split(/\s+/u)
        .filter((word) => word.length > 0 && !CONNECTIVE_WORDS.has(word) && !isControl(word) && !KIND_NOUNS.has(word));
    return leftover.length === 0 ? { kind: 'position', text: position.replace(/^the\s+/u, '') } : null;
}

/** What one member of a protection's list names: a position, a selection, a bound object, or an unbound object form. */
function readMember(input: MemberInput): MemberReading {
    const { phrase, slot, possessive, objects } = input;
    if (handsOffTrackPosition(input)) {
        return { kind: 'handed-off' };
    }
    const tokens = input.tokens.slice(countLeadingVerbs(input.tokens));
    const lowered = tokens.map((token) => token.lower).join(' ');
    if (REST_OF_MIX.test(lowered) || PROJECT_SETTING.test(lowered)) {
        return { kind: 'ignore' };
    }
    const content = tokens.filter((token) => !CONNECTIVE_WORDS.has(token.lower));
    const controls = content.filter((token) => isMemberControl(token.lower, slot)).map((token) => token.lower);
    const position = readPositionMember(lowered, slot);
    if (position !== null) {
        return position;
    }
    const selectionPhrase = content
        .filter((token) => !isMemberControl(token.lower, slot))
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
            (token) => isBoundToken(token) || isMemberControl(token.lower, slot) || TRACK_KIND_NOUNS.has(token.lower)
        );
        return { kind: 'bound', controls, onlyNames };
    }
    // An object form names a project object only in a closed protection: "keep the Kick level punchy" protects nothing.
    const form = slot.strict ? readObjectForm(tokens, possessive, objects) : null;
    if (form !== null) {
        return form;
    }
    if (content.length > 0 && content.every((token) => isMemberControl(token.lower, slot))) {
        return { kind: 'controls', controls };
    }
    return { kind: 'ignore' };
}

type SlotMemberState = {
    reading: SlotReading;
    namedBefore: boolean;
    pendingControls: string[];
    /** Whether the slot's negated state verb still waits, first among the pending controls, for its first owner. */
    stateVerbWaits: boolean;
    lastOwner: { controls: string[] } | null;
};

/** Whether every token belongs to one track owner and its controls, or to a control waiting for its owner. */
function fullyStatesTrackMember(tokens: readonly Token[]): boolean {
    const words = tokens
        .map((token) => token.lower)
        .filter((word) => word !== 'the' && word !== 'my' && word !== 'your' && word !== 'our');
    const owner = (parts: readonly string[]) => {
        const [first, ...rest] = parts;
        return (
            SELECTION_PHRASES.has(parts.join(' ')) ||
            (first !== undefined &&
                first.includes(PROJECT_REFERENCE_MASK_GLYPH) &&
                rest.every((word) => TRACK_KIND_NOUNS.has(word)))
        );
    };
    const ofIndex = words.findIndex((word) => word === 'of' || word === 'on');
    if (ofIndex >= 0) {
        return ofIndex > 0 && words.slice(0, ofIndex).every(isControl) && owner(words.slice(ofIndex + 1));
    }
    const trailingControl = words.findLastIndex((word) => !isControl(word));
    return words.length > 0 && (words.every(isControl) || owner(words.slice(0, trailingControl + 1)));
}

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
}): { member: MemberReading; tokens: Token[]; complete: boolean } {
    const { prompt, blanked, masked, slot, range, objects, familyTrackIds } = input;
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
    const member = unboundOwner ?? readMember({ tokens, phrase, slot, possessive: raw.some(isPossessiveS), objects });
    return { member, tokens, complete: fullyStatesTrackMember(tokens) };
}

/** A member naming a role family, read after its protection verbs. */
function readFamilyMember(tokens: readonly Token[], familyTrackIds: RoleTrackIds): MemberReading | null {
    const family = readRoleFamilyProtection(tokens.slice(countLeadingVerbs(tokens)), familyTrackIds);
    if (family === null) {
        return null;
    }
    return { kind: 'family', ...family };
}

/** Keep a member parked after `then` out of track-only evidence when it reads nothing complete. */
function applyUnreadContinuation(
    state: SlotMemberState,
    range: MemberRange,
    parsed: ReturnType<typeof parseSlotMember>
): boolean {
    const { member, complete } = parsed;
    if (!range.afterThen || complete || member.kind === 'variant' || member.kind === 'family') {
        return false;
    }
    state.reading.unreadContinuations.push({ start: range.start, end: range.end });
    if (member.kind === 'unbound' || member.kind === 'position') {
        state.reading.unresolved.push(member.text);
    }
    return true;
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
    // An empty member ("don't mute, solo and arm Keys" before its comma) names nothing, so the controls wait on.
    if (tokens.length === 0) {
        return;
    }
    if (applyUnreadContinuation(state, range, parsed)) {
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
        state.lastOwner = adoptControls(selection, takePendingControls(state));
    } else {
        applyOwnerMember(state, member, (bound) => readBoundTrackMember(bound, references, range, trackIds));
    }
    state.namedBefore ||= tokens.some(isBoundToken);
}

/** The controls waiting for an owner, handed to the member that takes them; the state verb among them goes too. */
function takePendingControls(state: SlotMemberState): string[] {
    const pending = state.pendingControls;
    state.pendingControls = [];
    state.stateVerbWaits = false;
    return pending;
}

/** The controls still waiting once every member is read, less a state verb no owner took, which names nothing. */
function readUnclaimedControls(state: SlotMemberState): string[] {
    return state.stateVerbWaits ? state.pendingControls.slice(1) : state.pendingControls;
}

/** Attach a member naming an owner, or one it cannot bind, giving it the controls listed before it. */
function applyOwnerMember(
    state: SlotMemberState,
    member: MemberReading,
    readBound: (member: MemberReading) => ReturnType<typeof readBoundTrackMember>
): void {
    const pending = takePendingControls(state);
    state.lastOwner = null;
    if (member.kind === 'handed-off') {
        state.reading.everyOwnerBinds = false;
        return;
    }
    if (member.kind === 'unbound' || member.kind === 'position') {
        state.reading.everyOwnerBinds = false;
        state.reading.unresolved.push(member.text);
    } else if (member.kind === 'variant') {
        state.reading.bound.push({ trackIds: member.trackIds, controls: [], byName: true });
    } else if (member.kind === 'family') {
        const family = { trackIds: member.trackIds, controls: [...member.controls], byName: false };
        state.reading.bound.push(family);
        state.lastOwner = adoptControls(family, pending);
    } else {
        const owner = readBound(member);
        state.reading.complete &&= owner !== null && owner.complete;
        state.reading.everyOwnerBinds &&= owner !== null;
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
}): SlotReading {
    const { prompt, blanked, masked, slot, references, context, objects, familyTrackIds } = input;
    const trackIds = new Set(context.tracks.map((track) => track.id));
    const reading: SlotReading = {
        complete: true,
        everyOwnerBinds: true,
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
    // names a control ("the Vocals pan and fader") join it. An owner protected whole never narrows to them. A
    // negated state verb waits first, as a control listed before the first owner ("don't mute and solo Keys").
    const stateControls = readStateControls(slot);
    const state: SlotMemberState = {
        reading,
        namedBefore: false,
        pendingControls: [...stateControls],
        stateVerbWaits: stateControls.length > 0,
        lastOwner: null,
    };
    for (const range of bounds) {
        if (range.resetsOwner) {
            reading.complete &&= readUnclaimedControls(state).length === 0;
            takePendingControls(state);
            state.lastOwner = null;
        }
        const parsed = parseSlotMember({ prompt, blanked, masked, slot, range, objects, familyTrackIds });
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
    const unclaimed = readUnclaimedControls(state);
    if (slot.memberSeparators.length > 0 && unclaimed.length > 0) {
        reading.complete = false;
    }
    reading.controls.push(...unclaimed);
    keepOnlyStateVerb(reading, slot.stateVerb);
    return reading;
}

/**
 * A negated state verb ("don't mute Keys or Drums") keeps that state of each owner a member names bare, never the whole
 * owner; a member stating its own state or control ("or solo Drums") keeps only its own.
 */
function keepOnlyStateVerb(reading: SlotReading, stateVerb: string | null): void {
    if (stateVerb === null) {
        return;
    }
    for (const owner of [...reading.bound, ...reading.selection]) {
        if (owner.controls.length === 0) {
            owner.controls.push(stateVerb);
        }
    }
}

/** The controls a slot keeps of a member it does not list controls for: its negated state verb, or none (the whole). */
function readStateControls(slot: Slot): string[] {
    return slot.stateVerb === null ? [] : [slot.stateVerb];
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
    options: { requireUniqueTrackOwners?: boolean } = {}
): ProtectionReading {
    return readProtectionClauses(prompt, context, options).reading;
}

/** The whole clauses, from their protection verb, that this reader reads as protecting nothing. */
export const inertProtectionClauses = {
    read: (prompt: string, context: ProjectContext): Range[] => readProtectionClauses(prompt, context, {}).inertClauses,
} as const;

/**
 * The whole clauses a negated state verb opens ("don't mute Keys"): a name there keeps one state of its owner, so it
 * states no target for any other change.
 */
export const stateProtectionClauses = {
    read: (prompt: string, context: ProjectContext): Range[] => readProtectionClauses(prompt, context, {}).stateClauses,
    /**
     * The negated state verb clauses whose every member binds an owner, so the per-control protections they give
     * hold each owner's own states exactly ("don't mute Keys or solo Drums" keeps the Keys mute and the Drums solo).
     */
    readResolved: (prompt: string, context: ProjectContext): Range[] =>
        readProtectionClauses(prompt, context, {}).resolvedStateClauses,
} as const;

function readProtectionClauses(
    prompt: string,
    context: ProjectContext,
    options: { requireUniqueTrackOwners?: boolean }
): { reading: ProtectionReading; inertClauses: Range[]; stateClauses: Range[]; resolvedStateClauses: Range[] } {
    const { blanked, masked, references, scanned } = readProtectionPromptMasks(prompt, context, RESERVED_SELECTION);
    const vcaGroups = new Map((context.vcaGroups ?? []).map((group) => [group.id, group.trackIds]));
    // Keep each protection separate until its own carve-out is read, so it cannot relax an earlier clause.
    const readings: Accumulator[] = [];
    const resolvedTrackClauses: Range[] = [];
    const inertClauses: Range[] = [];
    const resolvedStateClauses: Range[] = [];
    let found = createAccumulator();
    const slots = protectionSlots.read(masked);
    const objects = protectionCandidates.protectableObjects(context);
    const familyTrackIds: RoleTrackIds = (predicate) =>
        resolveWorkflowTrackIds(context, 'protection-role', { all: [predicate] });
    const targetTrackIds = readRequestTargetTrackIds(references, slots, context, scanned);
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
        }
        wholeBeforeCarveOut = [];
        if (!slot.exempts && slot.strict) {
            // "Leave the Drums alone otherwise" keeps everything but the request's own targets.
            protectBoundMembers(reading.bound, found, targetTrackIds, slot.otherwise);
            const stateControls = readStateControls(slot);
            for (const trackId of slotReferences.readVcaMemberTracks(
                references,
                slot,
                vcaGroups,
                reading.unreadContinuations
            )) {
                protectControls(found, trackId, stateControls);
            }
            wholeBeforeCarveOut = [...found.wholeTrackIds];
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
        resolvedStateClauses.push(...readResolvedStateClause(slot, reading));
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
    const stateClauses = slots.filter((slot) => slot.stateVerb !== null).map((slot) => slot.clause);
    return {
        reading: composeProtectionReading(readings, resolvedTrackClauses, heldClauses),
        inertClauses,
        stateClauses,
        resolvedStateClauses,
    };
}

/** The clause of a negated state verb whose every member binds an owner, leaving none unread or handed off. */
function readResolvedStateClause(slot: Slot, reading: SlotReading): Range[] {
    const owners = reading.bound.length + reading.selection.length;
    const resolves = reading.everyOwnerBinds && reading.unreadContinuations.length === 0 && owners > 0;
    return slot.stateVerb !== null && resolves ? [slot.clause] : [];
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
