import { type getMixRecipeCatalog } from '#/modules/Arrangement/useCases';

import { ANALYSIS_MEASURE_MAX_TARGETS } from '../../models/AnalysisMeasureLimits';
import { type PerceptualConstraintReading } from '../../models/PerceptualConstraint';
import { type ProjectContext, type ProjectContextProductionBrief } from '../../models/ProjectContext';
import { planWholeProjectVibeRun } from '../planWholeProjectVibeRun';
import { type CatalogBriefMixIntent } from '../readBriefMixIntent';

import { withBriefTrackRoles } from './withBriefTrackRoles';

type VibeRunCandidateInput = {
    context: ProjectContext;
    brief: ProjectContextProductionBrief;
    descriptors: CatalogBriefMixIntent['requestedDescriptors'];
    constraintReading?: PerceptualConstraintReading;
};

/** The batches the authored recipes would plan for these characters, before anything is measured. */
export function readVibeRunCandidates(
    input: VibeRunCandidateInput,
    catalog: ReturnType<typeof getMixRecipeCatalog>,
    protectedTargetIds: readonly string[]
) {
    const tracks = withBriefTrackRoles(input.context.tracks, input.brief);
    const plannerInput: Omit<Parameters<typeof planWholeProjectVibeRun>[0], 'measurements'> = {
        context: { tracks, sections: input.context.sections, productionBrief: input.brief },
        descriptors: input.descriptors,
        recipes: catalog.recipes.filter((recipe) => recipe.origin === undefined),
        maxTargetsPerBatch: ANALYSIS_MEASURE_MAX_TARGETS,
        protectedTargetIds,
    };
    if (input.constraintReading !== undefined) {
        plannerInput.constraintReading = input.constraintReading;
    }
    return { tracks, plannerInput, plan: planWholeProjectVibeRun({ ...plannerInput, measurements: [] }) };
}
