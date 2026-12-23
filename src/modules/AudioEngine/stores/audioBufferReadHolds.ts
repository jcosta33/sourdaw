/**
 * Ids whose audio an operation is reading to the end, such as a project export
 * packing the snapshot it took. While an id is being read the collectors leave
 * it to their next run, and the storage deletion of a removed buffer waits for
 * the last read to be released. Reads are counted, and this tab's only.
 *
 * Unlike a residency hold, a read says nothing about the runtime cache: the
 * reader keeps its own references to what was resident.
 */
const readCountById = new Map<string, number>();
const releaseWaitersById = new Map<string, (() => void)[]>();

function releaseReadId(id: string): void {
    const count = readCountById.get(id) ?? 0;
    if (count > 1) {
        readCountById.set(id, count - 1);
        return;
    }
    readCountById.delete(id);
    const waiters = releaseWaitersById.get(id) ?? [];
    releaseWaitersById.delete(id);
    for (const resume of waiters) {
        resume();
    }
}

/** Open a read over `ids`; the result releases it. Call that in a `finally`. */
export function openAudioBufferRead(ids: readonly string[]): () => void {
    const readIds = new Set(ids);
    for (const id of readIds) {
        readCountById.set(id, (readCountById.get(id) ?? 0) + 1);
    }
    let released = false;
    return () => {
        if (released) {
            return;
        }
        released = true;
        for (const id of readIds) {
            releaseReadId(id);
        }
    };
}

export function isAudioBufferBeingRead(id: string): boolean {
    return readCountById.has(id);
}

export function whenAudioBufferReadsReleased(id: string): Promise<void> {
    if (!readCountById.has(id)) {
        return Promise.resolve();
    }
    return new Promise((resolve) => {
        const waiters = releaseWaitersById.get(id) ?? [];
        waiters.push(resolve);
        releaseWaitersById.set(id, waiters);
    });
}
