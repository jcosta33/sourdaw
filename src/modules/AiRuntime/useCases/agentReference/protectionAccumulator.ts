import { CONTROL_WORDS, SEND_ACTIONS } from './protectionObjectForms';
import { refinementRequestReading } from './refinementRequestReading';

export type Accumulator = {
    unresolved: Set<string>;
    wholeTrackIds: Set<string>;
    namedTrackIds: Set<string>;
    controls: Map<string, Set<string>>;
    complements: Array<{ trackId: string; actionTypes: string[]; exceptActionTypes: string[] }>;
};

function createAccumulator(): Accumulator {
    return {
        unresolved: new Set(),
        wholeTrackIds: new Set(),
        namedTrackIds: new Set(),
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

export const protectionAccumulator = {
    createAccumulator,
    readControlActions,
    protectControls,
    exemptControls,
} as const;
