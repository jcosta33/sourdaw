type PendingCandidate<TData, TWriteMetadata> = {
    value: TData | null;
    revision: number;
    metadata: TWriteMetadata | null;
};

export type PendingViewProjector<TData, TWriteMetadata> = {
    project(metadata: readonly TWriteMetadata[]): TData;
};

export function collectPendingViewMetadata<TData, TWriteMetadata>(
    pending: ReadonlyMap<object, PendingCandidate<TData, TWriteMetadata>>,
    owner?: object,
    unscopedOwner?: object
): TWriteMetadata[] {
    const visible: PendingCandidate<TData, TWriteMetadata>[] = [];
    for (const [candidateOwner, candidate] of pending) {
        if (owner === undefined || candidateOwner === owner || candidateOwner === unscopedOwner) {
            visible.push(candidate);
        }
    }
    visible.sort((a, b) => a.revision - b.revision);
    const metadata: TWriteMetadata[] = [];
    for (const candidate of visible) {
        if (candidate.metadata !== null) {
            metadata.push(candidate.metadata);
        }
    }
    return metadata;
}

export function projectAutomergeStorageView<TData, TWriteMetadata>(
    committed: { value: TData | null; revision: number },
    pending: ReadonlyMap<object, PendingCandidate<TData, TWriteMetadata>>,
    projector?: PendingViewProjector<TData, TWriteMetadata>,
    scope?: { readonly owner: object | undefined; readonly unscopedOwner: object | undefined }
): { value: TData | null; revision: number } {
    let winner: PendingCandidate<TData, TWriteMetadata> | undefined;
    let revision = committed.revision;
    for (const candidate of pending.values()) {
        if (candidate.revision > revision) {
            winner = candidate;
            revision = candidate.revision;
        }
    }
    if (!winner) {
        return committed;
    }
    if (!projector || winner.value === null || winner.metadata === null) {
        return { value: winner.value, revision };
    }
    // Rebuild from the journals on every recompute: a hydrate, abort or commit can change the
    // authority a pending edit is laid over without changing the viewed device, and the pending
    // value captured at its last set is not that authority. `owner` limits the journals to the
    // owners this reader may see.
    return {
        value: projector.project(collectPendingViewMetadata(pending, scope?.owner, scope?.unscopedOwner)),
        revision,
    };
}
