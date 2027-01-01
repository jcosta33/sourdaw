import { type CombinedStateRestorePlan } from './combinedStateRestorePlan';
import { reverseTakeLaneTransitionPlan } from './reverseTakeLaneTransitionPlan';
import { reverseTimeOperationOwnerPlan } from './reverseTimeOperationOwnerPlan';
import { timeOperationStateCodec } from './timeOperationStateCodec';

function serializeOwnerPlan(value: Record<string, unknown> | null): unknown {
    if (value === null) {
        return null;
    }
    const cloned = timeOperationStateCodec.cloneJsonPlan(value);
    if (cloned) {
        return cloned;
    }
    const encoded = timeOperationStateCodec.encodeOpaqueJsonPlan(value);
    if (!encoded) {
        return false;
    }
    return encoded;
}

export function reverseTimeOperationRestorePlan(plan: CombinedStateRestorePlan): Record<string, unknown> | null {
    const reversedAutomation = reverseTimeOperationOwnerPlan(plan.automation);
    const reversedMidi = reverseTimeOperationOwnerPlan(plan.midi);
    const reversedTimelineMap = reverseTimeOperationOwnerPlan(plan.timelineMap);
    const reversedClipSatellites = reverseTimeOperationOwnerPlan(plan.clipSatellites);
    if (
        reversedAutomation === false ||
        reversedMidi === false ||
        reversedTimelineMap === false ||
        reversedClipSatellites === false
    ) {
        return null;
    }
    const automation = serializeOwnerPlan(reversedAutomation);
    const midi = serializeOwnerPlan(reversedMidi);
    const timelineMap = serializeOwnerPlan(reversedTimelineMap);
    const clipSatellites = serializeOwnerPlan(reversedClipSatellites);
    if (automation === false || midi === false || timelineMap === false || clipSatellites === false) {
        return null;
    }

    return {
        version: 1,
        scope: plan.scope,
        local: {
            version: 1,
            expected: plan.local.replacement,
            replacement: plan.local.expected,
        },
        automation,
        midi,
        timelineMap,
        clipSatellites,
        // Not an expected/replacement pair, so the owner swap above cannot
        // reverse it: flipping the effect is what makes the reversed plan
        // re-retire the lanes this plan restored.
        takeLanes: plan.takeLanes === null ? null : reverseTakeLaneTransitionPlan(plan.takeLanes),
    };
}
