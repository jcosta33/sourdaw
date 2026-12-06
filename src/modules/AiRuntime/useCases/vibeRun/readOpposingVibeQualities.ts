import { type ScheduledVibeRunBatch, type VibeRunExpectedDelta } from '../../models/VibeRunPlan';

/** Two requested characters whose recipes move one metric band of one target of a role family in opposite directions. */
export type OpposingVibeQuality = {
    raises: string;
    lowers: string;
    role: string;
    metric: string;
    band: string | null;
};

type PlannedBatch = Pick<ScheduledVibeRunBatch, 'objective' | 'targets'>;

type TargetDeltas = { role: string; deltas: VibeRunExpectedDelta[] };

function groupDeltasByRoleTarget(batches: readonly PlannedBatch[]): Map<string, TargetDeltas> {
    const grouped = new Map<string, TargetDeltas>();
    for (const batch of batches) {
        for (const target of batch.targets) {
            const key = JSON.stringify([batch.objective.role, target.targetId]);
            const group = grouped.get(key) ?? { role: batch.objective.role, deltas: [] };
            group.deltas.push(...target.expectedDeltas);
            grouped.set(key, group);
        }
    }
    return grouped;
}

/**
 * Every pair of characters the batches ask to move one metric band of one target up and down,
 * in the order the batches state them. The pooled run refuses only when one target's goals oppose,
 * so characters on different targets of a role never pair. Batches of different readings may be
 * read together: the characters that oppose are the ones no single reading can hold.
 */
export function readOpposingVibeQualities(batches: readonly PlannedBatch[]): OpposingVibeQuality[] {
    const found = new Map<string, OpposingVibeQuality>();
    for (const { role, deltas } of groupDeltasByRoleTarget(batches).values()) {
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
