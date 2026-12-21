import { protectionAccumulator, type Accumulator } from './protectionAccumulator';
import { CONNECTIVE_WORDS, KIND_NOUNS, protectionObjectForms } from './protectionObjectForms';
import { type Range, type Slot } from './readProtectionSlots';
import { type NamedRange, slotReferences } from './readSlotReferences';
import { trackPositions } from './readTrackPosition';
import { type SlotReading } from './SlotReading';

const { isControl } = protectionObjectForms;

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

function readVcaMemberTracks(input: {
    slot: Slot;
    memberKind: string;
    references: readonly NamedRange[];
    range: Range;
    vcaGroups: ReadonlyMap<string, readonly string[]>;
}): { trackIds: string[]; ownerBinds: boolean; stateVerb: string | null } {
    const { slot, memberKind, references, range, vcaGroups } = input;
    if (slot.stateVerb === null || memberKind !== 'bound') {
        return { trackIds: [], ownerBinds: false, stateVerb: slot.stateVerb };
    }
    const memberReferences = references.filter(
        (reference) => reference.start >= range.start && reference.end <= range.end
    );
    const trackIds = slotReferences.readVcaMemberTracks(references, range, vcaGroups, []);
    return { trackIds, ownerBinds: memberReferences.length === 1 && trackIds.length > 0, stateVerb: slot.stateVerb };
}

function recordVcaMember(
    reading: SlotReading,
    member: { kind: string; controls?: readonly string[] },
    pending: readonly string[],
    vcaTrackIds: readonly string[]
): SlotReading['vcaMembers'][number] | null {
    if (member.kind !== 'bound' || vcaTrackIds.length === 0) {
        return null;
    }
    const memberControls = member.controls ?? [];
    const entry = {
        trackIds: [...new Set(vcaTrackIds)],
        controls: [...new Set([...pending, ...memberControls])],
    };
    reading.vcaMembers.push(entry);
    return entry;
}

/** Whether a bound member owns its tracks directly or through the VCA group it names. */
function boundMemberOwns(
    owner: object | null,
    member: { kind: string; onlyNames?: boolean },
    vcaOwnerBinds: boolean
): boolean {
    return owner !== null || (member.kind === 'bound' && member.onlyNames === true && vcaOwnerBinds);
}

function bindVcaMemberToOwner(
    vcaMember: SlotReading['vcaMembers'][number] | null,
    owner: { controls: string[] }
): void {
    if (vcaMember !== null) {
        vcaMember.controls = owner.controls;
    }
}

function vcaMemberOwner(vcaMember: SlotReading['vcaMembers'][number] | null): SlotReading['vcaMembers'][number] | null {
    return vcaMember !== null && vcaMember.controls.length > 0 ? vcaMember : null;
}

/**
 * Gives an owner naming a control the controls listed before it, and returns it when later controls may join it.
 * A bare owner of a state-verb prohibition gets that state first, so a following control does not replace it.
 */
function adoptControls<Owner extends { controls: string[] }>(
    owner: Owner,
    pending: readonly string[],
    stateVerb: string | null
): Owner | null {
    if (owner.controls.length === 0) {
        if (stateVerb === null) {
            return null;
        }
        owner.controls.push(stateVerb);
        owner.controls.unshift(...pending.filter((control) => control !== stateVerb));
        return owner;
    }
    owner.controls.unshift(...pending);
    return owner;
}

/** A member that names only a track position, in a closed protection, when nothing beside the position states a control. */
function readPositionMember(lowered: string, slot: Slot): { kind: 'position'; text: string } | null {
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

/** The clause of a negated state verb whose every member binds an owner, leaving none unread or handed off. */
function readResolvedStateClause(slot: Slot, reading: SlotReading): Range[] {
    const owners = reading.bound.length + reading.selection.length + reading.vcaMembers.length;
    const resolves = reading.everyOwnerBinds && reading.unreadContinuations.length === 0 && owners > 0;
    return slot.stateVerb !== null && resolves ? [slot.clause] : [];
}

/**
 * "Leave the Drums alone otherwise" keeps everything but the request's own targets, and the state controls of a
 * negated state verb protect only their own state.
 */
function protectStrictSlot(input: {
    slot: Slot;
    reading: SlotReading;
    found: Accumulator;
    targetTrackIds: ReadonlySet<string>;
    references: readonly NamedRange[];
    vcaGroups: ReadonlyMap<string, readonly string[]>;
}): string[] {
    const { slot, reading, found, targetTrackIds, references, vcaGroups } = input;
    if (slot.exempts || !slot.strict) {
        return [];
    }
    protectionAccumulator.protectBoundMembers(reading.bound, found, targetTrackIds, slot.otherwise);
    const stateControls = readStateControls(slot);
    if (stateControls.length === 0) {
        for (const trackId of slotReferences.readVcaMemberTracks(
            references,
            slot,
            vcaGroups,
            reading.unreadContinuations
        )) {
            protectionAccumulator.protectControls(found, trackId, stateControls);
        }
    } else {
        for (const member of reading.vcaMembers) {
            const controls = member.controls.length === 0 ? stateControls : member.controls;
            for (const trackId of member.trackIds) {
                protectionAccumulator.protectControls(found, trackId, controls);
            }
        }
    }
    return [...found.wholeTrackIds];
}

/** The guards and readings a negated state verb gives one protection slot. */
export const stateProtectionReading = {
    keepOnlyStateVerb,
    readStateControls,
    readPositionMember,
    readVcaMemberTracks,
    recordVcaMember,
    boundMemberOwns,
    bindVcaMemberToOwner,
    vcaMemberOwner,
    adoptControls,
    readResolvedStateClause,
    protectStrictSlot,
} as const;
