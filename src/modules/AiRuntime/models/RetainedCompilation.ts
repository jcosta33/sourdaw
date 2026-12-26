import { type AdoptedRecipe } from './AdoptedRecipe';
import { type BriefMixIntent } from './BriefMixIntent';
import { type BriefMixAlternative } from './BriefReading';
import { type MeasuredPreview } from './MeasuredPreview';
import { type MetricRecipeSource } from './MetricGoalAdmission';
import { type PerceptualConstraintReading } from './PerceptualConstraint';
import { type ProjectContextProductionBrief } from './ProjectContext';

export { type AdoptedRecipe } from './AdoptedRecipe';

/**
 * One command an application compiler lowered into the batch: its own key, the emitting step, the
 * catalog operation and arguments, the batch-local binding it mints (or `null`), and the keys of the
 * earlier commands of the same compilation it depends on. The declarative transform compiler
 * produces this shape, and recipe expansion lowers to the same one, so adoption has a single path.
 */
export type RetainedCommand = {
    key: string;
    stepId: string;
    operation: string;
    arguments: Readonly<Record<string, unknown>>;
    reason: string;
    expectedEffect: string;
    binding: string | null;
    dependencyKeys: readonly string[];
};

/** What grounding and materialization read of any compilation a proposal adopts. */
export type RetainedCommandSet = {
    callId: string;
    revision: string;
    commands: readonly RetainedCommand[];
};

/**
 * What a preview of several retained recipes adds to its whole-batch measurement. It also measures
 * each shorter cumulative prefix of its batch, in step order, because admission reads every step's
 * goals between that step's own prefixes; and it names the recipes it holds in batch order, where a
 * one-recipe preview carries its recipe in `measuredPreview.recipeSource`.
 */
export type CumulativePreview = {
    prefixPreviews: readonly MeasuredPreview[];
    adoptedRecipes: readonly AdoptedRecipe[];
};

/**
 * What a successful application compiler call leaves behind for a later `command.batch.propose` to
 * adopt by call id through `compiledCallIds`. A transform document, a recipe expansion and a
 * measured preview all lower to ordinary catalog commands the application emitted, so one reference
 * list names any of them and the kind only says which compiler's revision and provenance the entry
 * carries. A measured preview's commands are the semantic list the application compiled, grounded
 * and rendered in isolation; its provenance is the measurement itself.
 */
export type RetainedCompilation = RetainedCommandSet &
    (
        | { kind: 'transform' }
        | { kind: 'recipe'; recipe: AdoptedRecipe; metricRecipe?: MetricRecipeSource }
        | { kind: 'preview'; measuredPreview: MeasuredPreview; cumulative?: CumulativePreview }
        /**
         * The one `setProductionBrief` the application composed from the request, and the lines that
         * describe its change. It is confirmed alone and never grounded with other commands. `brief` is
         * the whole next brief that command writes, which the vibe-run planner reads before Confirm.
         */
        | {
              kind: 'brief';
              changeLines: readonly string[];
              brief: ProjectContextProductionBrief;
              mixIntent: BriefMixIntent;
              /** The named readings an ambiguous request admits; absent when the request has one reading. */
              mixAlternatives?: readonly BriefMixAlternative[];
              /** The validated structured perceptual constraints submitted with `brief.compile`. */
              constraintReading?: PerceptualConstraintReading;
          }
    );
