export type AutomergeStorageWriteMetadataHooks<TData, TWriteMetadata> = (
    | {
          /** Default capture receives detached values it may inspect without changing the write. */
          captureMode?: 'values';
          capture(input: {
              readonly beforeValue: TData | null;
              readonly nextValue: TData | null;
              readonly operation: 'set' | 'clear';
          }): TWriteMetadata | null;
      }
    | {
          /** Explicit opt-in for owner-local intent that does not read the store values. */
          captureMode: 'operation';
          capture(input: { readonly operation: 'set' | 'clear' }): TWriteMetadata | null;
      }
) & {
    reduce(input: { readonly current: TWriteMetadata | null; readonly captured: TWriteMetadata }): TWriteMetadata;
};

export type AutomergeStorageWriteMetadataJournal<TData, TWriteMetadata> = {
    freeze(metadata: TWriteMetadata): TWriteMetadata;
    capture(beforeValue: TData | null, nextValue: TData | null, operation: 'set' | 'clear'): TWriteMetadata | null;
    /** Folds a captured write into the metadata already journaled; `current` is returned when nothing was captured. */
    reduce(current: TWriteMetadata | null, captured: TWriteMetadata | null): TWriteMetadata | null;
};

const deepFreeze = (value: unknown): void => {
    if (!value || typeof value !== 'object' || Object.isFrozen(value)) {
        return;
    }
    for (const child of Object.values(value)) {
        deepFreeze(child);
    }
    Object.freeze(value);
};

/**
 * `toDocSafe` is the storage's detaching clone, shared with the caller so both
 * strip Automerge proxies and `undefined` identically.
 */
export const createAutomergeStorageWriteMetadataJournal = <TData, TWriteMetadata>(
    hooks: AutomergeStorageWriteMetadataHooks<TData, TWriteMetadata> | undefined,
    toDocSafe: <TValue>(value: TValue) => TValue
): AutomergeStorageWriteMetadataJournal<TData, TWriteMetadata> => {
    const freeze = (metadata: TWriteMetadata): TWriteMetadata => {
        const cloned = toDocSafe(metadata);
        deepFreeze(cloned);
        return cloned;
    };

    const capture = (
        beforeValue: TData | null,
        nextValue: TData | null,
        operation: 'set' | 'clear'
    ): TWriteMetadata | null => {
        if (!hooks) {
            return null;
        }
        let captured: TWriteMetadata | null;
        if (hooks.captureMode === 'operation') {
            captured = hooks.capture({ operation });
        } else {
            captured = hooks.capture({
                beforeValue: beforeValue === null ? null : toDocSafe(beforeValue),
                nextValue: nextValue === null ? null : toDocSafe(nextValue),
                operation,
            });
        }
        return captured === null ? null : freeze(captured);
    };

    const reduce = (current: TWriteMetadata | null, captured: TWriteMetadata | null): TWriteMetadata | null => {
        if (captured === null || !hooks) {
            return current;
        }
        return freeze(hooks.reduce({ current: current === null ? null : freeze(current), captured }));
    };

    return { freeze, capture, reduce };
};
