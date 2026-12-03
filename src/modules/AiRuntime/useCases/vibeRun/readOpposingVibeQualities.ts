import { type ScheduledVibeRunBatch, type VibeRunExpectedDelta } from '../../models/VibeRunPlan';

/** Two requested characters whose recipes move one metric band of one role family in opposite directions. */
export type OpposingVibeQuality = {
    raises: string;
    lowers: string;
    role: string;
    metric: string;
    band: string | null;
};

type PlannedBatch = Pick<ScheduledVibeRunBatch, 'objective' | 'targets'>;

function groupDeltasByRole(batches: readonly PlannedBatch[]): Map<string, VibeRunExpectedDelta[]> {
    const byRole = new Map<string, VibeRunExpectedDelta[]>();
    for (const batch of batches) {
        const deltas = byRole.get(batch.objective.role) ?? [];
        deltas.push(...batch.targets.flatMap((target) => target.expectedDeltas));
        byRole.set(batch.objective.role, deltas);
    }
    return byRole;
}

/**
 * Every pair of characters the batches ask to move one metric band of one role family up and down,
 * in the order the batches state them. Batches of different readings may be read together: the
 * characters that oppose are the ones no single reading can hold.
 */
export function readOpposingVibeQualities(batches: readonly PlannedBatch[]): OpposingVibeQuality[] {
    const found = new Map<string, OpposingVibeQuality>();
    for (const [role, deltas] of groupDeltasByRole(batches)) {
        for (const raise of deltas.filter((delta) => delta.direction === 'increase')) {
            for (const lower of deltas.filter((delta) => delta.direction === 'decrease')) {
                if (
                    raise.descriptor === lower.descriptor ||
                    raise.metric !== lower.metric ||
                    raise.band !== lower.band
                ) {
                    continue;
                }
                const quality = {
                    raises: raise.descriptor,
                    lowers: lower.descriptor,
                    role,
                    metric: raise.metric,
                    band: raise.band,
                };
                found.set(JSON.stringify(quality), quality);
            }
        }
    }
    return [...found.values()];
}
