import { type TakeLaneTransitionPlan } from './takeLaneTransitionPlan';

export type LocalStatePair = {
    trackState: unknown;
    markerState: unknown;
};

export type LocalStateRestorePlan = {
    version: 1;
    expected: LocalStatePair;
    replacement: LocalStatePair;
};

export type CombinedStateRestorePlan = {
    version: 1;
    scope: 'global' | 'selected-range';
    local: LocalStateRestorePlan;
    automation: Record<string, unknown> | null;
    midi: Record<string, unknown> | null;
    timelineMap: Record<string, unknown> | null;
    clipSatellites: Record<string, unknown> | null;
    takeLanes: TakeLaneTransitionPlan | null;
};
