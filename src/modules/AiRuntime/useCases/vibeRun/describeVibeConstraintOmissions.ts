import { type ProjectContext } from '../../models/ProjectContext';
import { type VibeRunConstraintOmission } from '../../models/VibeRunPlan';

import { readVibeMetricLabel } from './readVibeMetricLabel';

/** Plain-language lines explaining each recipe omitted due to a request constraint. */
export function describeVibeConstraintOmissions(
    omissions: readonly VibeRunConstraintOmission[],
    context: ProjectContext
): string[] {
    return omissions.map((omission) => {
        const targetName =
            context.tracks.find((track) => track.id === omission.targetId)?.name ??
            (omission.targetId === 'master' ? 'Master' : omission.targetId);
        if (omission.reason === 'metric-hold') {
            return `Left out ${omission.descriptor} on ${targetName}: it would move ${readVibeMetricLabel(omission.metric, omission.band)}, which conflicts with "${omission.clause}".`;
        }
        const dimensionLabel = omission.dimension === 'low-frequency-band' ? 'low end' : 'ambience';
        return `Left out ${omission.descriptor} on ${targetName}: it edits the ${dimensionLabel}, which conflicts with "${omission.clause}".`;
    });
}
