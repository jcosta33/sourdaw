import { type TrackState } from '../../repositories/track/getTrackState';
import { collectLiveClipIds } from '../../services/collectLiveClipIds';

import {
    type CombinedStateRestorePlan,
    type LocalStatePair,
    type LocalStateRestorePlan,
} from './combinedStateRestorePlan';
import { readTimeOperationOwnerPlan } from './readTimeOperationOwnerPlan';
import { readTimeOperationPlanObject } from './readTimeOperationPlanObject';
import { type TakeLaneTransitionPlan } from './takeLaneTransitionPlan';
import { timeOperationStateCodec } from './timeOperationStateCodec';
import { validateTakeLaneTransitionPlan } from './validateTakeLaneTransitionPlan';

const COMBINED_PLAN_KEYS = [
    'version',
    'scope',
    'local',
    'automation',
    'midi',
    'timelineMap',
    'clipSatellites',
] as const;
// Plans written before take-lane retirement joined the operation (#4520) carry
// no `takeLanes` key, so it stays optional: absent means the operation retired
// no takes, exactly like a present null.
const COMBINED_PLAN_WITH_TAKE_LANES_KEYS = [...COMBINED_PLAN_KEYS, 'takeLanes'] as const;
const LOCAL_PLAN_KEYS = ['version', 'expected', 'replacement'] as const;
const LOCAL_STATE_PAIR_KEYS = ['trackState', 'markerState'] as const;
function validateLocalStatePair(value: unknown, scope: CombinedStateRestorePlan['scope']): LocalStatePair | null {
    const properties = readTimeOperationPlanObject(value, LOCAL_STATE_PAIR_KEYS);
    if (!properties) {
        return null;
    }

    const trackState = timeOperationStateCodec.decodeTrackState(properties.trackState);
    if (!trackState) {
        return null;
    }

    if (scope === 'selected-range') {
        if (properties.markerState !== null) {
            return null;
        }
    } else if (!timeOperationStateCodec.decodeMarkerState(properties.markerState)) {
        return null;
    }

    return {
        trackState: properties.trackState,
        markerState: properties.markerState,
    };
}

function validateLocalPlan(value: unknown, scope: CombinedStateRestorePlan['scope']): LocalStateRestorePlan | null {
    const properties = readTimeOperationPlanObject(value, LOCAL_PLAN_KEYS);
    if (!properties || properties.version !== 1) {
        return null;
    }

    const expected = validateLocalStatePair(properties.expected, scope);
    const replacement = validateLocalStatePair(properties.replacement, scope);
    if (!expected || !replacement) {
        return null;
    }
    return {
        version: 1,
        expected,
        replacement,
    };
}
function orderedLocalStates(
    local: LocalStateRestorePlan,
    takeLanes: TakeLaneTransitionPlan
): { before: TrackState; after: TrackState } | null {
    const expected = timeOperationStateCodec.decodeTrackState(local.expected.trackState);
    const replacement = timeOperationStateCodec.decodeTrackState(local.replacement.trackState);
    if (!expected || !replacement) {
        return null;
    }
    if (takeLanes.appliedEffect === 'restore') {
        return { before: replacement, after: expected };
    }
    return { before: expected, after: replacement };
}

function takeRetirementsMatchLocalState(local: LocalStateRestorePlan, takeLanes: TakeLaneTransitionPlan): boolean {
    const ordered = orderedLocalStates(local, takeLanes);
    if (!ordered) {
        return false;
    }
    const beforeIds = collectLiveClipIds(ordered.before.tracks);
    const afterIds = collectLiveClipIds(ordered.after.tracks);
    const removedIds = takeLanes.removedClipIds;
    return (
        new Set(removedIds).size === removedIds.length &&
        removedIds.every((id) => beforeIds.has(id) && !afterIds.has(id))
    );
}

function readRestorePlanScope(value: unknown): CombinedStateRestorePlan['scope'] | null {
    if (value === 'global' || value === 'selected-range') {
        return value;
    }
    return null;
}

function readCombinedPlanHeader(value: unknown): {
    properties: Record<string, unknown>;
    scope: CombinedStateRestorePlan['scope'];
} | null {
    const cloned = timeOperationStateCodec.cloneJsonPlan(value);
    const properties =
        readTimeOperationPlanObject(cloned, COMBINED_PLAN_WITH_TAKE_LANES_KEYS) ??
        readTimeOperationPlanObject(cloned, COMBINED_PLAN_KEYS);
    if (!properties || properties.version !== 1) {
        return null;
    }
    const scope = readRestorePlanScope(properties.scope);
    if (!scope) {
        return null;
    }
    return { properties, scope };
}

function readOwnerPlanSlot(value: unknown): { plan: Record<string, unknown> | null } | null {
    if (value === null) {
        return { plan: null };
    }
    const plan = readTimeOperationOwnerPlan(value);
    if (!plan) {
        return null;
    }
    return { plan };
}

function readTakeLanesPlan(
    properties: Record<string, unknown>,
    local: LocalStateRestorePlan
): { takeLanes: TakeLaneTransitionPlan | null } | null {
    const takeLanesValue: unknown = properties.takeLanes ?? null;
    if (takeLanesValue === null) {
        return { takeLanes: null };
    }
    const takeLanes = validateTakeLaneTransitionPlan(takeLanesValue);
    if (!takeLanes || !takeRetirementsMatchLocalState(local, takeLanes)) {
        return null;
    }
    return { takeLanes };
}

function readCombinedPlanUnchecked(value: unknown): CombinedStateRestorePlan | null {
    const header = readCombinedPlanHeader(value);
    if (!header) {
        return null;
    }
    const { properties, scope } = header;
    const local = validateLocalPlan(properties.local, scope);
    if (!local) {
        return null;
    }

    // A selected-range deletion never moves the timeline map: it edits clips on
    // chosen tracks, not project time. It does retire the satellites of the
    // clips it removes, so those two slots may carry a plan.
    if (scope === 'selected-range' && properties.timelineMap !== null) {
        return null;
    }

    const automation = readOwnerPlanSlot(properties.automation);
    const midi = readOwnerPlanSlot(properties.midi);
    const timelineMap = readOwnerPlanSlot(properties.timelineMap);
    const clipSatellites = readOwnerPlanSlot(properties.clipSatellites);
    if (!automation || !midi || !timelineMap || !clipSatellites) {
        return null;
    }
    const takeLanes = readTakeLanesPlan(properties, local);
    if (!takeLanes) {
        return null;
    }

    return {
        version: 1,
        scope,
        local,
        automation: automation.plan,
        midi: midi.plan,
        timelineMap: timelineMap.plan,
        clipSatellites: clipSatellites.plan,
        takeLanes: takeLanes.takeLanes,
    };
}

export function readTimeOperationRestorePlan(value: unknown): CombinedStateRestorePlan | null {
    try {
        return readCombinedPlanUnchecked(value);
    } catch {
        return null;
    }
}
