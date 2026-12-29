import { sameYeastProcessorTopology } from '../models/YeastProcessorProjection';

import type { YeastProcessorProjection, YeastProcessorProjectionItem } from '../models/YeastProcessorProjection';
import type { YeastRuntimeSession } from './yeastRuntimeSession';

type ProjectionState = Pick<
    YeastRuntimeSession,
    'projection' | 'projectionRevision' | 'appliedProjection' | 'appliedProjectionRevision'
>;

export type ProjectionRecord = {
    projection: YeastProcessorProjection;
    revision: number;
};

function cloneProjection(projection: readonly YeastProcessorProjectionItem[]): YeastProcessorProjection {
    return projection.map((processor) => ({
        ...processor,
        params: structuredClone(processor.params),
    }));
}

function processorParamsEqual(currentParams: Record<string, number>, nextParams: Record<string, number>): boolean {
    const currentParamNames = Object.keys(currentParams);
    const nextParamNames = Object.keys(nextParams);
    if (currentParamNames.length !== nextParamNames.length) {
        return false;
    }
    for (const name of currentParamNames) {
        if (currentParams[name] !== nextParams[name]) {
            return false;
        }
    }
    return true;
}

function processorMatches(
    currentProcessor: YeastProcessorProjectionItem,
    nextProcessor: YeastProcessorProjectionItem
): boolean {
    if (
        currentProcessor.id !== nextProcessor.id ||
        currentProcessor.type !== nextProcessor.type ||
        currentProcessor.bypassed !== nextProcessor.bypassed
    ) {
        return false;
    }
    return processorParamsEqual(currentProcessor.params, nextProcessor.params);
}

function projectionsEqual(
    current: readonly YeastProcessorProjectionItem[],
    next: readonly YeastProcessorProjectionItem[]
): boolean {
    if (current.length !== next.length) {
        return false;
    }
    for (let index = 0; index < current.length; index++) {
        const currentProcessor = current[index];
        const nextProcessor = next[index];
        if (!currentProcessor || !nextProcessor) {
            throw new TypeError('Yeast projection contains a missing processor');
        }
        if (!processorMatches(currentProcessor, nextProcessor)) {
            return false;
        }
    }
    return true;
}

function recordProjection(
    session: ProjectionState,
    projection: readonly YeastProcessorProjectionItem[]
): ProjectionRecord {
    if (projectionsEqual(session.projection, projection)) {
        return { projection: session.projection, revision: session.projectionRevision };
    }

    const nextProjection = cloneProjection(projection);
    session.projection = nextProjection;
    session.projectionRevision += 1;
    return { projection: nextProjection, revision: session.projectionRevision };
}

function markProjectionApplied(session: ProjectionState, record: ProjectionRecord): void {
    session.appliedProjectionRevision = record.revision;
    session.appliedProjection = record.projection;
}

function clearAppliedProjection(session: ProjectionState): void {
    session.appliedProjectionRevision = 0;
    session.appliedProjection = null;
}

/**
 * Whether the worker already runs the rack topology `projection` names, by the
 * worker rack's own rule (`MidiRack.topologyMatches`: ids, types, bypass states
 * and order), so a delivery that passes it can at most change parameters and
 * never settles another rack.
 */
function workerHoldsProcessorsOf(
    session: ProjectionState,
    projection: readonly YeastProcessorProjectionItem[]
): boolean {
    const held = session.appliedProjection;
    return held !== null && sameYeastProcessorTopology(held, projection);
}

export { clearAppliedProjection, markProjectionApplied, recordProjection, workerHoldsProcessorsOf };
