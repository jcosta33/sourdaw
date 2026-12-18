export type AutomergeStorageReadableDoc = {
    readonly [key: string]: unknown;
};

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

/** Rebases a pending write's metadata wherever `rebasePending` replays it, for metadata holding values of its own. */
export type AutomergeStorageRebaseMetadataHook<TData, TWriteMetadata> = (input: {
    metadata: TWriteMetadata;
    hydratedValue: TData;
    document: AutomergeStorageReadableDoc | undefined;
}) => TWriteMetadata;

type AutomergeStorageWriteMetadataJournal<TData, TWriteMetadata> = {
    freeze(metadata: TWriteMetadata): TWriteMetadata;
    capture(beforeValue: TData | null, nextValue: TData | null, operation: 'set' | 'clear'): TWriteMetadata | null;
    /** Folds a captured write into the metadata already journaled; `current` is returned when nothing was captured. */
    reduce(current: TWriteMetadata | null, captured: TWriteMetadata | null): TWriteMetadata | null;
    /** Rebases journaled metadata onto a hydrated value; `metadata` is returned unchanged when there is nothing to rebase. */
    rebase(
        metadata: TWriteMetadata | null,
        hydratedValue: TData | null,
        document: AutomergeStorageReadableDoc | undefined
    ): TWriteMetadata | null;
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
    toDocSafe: <TValue>(value: TValue) => TValue,
    options: { readonly rebaseMetadata?: AutomergeStorageRebaseMetadataHook<TData, TWriteMetadata> } | undefined
): AutomergeStorageWriteMetadataJournal<TData, TWriteMetadata> => {
    const rebaseMetadata = options?.rebaseMetadata;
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

    const rebase = (
        metadata: TWriteMetadata | null,
        hydratedValue: TData | null,
        document: AutomergeStorageReadableDoc | undefined
    ): TWriteMetadata | null => {
        if (metadata === null || hydratedValue === null || !rebaseMetadata) {
            return metadata;
        }
        return freeze(rebaseMetadata({ metadata: freeze(metadata), hydratedValue, document }));
    };

    return { freeze, capture, reduce, rebase };
};
