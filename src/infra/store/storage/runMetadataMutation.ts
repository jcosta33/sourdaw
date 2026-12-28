type CoreMutationInput<TData, TWriteMetadata> = {
    doc: Record<string, unknown>;
    key: string;
    /** The value this write was derived from, already narrowed by `toCrdt`. */
    baseValue: Partial<TData> | null;
    value: TData | null;
    /** Immutable owner-local intent captured by the adapter's opt-in write hook. */
    metadata: TWriteMetadata | null;
    /** Apply a domain-replayed value through the adapter's ordinary identity-aware reconciler. */
    reconcile(value: TData | null, baseValue: Partial<TData> | null): void;
};

export type MetadataMutation<TData, TWriteMetadata> =
    | ((input: CoreMutationInput<TData, TWriteMetadata> & { authorityValue: TData | null }) => void)
    | { withoutDecodedAuthority: (input: CoreMutationInput<TData, TWriteMetadata>) => void };

export function runMetadataMutation<TData, TWriteMetadata>(
    mutation: MetadataMutation<TData, TWriteMetadata>,
    decodeAuthority: () => TData | null,
    buildInput: () => CoreMutationInput<TData, TWriteMetadata>
): void {
    if (typeof mutation === 'function') {
        const authorityValue = decodeAuthority();
        mutation({ ...buildInput(), authorityValue });
        return;
    }
    mutation.withoutDecodedAuthority(buildInput());
}
