import { CONTROL_WORDS, SEND_ACTIONS } from './protectionObjectForms';
import { refinementRequestReading } from './refinementRequestReading';

export type Accumulator = {
    unresolved: Set<string>;
    wholeTrackIds: Set<string>;
    namedTrackIds: Set<string>;
    /** The tracks the clause keeps as the rest of the mix, which a following carve-out leaves out again. */
    restTrackIds: Set<string>;
    controls: Map<string, Set<string>>;
    complements: Array<{ trackId: string; actionTypes: string[]; exceptActionTypes: string[] }>;
};

function createAccumulator(): Accumulator {
    return {
        unresolved: new Set(),
        wholeTrackIds: new Set(),
        namedTrackIds: new Set(),
        restTrackIds: new Set(),
        controls: new Map(),
        complements: [],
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

/**
 * Leaves what a carve-out names out of the rest of the mix ("everything else unchanged except Bass"). A
 * carved-out control permits only its own operations, so the rest of that track stays kept.
 */
function exemptRestMembers(found: Accumulator, carvedOut: ReadonlyArray<{ trackIds: string[]; controls: string[] }>) {
    for (const member of carvedOut) {
        for (const trackId of member.trackIds.filter((id) => found.restTrackIds.has(id))) {
            if (member.controls.length > 0) {
                exemptControls(found, [trackId], member.controls);
                continue;
            }
            found.wholeTrackIds.delete(trackId);
            found.controls.delete(trackId);
        }
    }
}

export const protectionAccumulator = {
    createAccumulator,
    readControlActions,
    protectControls,
    exemptControls,
    exemptRestMembers,
} as const;
