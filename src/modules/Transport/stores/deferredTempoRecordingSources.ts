import { valuesEqual } from '#/utils/structuralEquality';

import {
    type captureTempoSourceOwnerValue,
    captureTempoSourceOwnerValues,
    normalizeTempoSourceOwnerContext,
} from './tempoAudioSourcePromotion';
import { type TempoSourceOwner } from './tempoSourceOwnerContext';

type SourceContext = { readonly tracks?: unknown; readonly takeLanes?: unknown };
export type DeferredTempoRecordingSources = readonly {
    readonly owner: TempoSourceOwner;
    readonly fields: readonly string[];
    readonly value: NonNullable<ReturnType<typeof captureTempoSourceOwnerValue>>;
    readonly staged: NonNullable<ReturnType<typeof captureTempoSourceOwnerValue>>;
}[];

/** Only privately authenticated recording owners can be deferred. Match every
 * captured raw facet first; this projection changes coverage, never the document. */
export function withoutDeferredTempoRecordingSources<Context extends SourceContext>(
    context: Context,
    sources?: DeferredTempoRecordingSources
): Context | null {
    if (!sources?.length) {
        return context;
    }
    const values = captureTempoSourceOwnerValues(context, sources);
    if (
        sources.some(
            (source, index) => !valuesEqual(values[index], source.value) && !valuesEqual(values[index], source.staged)
        )
    ) {
        return null;
    }
    return normalizeTempoSourceOwnerContext(context, {
        rows: sources.map((source) => ({
            owner: source.owner,
            fields: source.fields,
            before: source.value,
            read: { present: false },
            after: source.staged,
        })),
    });
}
