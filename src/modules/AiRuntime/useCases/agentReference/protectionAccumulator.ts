import { CONTROL_WORDS, SEND_ACTIONS } from './protectionObjectForms';
import { type Range } from './readProtectionSlots';
import { refinementRequestReading } from './refinementRequestReading';
import { type BoundMember } from './SlotReading';

export type Accumulator = {
    unresolved: Set<string>;
    wholeTrackIds: Set<string>;
    namedTrackIds: Set<string>;
    controls: Map<string, Set<string>>;
    complements: Array<{ trackId: string; actionTypes: string[]; exceptActionTypes: string[] }>;
    /** Where the track names that bound a protection stand in the request. */
    nameRanges: Range[];
};

function createAccumulator(): Accumulator {
    return {
        unresolved: new Set(),
        wholeTrackIds: new Set(),
        namedTrackIds: new Set(),
        controls: new Map(),
        complements: [],
        nameRanges: [],
    };
}

/** The action types a control word names, or undefined when it names none, which makes it the whole track. */
function readControlActions(control: string): readonly string[] | undefined {
    const singular = CONTROL_WORDS.has(control) ? control : control.replace(/s$/u, '');
    if (singular === 'send') {
        return SEND_ACTIONS;
    }
    return refinementRequestReading.operationActions[singular];
}

function protectControls(found: Accumulator, trackId: string, controls: readonly string[]): void {
    const actionLists = controls.map(readControlActions);
    if (controls.length === 0 || actionLists.some((actions) => actions === undefined)) {
        found.wholeTrackIds.add(trackId);
        return;
    }
    const actions = found.controls.get(trackId) ?? new Set<string>();
    for (const list of actionLists) {
        for (const action of list ?? []) {
            actions.add(action);
        }
    }
    found.controls.set(trackId, actions);
}

/**
 * What a bound track name protects: the whole track, or only the operations its controls name. A role
 * family beside a track the request names as its target means the rest of that family ("brighten the
 * Overheads but leave the drums alone"), and an `otherwise` clause exempts every member's targets.
 */
function protectBoundMembers(
    bound: readonly BoundMember[],
    found: Accumulator,
    targetTrackIds: ReadonlySet<string>,
    otherwise: boolean
): void {
    for (const member of bound) {
        const exemptsTargets = otherwise || !member.byName;
        const keptTrackIds = member.trackIds.filter((id) => !exemptsTargets || !targetTrackIds.has(id));
        for (const trackId of keptTrackIds) {
            protectControls(found, trackId, member.controls);
            if (member.controls.length === 0 && member.byName) {
                found.namedTrackIds.add(trackId);
            }
        }
        if (member.nameRange !== undefined && keptTrackIds.length === member.trackIds.length) {
            found.nameRanges.push(member.nameRange);
        }
    }
}

/** Keeps the whole object except for the operations a following control carve-out explicitly permits. */
function exemptControls(found: Accumulator, trackIds: readonly string[], carvedOut: readonly string[]): void {
    const exempted = [...new Set(carvedOut.flatMap((control) => readControlActions(control) ?? []))];
    if (exempted.length === 0) {
        return;
    }
    for (const trackId of trackIds) {
        found.wholeTrackIds.delete(trackId);
        found.namedTrackIds.delete(trackId);
        found.complements.push({ trackId, actionTypes: [], exceptActionTypes: exempted });
    }
}

export const protectionAccumulator = {
    createAccumulator,
    readControlActions,
    protectControls,
    protectBoundMembers,
    exemptControls,
} as const;
