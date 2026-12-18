import { valuesEqual } from '#/utils/structuralEquality';

import { createDurableYeastProcessors } from '../models/YeastProcessorProjection';
import { type YeastProcessorInfo, type YeastState } from '../models/YeastState';

/**
 * Whether the pending write left a processor as the base had it. Both sides are put in the form the document keeps
 * (a decoded paramless processor has no `params` key, a durable write sets `params: {}`) and compared regardless of key order.
 */
function sameDurableProcessor(base: YeastProcessorInfo | undefined, pending: YeastProcessorInfo | undefined): boolean {
    if (!base || !pending) {
        return base === pending;
    }
    return valuesEqual(createDurableYeastProcessors([base])[0], createDurableYeastProcessors([pending])[0]);
}

function hasSameProcessorIdSequence(
    left: readonly YeastProcessorInfo[],
    right: readonly YeastProcessorInfo[]
): boolean {
    if (left.length !== right.length) {
        return false;
    }
    return left.every((processor, index) => processor.id === right[index]?.id);
}

/** The pending processors replayed over a newly hydrated rack: the edits since `base` win, peers' other entries survive. */
export function rebaseProcessors({
    base,
    pending,
    hydrated,
}: {
    base: readonly YeastProcessorInfo[];
    pending: readonly YeastProcessorInfo[];
    hydrated: readonly YeastProcessorInfo[];
}): YeastProcessorInfo[] {
    const baseById = new Map(base.map((processor) => [processor.id, processor]));
    const pendingById = new Map(pending.map((processor) => [processor.id, processor]));
    const rebasedById = new Map(hydrated.map((processor) => [processor.id, processor]));
    for (const id of new Set([...baseById.keys(), ...pendingById.keys()])) {
        const baseProcessor = baseById.get(id);
        const pendingProcessor = pendingById.get(id);
        if (sameDurableProcessor(baseProcessor, pendingProcessor)) {
            continue;
        }
        if (pendingProcessor) {
            rebasedById.set(id, pendingProcessor);
        } else {
            rebasedById.delete(id);
        }
    }
    if (hasSameProcessorIdSequence(pending, base)) {
        // Same id sequence as the last hydrated base: keep Map insertion
        // order so in-place field edits stay at their hydrated positions
        // and only a newly pending-added entry lands at the end.
        return [...rebasedById.values()];
    }
    // Pending reordered (or changed membership). Rebuild in pending order
    // for ids that still exist, then append hydrated-only ids (remote adds)
    // in their hydrated relative order. Do not sort by id.
    const ordered: YeastProcessorInfo[] = [];
    const placedIds = new Set<string>();
    for (const processor of pending) {
        const rebased = rebasedById.get(processor.id);
        if (!rebased) {
            continue;
        }
        ordered.push(rebased);
        placedIds.add(processor.id);
    }
    for (const [id, processor] of rebasedById) {
        if (placedIds.has(id)) {
            continue;
        }
        ordered.push(processor);
    }
    return ordered;
}

/** The Yeast storage adapter's pending-value rebase: the pending edits replayed over a newly hydrated rack. */
export function rebasePendingYeastState({
    baseValue,
    pendingValue,
    hydratedValue,
}: {
    baseValue: YeastState | null;
    pendingValue: YeastState | null;
    hydratedValue: YeastState;
}): YeastState | null {
    if (!pendingValue) {
        return null;
    }
    return {
        ...pendingValue,
        processors: rebaseProcessors({
            base: baseValue?.processors ?? [],
            pending: pendingValue.processors,
            hydrated: hydratedValue.processors,
        }),
    };
}
