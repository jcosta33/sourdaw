import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';
import { jsonValuesEqual } from '#/utils/jsonSemanticEquality';

import { type YeastProcessorSnapshot } from '../events/yeastAppActions';
import { ARP_PATTERN_PARAM_PREFIX } from '../models/ArpPattern';
import { yeastStore, type YeastProcessorInfo, type YeastState } from '../stores/yeastStore';

/** Live rack state, or `null` when the store has not hydrated yet. */
export function readYeastRackState(): YeastState | null {
    return yeastStore.value;
}

/** The one live processor, or `undefined` when the rack has not hydrated or the
 *  id is not in it. */
export function findLiveProcessor(processorId: string): YeastProcessorInfo | undefined {
    const state = yeastStore.value;
    return state ? findProcessor(state, processorId) : undefined;
}

export function findProcessor(state: YeastState, processorId: string): YeastProcessorInfo | undefined {
    return state.processors.find((candidate) => candidate.id === processorId);
}

export function processorIndex(state: YeastState, processorId: string): number {
    return state.processors.findIndex((candidate) => candidate.id === processorId);
}

/** The rack's processor-id sequence — the only thing `reorderYeastProcessor`'s
 *  guard compares, so a peer editing a parameter never blocks a reorder undo. */
export function processorOrder(state: YeastState): string[] {
    return state.processors.map((processor) => processor.id);
}

/** Move one id from its current position to `toIndex`, returning a new array. */
export function moveProcessorId(order: readonly string[], processorId: string, toIndex: number): string[] {
    const fromIndex = order.indexOf(processorId);
    if (fromIndex < 0 || toIndex < 0 || toIndex >= order.length) {
        return [...order];
    }
    const next = [...order];
    next.splice(fromIndex, 1);
    next.splice(toIndex, 0, processorId);
    return next;
}

/**
 * Structural equality for the snapshot payloads these handlers guard and
 * restore. Both sides are consistently produced JSON-safe data (store reads and
 * describe-time captures, round-tripped through persisted entries verbatim), so
 * a canonical JSON compare sees a peer's param-level edit that a reference
 * compare would miss.
 */
export function isSameSnapshot(left: unknown, right: unknown): boolean {
    return jsonValuesEqual(left, right);
}

/** Empty processor params are the same durable rack state as an omitted map. */
export function isSameProcessorSnapshot(left: YeastProcessorSnapshot, right: YeastProcessorSnapshot): boolean {
    return jsonValuesEqual({ ...left, params: left.params ?? {} }, { ...right, params: right.params ?? {} });
}

/** The pattern-bearing state an action writes: a `pattern_*` parameter, a whole arp pattern, or neither. */
type PatternWrite = 'none' | 'patternParam' | 'arpPattern';

/**
 * Whether an earlier action of the batch changes rack state that this module's
 * planned-state projections do not replay: a processor added or removed
 * (`processorId` undefined means any processor), or a write to the same arp
 * pattern through the other route (a pattern action before a `pattern_*`
 * parameter, or the reverse). A describe that meets one cannot name the state
 * its guard will find, so it records no inverse.
 */
export function hasUnprojectedRackWrite(
    context: HandlerValidationContext | undefined,
    processorId: string | undefined,
    own: PatternWrite
): boolean {
    if (!context) {
        return false;
    }
    return context.actions
        .slice(0, context.actionIndex)
        .some((action) => isUnprojectedRackWrite(action, processorId, own));
}

function isUnprojectedRackWrite(action: AppAction, processorId: string | undefined, own: PatternWrite): boolean {
    if (action.type === 'addYeastProcessor' || action.type === 'removeYeastProcessor') {
        return processorId === undefined || action.payload.processorId === processorId;
    }
    if (action.type === 'setYeastArpPattern') {
        return own === 'patternParam' && action.payload.processorId === processorId;
    }
    if (action.type === 'setYeastProcessorParam') {
        return (
            own === 'arpPattern' &&
            action.payload.processorId === processorId &&
            action.payload.paramId.startsWith(ARP_PATTERN_PARAM_PREFIX)
        );
    }
    return false;
}
