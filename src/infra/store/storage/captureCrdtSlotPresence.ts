import type { CrdtSlotPresence } from './reconcileCrdtSlot';

/**
 * What the document itself holds in this slot right now, detached from the
 * live Automerge proxies — or `undefined` when there is no document to
 * read, which leaves every absence undecided. Captured in the same
 * instant as a pending's `baseValue`: a later read would describe a
 * document the base never saw, and the reconcile's absence law needs the
 * two to agree.
 */
export function captureCrdtSlotPresence(
    document: Readonly<Record<string, unknown>> | undefined,
    key: string,
    copyValue: <TValue>(value: TValue) => TValue
): CrdtSlotPresence | undefined {
    if (!document) {
        return undefined;
    }
    const rawValue = document[key];
    return { slot: rawValue === undefined ? undefined : copyValue(rawValue) };
}
