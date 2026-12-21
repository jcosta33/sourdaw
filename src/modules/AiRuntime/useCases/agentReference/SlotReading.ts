import { type Range } from './readProtectionSlots';

/** A member that points at the selection ("it", "the selected track"). */
export type SelectionMember = {
    phrase: string;
    scope: 'any' | 'track';
    controls: string[];
    pronoun: boolean;
    anaphoric: boolean;
};
/**
 * `byName` is false for a role family, which names its tracks by role rather than by track name.
 * `restPhrase` marks the rest of the mix, whose tracks are every project track and which stands
 * unresolved, under that phrase, when no target stands outside the slots to leave out.
 */
export type BoundMember = { trackIds: string[]; controls: string[]; byName: boolean; restPhrase?: string };
/** What the protection reader read from one slot's members. */
export type SlotReading = {
    complete: boolean;
    uniqueTrackOwners: boolean;
    /**
     * Project references the slot states that name something other than tracks and VCA groups with
     * members: a clip, device, section, marker, lane or parameter.
     */
    nonTrackReferences: Range[];
    unreadContinuations: Range[];
    /** The closing words `readMemberEnd` stripped off the ends of the slot's members: closers the reader consumed. */
    strippedClosers: Range[];
    /** Whether the slot's last member read something, so the slot's own closing word closes a member that was read. */
    lastMemberRead: boolean;
    /** Whether some member holds a bound project-name token yet read nothing, so a held closer may not count as read. */
    namedMemberUnread: boolean;
    /** The members of the slot that read something and were no parked continuation: what the slot protects. */
    readRanges: Range[];
    unresolved: string[];
    selection: SelectionMember[];
    bound: BoundMember[];
    /** Controls the slot lists with no owner ("except for the fader"). */
    controls: string[];
};
