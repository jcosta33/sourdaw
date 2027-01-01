import { projectionPreservesRawValue } from './projectionPreservesRawValue';

export type AutomergeStorageInboundSanitizerEntry = {
    discardsRaw: (raw: unknown) => unknown;
    ownsCrdtEncoding: (raw: unknown) => boolean;
    sanitize: (value: unknown) => unknown;
};

const inboundSanitizersBySlot = new Map<string, AutomergeStorageInboundSanitizerEntry>();

function getInboundSanitizerKey(docId: string, key: string): string {
    return `${docId}\u0000${key}`;
}

export function registerAutomergeStorageInboundSanitizer(
    docId: string,
    key: string,
    entry: AutomergeStorageInboundSanitizerEntry
): void {
    inboundSanitizersBySlot.set(getInboundSanitizerKey(docId, key), entry);
}

/**
 * Slots of `document` whose raw content the owning store's projection cannot
 * return, sorted — the evidence `inspectCurrentAgentProjectRepairState` arms
 * repair-required on.
 *
 * Content a store discards by contract is not loss: the slot's `discardsRaw`
 * hook removes it from the raw side first, and everything else the projection
 * drops still reports.
 */
export function findAutomergeStorageRawProjectionLosses(input: {
    docId: string;
    document: Readonly<Record<string, unknown>>;
}): string[] {
    const losses: string[] = [];
    for (const [slot, rawValue] of Object.entries(input.document)) {
        const entry = inboundSanitizersBySlot.get(getInboundSanitizerKey(input.docId, slot));
        // Containment is only well posed against a raw value in the store's own
        // shape; see `ownsCrdtEncoding`.
        if (!entry || entry.ownsCrdtEncoding(rawValue)) {
            continue;
        }
        try {
            if (!projectionPreservesRawValue(entry.discardsRaw(rawValue), entry.sanitize(rawValue))) {
                losses.push(slot);
            }
        } catch {
            losses.push(slot);
        }
    }
    return losses.toSorted();
}
