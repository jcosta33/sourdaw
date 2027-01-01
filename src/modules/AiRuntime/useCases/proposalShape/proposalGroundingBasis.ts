import { type ProposalProtectionFacts } from '../../models/ProposalGroundingBasis';
import { unionPerceptualConstraintReadings } from '../../transformers/unionPerceptualConstraintReadings';
import { unionProtectedObjects } from '../../transformers/unionProtectedObjects';

type ProtectedControl = ProposalProtectionFacts['protectedControls'][number];

/** Unions positive controls per track while retaining every independent whole-object restriction. */
function unionProtectedControls(...groups: ReadonlyArray<readonly ProtectedControl[]>): ProtectedControl[] {
    const byTrack = new Map<string, Set<string>>();
    const complements: ProtectedControl[] = [];
    for (const { trackId, operations, exceptOperations } of groups.flat()) {
        if (exceptOperations !== undefined) {
            complements.push({ trackId, operations: [...operations], exceptOperations: [...exceptOperations] });
            continue;
        }
        const known = byTrack.get(trackId);
        if (known === undefined) {
            byTrack.set(trackId, new Set(operations));
        } else {
            for (const operation of operations) {
                known.add(operation);
            }
        }
    }
    return [
        ...Array.from(byTrack, ([trackId, operations]) => ({ trackId, operations: [...operations] })),
        ...complements,
    ];
}

/** Immutable restrictions outlive any single proposal card across refinements and scheduled slices. */
export function unionProposalProtectionFacts(
    ...groups: readonly (ProposalProtectionFacts | undefined)[]
): ProposalProtectionFacts {
    const present = groups.filter((group): group is ProposalProtectionFacts => group !== undefined);
    const facts: ProposalProtectionFacts = {
        protectedUnchanged: unionProtectedObjects(...present.map((group) => group.protectedUnchanged)),
        protectedControls: unionProtectedControls(...present.map((group) => group.protectedControls)),
    };
    const readings = present.flatMap((group) =>
        group.perceptualConstraints === undefined ? [] : [group.perceptualConstraints]
    );
    if (readings.length > 0) {
        facts.perceptualConstraints = unionPerceptualConstraintReadings(...readings);
    }
    return facts;
}
