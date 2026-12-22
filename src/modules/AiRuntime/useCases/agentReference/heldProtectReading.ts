import { PROJECT_REFERENCE_MASK_GLYPH } from './groundingStrategies/maskProjectReferences';
import { KIND_NOUNS, protectionObjectForms, TRACK_KIND_NOUNS } from './protectionObjectForms';
import { type MemberRange } from './readProtectionMemberEnd';
import { type Range, type Slot } from './readProtectionSlots';
import { selfClosingProtection } from './readSelfClosingProtection';
import { type NamedRange } from './readSlotReferences';
import { unreadHeldClauses } from './readUnreadHeldClauses';
import { type SlotReading } from './SlotReading';

const WORD = new RegExp(String.raw`[\p{L}\p{N}${PROJECT_REFERENCE_MASK_GLYPH}]+`, 'gu');

/** Whether `protect` opened the slot's clause. */
function isProtect(masked: string, slot: Slot): boolean {
    return slot.lead === 'verb' && selfClosingProtection.opensProtect(masked, slot.clause.start);
}

/** The stretch a slot's clause holds, its closing word included. */
function readStretch(slot: Slot): Range {
    return { start: slot.start, end: slot.closerRange?.end ?? slot.end };
}

function stretchHoldsHeldWord(masked: string, slot: Slot): boolean {
    const { start, end } = readStretch(slot);
    return unreadHeldClauses.holdsHeldWord(masked.slice(start, end));
}

/** Whether a member of the slot the reader cannot read whole is read again up to the owner it opens with. */
function rereadsMembers(masked: string, slot: Slot): boolean {
    return isProtect(masked, slot) && stretchHoldsHeldWord(masked, slot);
}

/**
 * The member cut after the owner it opens with: its one project reference, then any possessive `s`, track kind nouns
 * and controls directly after it ("the Vocals track level"). Null when it holds no reference or several, or when
 * another kind noun follows, which names an object on the track ("the Vocals plugin").
 */
function trimToOwner(masked: string, range: MemberRange, references: readonly NamedRange[]): MemberRange | null {
    const named = references.filter((reference) => reference.start >= range.start && reference.end <= range.end);
    const [owner] = named;
    if (named.length !== 1 || owner === undefined) {
        return null;
    }
    let end = owner.end;
    let pastControl = false;
    for (const word of masked.slice(owner.end, range.end).matchAll(WORD)) {
        const lower = word[0].toLowerCase();
        if (lower === 's') {
            continue;
        }
        const control = protectionObjectForms.isControl(lower);
        const trackKind = !pastControl && TRACK_KIND_NOUNS.has(lower);
        if (!control && !trackKind) {
            if (KIND_NOUNS.has(lower)) {
                return null;
            }
            break;
        }
        pastControl ||= control;
        end = owner.end + word.index + word[0].length;
    }
    return { ...range, end };
}

/**
 * The stretch in which a `protect` slot can still claim a held word: none for any other slot, and none for one that
 * placed its words, with every member read and a track bound by name.
 */
function readClaimStretches(masked: string, slot: Slot, reading: SlotReading): Range[] {
    if (!isProtect(masked, slot)) {
        return [];
    }
    const placed =
        stretchHoldsHeldWord(masked, slot) &&
        !reading.namedMemberUnread &&
        reading.bound.some((member) => member.byName);
    return placed ? [] : [readStretch(slot)];
}

export const heldProtectReading = { rereadsMembers, trimToOwner, readClaimStretches } as const;
