import { getExecutableAppActionEffect } from '#/modules/Command/useCases';
import { type AppAction } from '#/utils/handlerContract';

import { type ExcludingPerceptualConstraint, type PerceptualConstraint } from '../../models/PerceptualConstraint';
import { type ProjectContext } from '../../models/ProjectContext';
import { describeEdit, inScope, readConstraintReach } from '../../transformers/excludedDimensionEdits';

import { readExcludedDimensionActionEdits } from './readExcludedDimensionActionEdits';

/**
 * The first command that edits a dimension a constraint excludes on its scope, as the refusal the
 * user sees, or `null`. It reads the batch before any preview renders it, so a batch that would
 * break a constraint by construction is never measured, shown or approved.
 */
export function findExcludedDimensionEdit(input: {
    constraints: readonly PerceptualConstraint[];
    actions: readonly AppAction[];
    context: ProjectContext;
}): { reason: string } | null {
    // A measured hold takes no dimension away: whatever reaches its scope, the preview shows whether
    // the held metric kept within its tolerance, so only an exclusion refuses an edit here.
    const exclusions = input.constraints.filter(
        (constraint): constraint is ExcludingPerceptualConstraint => constraint.protection.kind === 'exclude-dimension'
    );
    if (exclusions.length === 0) {
        return null;
    }
    const reach = new Map(
        exclusions.map((constraint) => [constraint, readConstraintReach(constraint, input.actions, input.context)])
    );
    for (const [index, action] of input.actions.entries()) {
        const effect = getExecutableAppActionEffect(action.type);
        if (effect === null) {
            continue;
        }
        for (const edit of readExcludedDimensionActionEdits(action, input.actions, input.context, effect)) {
            const constraint = exclusions.find(
                (candidate) =>
                    (edit.dimension === 'unclassified' || candidate.protection.dimension === edit.dimension) &&
                    inScope(reach.get(candidate) ?? null, edit.trackId)
            );
            if (constraint !== undefined) {
                const command = `command ${String(index + 1)} (${action.type} ${edit.detail})`;
                return { reason: describeEdit(constraint, edit, command, input.context) };
            }
        }
    }
    return null;
}
