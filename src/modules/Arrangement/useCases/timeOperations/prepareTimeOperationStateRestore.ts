import { type CombinedStateRestorePlan } from './combinedStateRestorePlan';
import { prepareClipSatelliteStateRestore } from './prepareClipSatelliteStateRestore';
import { type PreparedHandle } from './preparedHandle';
import { prepareDisappearingClipTakeRetirement } from './prepareDisappearingClipTakeRetirement';
import { type PreparedLocalState } from './preparedLocalState';
import { prepareLocalTimeOperationState } from './prepareLocalTimeOperationState';
import { prepareTakeLaneStateRestore } from './prepareTakeLaneStateRestore';
import { prepareTimeOperationOwner } from './prepareTimeOperationOwner';
import { publishTimeOperationStateHandles } from './publishTimeOperationStateHandles';
import { readTimeOperationRestorePlan } from './readTimeOperationRestorePlan';
import { reverseTimeOperationRestorePlan } from './reverseTimeOperationRestorePlan';
import { takeLaneSourcesAndTakesAreStillPrepared } from './takeLaneSourcesAndTakesAreStillPrepared';
import { timeOperationDependencies, type TimeOperationDependencies } from './timeOperationDependencies';
import { type TransactionPhase } from './transactionPhase';

type PreparedCombinedState = {
    plan: CombinedStateRestorePlan;
    handles: readonly PreparedHandle[];
    hasChanges: boolean;
    preflight: () => boolean;
};

type PreparedOwnerHandles = {
    automation: PreparedHandle | null;
    midi: PreparedHandle | null;
    timelineMap: PreparedHandle | null;
    clipSatellites: PreparedHandle | null;
};

type HandleOrderInput = PreparedOwnerHandles & {
    localHandle: PreparedHandle;
    disappearingTakes: PreparedHandle | null;
    takeLanes: PreparedHandle | null;
};

function prepareOwnerHandles(
    plan: CombinedStateRestorePlan,
    deps: TimeOperationDependencies
): PreparedOwnerHandles | null {
    const automation = prepareTimeOperationOwner('Automation', plan.automation, deps.prepareAutomationTimeStateRestore);
    if (automation === false) {
        return null;
    }
    const midi = prepareTimeOperationOwner('MIDI', plan.midi, deps.prepareMidiTimeStateRestore);
    if (midi === false) {
        return null;
    }
    const timelineMap = prepareTimeOperationOwner('Transport', plan.timelineMap, deps.prepareTimelineMapStateRestore);
    if (timelineMap === false) {
        return null;
    }
    const clipSatellites = prepareTimeOperationOwner(
        'Clip satellites',
        plan.clipSatellites,
        prepareClipSatelliteStateRestore
    );
    if (clipSatellites === false) {
        return null;
    }
    return { automation, midi, timelineMap, clipSatellites };
}

function selectedRangeHandles(input: HandleOrderInput): PreparedHandle[] {
    const handles: PreparedHandle[] = [];
    if (input.midi) {
        handles.push(input.midi);
    }
    if (input.automation) {
        handles.push(input.automation);
    }
    if (input.clipSatellites) {
        handles.push(input.clipSatellites);
    }
    if (input.localHandle.hasChanges) {
        handles.push(input.localHandle);
    }
    return handles;
}

function globalRangeHandles(input: HandleOrderInput): PreparedHandle[] {
    const handles: PreparedHandle[] = [];
    if (input.localHandle.hasChanges) {
        handles.push(input.localHandle);
    }
    if (input.automation) {
        handles.push(input.automation);
    }
    if (input.timelineMap) {
        handles.push(input.timelineMap);
    }
    if (input.midi) {
        handles.push(input.midi);
    }
    if (input.clipSatellites) {
        handles.push(input.clipSatellites);
    }
    return handles;
}

function orderedHandles(scope: CombinedStateRestorePlan['scope'], input: HandleOrderInput): PreparedHandle[] {
    const handles: PreparedHandle[] = [];
    if (input.disappearingTakes) {
        handles.push(input.disappearingTakes);
    }
    if (scope === 'selected-range') {
        handles.push(...selectedRangeHandles(input));
    } else {
        handles.push(...globalRangeHandles(input));
    }
    if (input.takeLanes) {
        handles.push(input.takeLanes);
    }
    return handles;
}

function prepareCombinedStateUnchecked(value: unknown, deps: TimeOperationDependencies): PreparedCombinedState | null {
    const plan = readTimeOperationRestorePlan(value);
    if (!plan) {
        return null;
    }
    const localState = prepareLocalTimeOperationState(plan);
    if (!localState) {
        return null;
    }

    const localHandle = localState.createHandle();
    const owners = prepareOwnerHandles(plan, deps);
    if (!owners) {
        return null;
    }
    // Take lanes join last in both scopes (#4520): the restore direction needs
    // the clips back on their tracks first (a lane whose track is gone, or a
    // take whose clip is gone, has nothing to resolve against and is skipped),
    // and the retire direction is order-independent.
    const takeLanes = plan.takeLanes === null ? null : prepareTakeLaneStateRestore(plan.takeLanes);

    // Snapshots also name disappearing fragments when no take existed at capture.
    // Retire their live facets first: compensation restores them last, once the
    // prior clip geometry is back. Successful replay never sweeps unrelated orphans.
    const disappearingTakes = prepareDisappearingClipTakeRetirement(localState.state, plan.takeLanes);
    const handles = orderedHandles(plan.scope, {
        ...owners,
        localHandle,
        disappearingTakes,
        takeLanes,
    });

    return {
        plan,
        handles,
        hasChanges: handles.length > 0,
        preflight: () => localState.isStillPrepared() && takeLaneSourcesAndTakesAreStillPrepared(plan.takeLanes),
    };
}

function prepareCombinedState(value: unknown, deps: TimeOperationDependencies): PreparedCombinedState | null {
    try {
        return prepareCombinedStateUnchecked(value, deps);
    } catch {
        return null;
    }
}

function rejectedPreparation() {
    return {
        status: 'rejected' as const,
        hasChanges: false,
        apply: () => false,
        revert: () => false,
    };
}

export function prepareTimeOperationStateRestore(plan: unknown) {
    const deps = timeOperationDependencies.read('prepareTimeOperationStateRestore');

    const prepared = prepareCombinedState(plan, deps);
    if (!prepared) {
        return rejectedPreparation();
    }
    const readyState = prepared;
    const readyDeps = deps;

    let phase: TransactionPhase = 'closed';
    if (readyState.hasChanges) {
        phase = 'prepared';
    }

    function apply(): boolean {
        if (phase === 'publishing') {
            return false;
        }
        if (phase !== 'prepared') {
            phase = 'closed';
            return false;
        }

        phase = 'publishing';
        try {
            const published = publishTimeOperationStateHandles(readyState.handles, readyState.preflight);
            if (!published) {
                phase = 'closed';
                return false;
            }
        } catch (error) {
            phase = 'closed';
            throw error;
        }
        phase = 'applied';
        return true;
    }

    function revert(): boolean {
        if (phase === 'publishing') {
            return false;
        }
        if (phase !== 'applied') {
            phase = 'closed';
            return false;
        }

        phase = 'publishing';
        const reversedPlan = reverseTimeOperationRestorePlan(readyState.plan);
        if (!reversedPlan) {
            phase = 'closed';
            return false;
        }
        const reversed = prepareCombinedState(reversedPlan, readyDeps);
        if (!reversed || !reversed.hasChanges) {
            phase = 'closed';
            return false;
        }

        try {
            const published = publishTimeOperationStateHandles(reversed.handles, reversed.preflight);
            if (!published) {
                phase = 'closed';
                return false;
            }
        } catch (error) {
            phase = 'closed';
            throw error;
        }
        phase = 'closed';
        return true;
    }

    return {
        status: 'ready' as const,
        hasChanges: readyState.hasChanges,
        apply,
        revert,
    };
}

export { timeOperationRestorePlan } from './timeOperationRestorePlan';
export { UnrecoveredTimeOperationStateError } from './unrecoveredTimeOperationStateError';
