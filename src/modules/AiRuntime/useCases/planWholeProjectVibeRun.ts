import { type getMixRecipeCatalog } from '#/modules/Arrangement/useCases';
import { getAgentMeasurementMetricIds } from '#/modules/AudioAnalysis/useCases';
import { digest } from '#/utils/canonicalDigest';

import { MAX_LLM_ACTIONS_PER_BATCH } from '../models/LlmActionLimits';
import { type PerceptualConstraintReading } from '../models/PerceptualConstraint';
import { type ProjectContext, type ProjectContextSection, type ProjectContextTrack } from '../models/ProjectContext';
import { RECIPE_EXPANSION_MAX_COMMANDS } from '../models/RecipeExpansionLimits';
import { SEMANTIC_COMMAND_LIST_ROLE_FAMILIES, type SemanticCommandListRoleFamily } from '../models/SemanticCommandList';
import {
    type VibeRunBaseline,
    type VibeRunBeatWindow,
    type VibeRunBatch,
    type VibeRunConstraintOmission,
    type VibeRunExcludedTarget,
    type VibeRunExpectedDelta,
    type VibeRunMeasurement,
    type VibeRunPlan,
    type VibeRunSectionScope,
    type VibeRunUnplannedRole,
    type VibeRunVerificationRange,
} from '../models/VibeRunPlan';
import { isSilentVibeRunCell } from '../validators/isSilentVibeRunCell';

import { CANONICAL_ROLE_OPTIONS, resolveRoleFamily } from './canonicalRoleFamilies';
import { countRecipeExpansionCommands } from './countRecipeExpansionCommands';
import { findPlannableTrackExclusion } from './findPlannableTrackExclusion';
import { type MetricGoal } from './metricGoalContractTypes';
import { objectiveMetricProjection } from './objectiveMetricProjection';
import { readPerceptualConstraintGoals } from './perceptualConstraints/readPerceptualConstraintGoals';
import { readBriefProtectedTrackIds } from './readBriefProtectedTrackIds';
import { servesDrumPart } from './servesDrumPart';
import { findVibeRecipeConstraintClash } from './vibeRun/findVibeRecipeConstraintClash';

type MixRecipeCatalog = ReturnType<typeof getMixRecipeCatalog>;
type MixRecipe = MixRecipeCatalog['recipes'][number];
type MixRecipeDescriptor = MixRecipeCatalog['descriptors'][number];

type PlanWholeProjectVibeRunInput = {
    context: Pick<ProjectContext, 'tracks' | 'sections' | 'productionBrief'>;
    /** The characters the request names, resolved to the recipe catalog's descriptors. */
    descriptors: readonly MixRecipeDescriptor[];
    recipes: readonly MixRecipe[];
    /** Baseline measurements, one per `analysis.measure` call already made; none is rendered here. */
    measurements: readonly VibeRunMeasurement[];
    /** The most targets one batch may hold, beside the command cap; unbounded when omitted. */
    maxTargetsPerBatch?: number;
    /** Production scheduling requires each exact range; an inventory pass leaves this absent. */
    requiredRanges?: readonly VibeRunVerificationRange[];
    /** Whole targets the original request explicitly preserves, resolved by its owning reader. */
    protectedTargetIds?: readonly string[];
    /** Structured perceptual constraints to filter conflicting recipes per target. */
    constraintReading?: PerceptualConstraintReading;
};

/** A track the run may touch, with the recipes `recipe.expand` would accept for it and what they expand to. */
type PlannableTarget = {
    id: string;
    recipes: readonly MixRecipe[];
    expectedDeltas: readonly VibeRunExpectedDelta[];
    commandCount: number;
    /** Required ranges the target is silent over; never every one of them. */
    silentRanges: readonly VibeRunVerificationRange[];
};

type SectionBaseline = { status: 'none' } | { status: 'conflict' } | { status: 'found'; baseline: VibeRunBaseline };

function orderSections(sections: readonly ProjectContextSection[]): VibeRunSectionScope[] {
    return sections
        .filter((section) => section.endBeat > section.startBeat)
        .toSorted(
            (left, right) =>
                left.startBeat - right.startBeat || left.endBeat - right.endBeat || left.id.localeCompare(right.id)
        )
        .map(({ id, startBeat, endBeat }) => ({ id, startBeat, endBeat }));
}

/** An edit step retunes exactly one live device of its type; `recipe.expand` refuses any other count. */
function canApplyEditSteps(recipe: MixRecipe, track: ProjectContextTrack): boolean {
    return recipe.steps.every(
        (step) =>
            step.kind !== 'edit' ||
            track.devices.filter((device) => device.type === step.deviceType && !device.bypassed).length === 1
    );
}

function hasMeasurableMetric(recipe: MixRecipe, measurable: ReadonlySet<string>): boolean {
    return recipe.metrics.some((expectation) => measurable.has(expectation.metric));
}

/** The recipes the request's characters name for one role that a single expansion may add to a batch. */
function readRolePlanRecipes(input: PlanWholeProjectVibeRunInput, role: SemanticCommandListRoleFamily): MixRecipe[] {
    const measurable = new Set<string>(getAgentMeasurementMetricIds());
    return input.recipes.filter(
        (recipe) =>
            recipe.descriptor !== null &&
            input.descriptors.includes(recipe.descriptor) &&
            recipe.roles.includes(role) &&
            hasMeasurableMetric(recipe, measurable) &&
            countRecipeExpansionCommands(recipe) <= RECIPE_EXPANSION_MAX_COMMANDS
    );
}

/** Only a metric `analysis.measure` can report is an expectation a later preview can check. */
function readExpectedDeltas(recipes: readonly MixRecipe[]): VibeRunExpectedDelta[] {
    const measurable = new Set<string>(getAgentMeasurementMetricIds());
    const deltas = new Map<string, VibeRunExpectedDelta>();
    for (const recipe of recipes) {
        for (const expectation of recipe.metrics) {
            if (recipe.descriptor === null || !measurable.has(expectation.metric)) {
                continue;
            }
            const delta: VibeRunExpectedDelta = {
                descriptor: recipe.descriptor,
                metric: expectation.metric,
                band: expectation.band ?? null,
                direction: expectation.direction,
            };
            deltas.set(JSON.stringify(delta), delta);
        }
    }
    return [...deltas.values()];
}

/**
 * Fill each batch with targets in order until the next target's expanded commands would pass the
 * cap, or the batch holds the most targets one batch may, so no batch expands to more commands than
 * one batch may carry.
 */
function packWithinCommandCap(
    targets: readonly PlannableTarget[],
    maxTargets: number = Number.POSITIVE_INFINITY
): PlannableTarget[][] {
    const groups: PlannableTarget[][] = [];
    let current: PlannableTarget[] = [];
    let currentCommands = 0;
    for (const target of targets) {
        if (
            current.length > 0 &&
            (currentCommands + target.commandCount > MAX_LLM_ACTIONS_PER_BATCH || current.length >= maxTargets)
        ) {
            groups.push(current);
            current = [];
            currentCommands = 0;
        }
        current.push(target);
        currentCommands += target.commandCount;
    }
    if (current.length > 0) {
        groups.push(current);
    }
    return groups;
}

function windowCoversSection(window: VibeRunMeasurement['range'], section: VibeRunSectionScope): boolean {
    return window.startBeat <= section.startBeat && window.endBeat >= section.endBeat;
}

function windowIsSection(window: VibeRunBeatWindow, section: VibeRunSectionScope): boolean {
    return window.startBeat === section.startBeat && window.endBeat === section.endBeat;
}

/**
 * The one figure that stands for a target in a section: a measurement of exactly the section's
 * window, else a single measurement of a wider window that contains it. A window that stops inside
 * the section says nothing about the rest of it, and two figures competing for the same target and
 * section are a conflict that stands for neither.
 */
function readSectionBaseline(
    measurements: readonly VibeRunMeasurement[],
    targetId: string,
    section: VibeRunSectionScope,
    metrics: ReadonlySet<string>
): SectionBaseline {
    const candidates: VibeRunBaseline[] = [];
    for (const measurement of measurements) {
        if (!windowCoversSection(measurement.range, section)) {
            continue;
        }
        const target = measurement.targets.find((candidate) => candidate.targetId === targetId);
        if (target === undefined) {
            continue;
        }
        const figures = Object.fromEntries(
            Object.entries(target.measurements).filter(([metric]) => metrics.has(metric))
        );
        if (Object.keys(figures).length > 0) {
            const { startBeat, endBeat } = measurement.range;
            candidates.push({ targetId, sectionId: section.id, window: { startBeat, endBeat }, measurements: figures });
        }
    }
    const exact = candidates.filter((candidate) => windowIsSection(candidate.window, section));
    const standing = exact.length > 0 ? exact : candidates;
    const [baseline] = standing;
    if (baseline === undefined) {
        return { status: 'none' };
    }
    if (standing.length > 1) {
        return { status: 'conflict' };
    }
    return { status: 'found', baseline };
}

function readBatchBaselines(
    measurements: readonly VibeRunMeasurement[],
    targets: readonly PlannableTarget[],
    sections: readonly VibeRunSectionScope[]
): Pick<VibeRunBatch, 'baselines' | 'baselineConflicts'> {
    const baselines: VibeRunBaseline[] = [];
    const baselineConflicts: { targetId: string; sectionId: string }[] = [];
    for (const target of targets) {
        const metrics = new Set(target.expectedDeltas.map((delta) => delta.metric));
        for (const section of sections) {
            const result = readSectionBaseline(measurements, target.id, section, metrics);
            if (result.status === 'found') {
                baselines.push(result.baseline);
            } else if (result.status === 'conflict') {
                baselineConflicts.push({ targetId: target.id, sectionId: section.id });
            }
        }
    }
    return { baselines, baselineConflicts };
}

/** The figures each exact-range measurement holds for one target; one candidate is the only one that stands. */
function readExactRangeFigures(
    measurements: readonly VibeRunMeasurement[],
    targetId: string,
    range: VibeRunVerificationRange
): VibeRunMeasurement['targets'][number]['measurements'][] {
    const exact = measurements.filter(
        (measurement) =>
            measurement.range.startBeat === range.startBeat &&
            measurement.range.endBeat === range.endBeat &&
            measurement.range.sectionId === range.sectionId
    );
    const targets = exact.flatMap((measurement) =>
        measurement.targets.filter((candidate) => candidate.targetId === targetId)
    );
    return targets.map((candidate) => candidate.measurements);
}

function readSilentRanges(
    input: PlanWholeProjectVibeRunInput,
    targetId: string,
    expectedDeltas: readonly VibeRunExpectedDelta[]
): VibeRunVerificationRange[] {
    return (input.requiredRanges ?? []).filter((range) =>
        isSilentVibeRunCell(readExactRangeFigures(input.measurements, targetId, range), expectedDeltas)
    );
}

function readRangeRefusals(
    input: PlanWholeProjectVibeRunInput,
    target: VibeRunBatch['targets'][number],
    role: SemanticCommandListRoleFamily,
    range: VibeRunVerificationRange
): VibeRunPlan['coverageRefusals'] {
    const candidates = readExactRangeFigures(input.measurements, target.targetId, range);
    const refusals: VibeRunPlan['coverageRefusals'][number][] = [];
    for (const delta of target.expectedDeltas) {
        const metric = getAgentMeasurementMetricIds().find((metric) => metric === delta.metric);
        if (
            candidates.length !== 1 ||
            metric === undefined ||
            objectiveMetricProjection(metric, candidates[0]?.[delta.metric], delta.band) === null
        ) {
            refusals.push({
                targetId: target.targetId,
                role,
                range,
                metric: delta.metric,
                band: delta.band,
                reason:
                    candidates.length > 1
                        ? 'ambiguous exact-range measurements'
                        : 'missing or unsupported exact-range metric',
            });
        }
    }
    return refusals;
}

function readCoverageRefusals(
    input: PlanWholeProjectVibeRunInput,
    batches: readonly VibeRunBatch[]
): VibeRunPlan['coverageRefusals'] {
    const refusals: VibeRunPlan['coverageRefusals'][number][] = [];
    for (const batch of batches) {
        for (const target of batch.targets) {
            for (const range of input.requiredRanges ?? []) {
                const silent = batch.silentRanges.some(
                    (cell) => cell.targetId === target.targetId && digest(cell.range) === digest(range)
                );
                if (!silent) {
                    refusals.push(...readRangeRefusals(input, target, batch.objective.role, range));
                }
            }
        }
    }
    return refusals;
}

type ClassifyRoleTracksInput = {
    input: PlanWholeProjectVibeRunInput;
    role: SemanticCommandListRoleFamily;
    roleTracks: readonly ProjectContextTrack[];
    rolePlanRecipes: readonly MixRecipe[];
    holds: readonly MetricGoal[];
};

/**
 * Sorts one role's tracks into the targets a batch may carry and those it may not: no applicable
 * recipe, recipes past one batch, or silent over every required range.
 */
function classifyRoleTracks({ input, role, roleTracks, rolePlanRecipes, holds }: ClassifyRoleTracksInput) {
    const plannable: PlannableTarget[] = [];
    const oversizedTargetIds: string[] = [];
    const excludedTargets: VibeRunExcludedTarget[] = [];
    const silentTargets: VibeRunPlan['silentTargets'][number][] = [];
    const constraintOmissions: VibeRunConstraintOmission[] = [];
    for (const track of roleTracks) {
        const canonicalRole = CANONICAL_ROLE_OPTIONS.find((roleOption) => roleOption === track.canonicalRole?.role);
        const applicableRecipes = rolePlanRecipes.filter(
            (recipe) => servesDrumPart(recipe, canonicalRole) && canApplyEditSteps(recipe, track)
        );
        if (applicableRecipes.length === 0) {
            excludedTargets.push({ targetId: track.id, reason: 'no-applicable-recipe' });
            continue;
        }
        const recipes: MixRecipe[] = [];
        for (const recipe of applicableRecipes) {
            let clash: VibeRunConstraintOmission | null = null;
            if (input.constraintReading !== undefined) {
                clash = findVibeRecipeConstraintClash({
                    recipe,
                    targetId: track.id,
                    role,
                    context: input.context,
                    reading: input.constraintReading,
                    holds,
                });
            }
            if (clash !== null) {
                constraintOmissions.push(clash);
            } else {
                recipes.push(recipe);
            }
        }
        if (recipes.length === 0) {
            continue;
        }
        const commandCount = recipes.reduce((total, recipe) => total + countRecipeExpansionCommands(recipe), 0);
        if (commandCount > MAX_LLM_ACTIONS_PER_BATCH) {
            oversizedTargetIds.push(track.id);
            continue;
        }
        const expectedDeltas = readExpectedDeltas(recipes);
        const silentRanges = readSilentRanges(input, track.id, expectedDeltas);
        if (silentRanges.length > 0 && silentRanges.length === input.requiredRanges?.length) {
            excludedTargets.push({ targetId: track.id, reason: 'silent' });
            silentTargets.push({
                targetId: track.id,
                metrics: [...new Set(expectedDeltas.map((delta) => delta.metric))],
            });
            continue;
        }
        plannable.push({ id: track.id, recipes, expectedDeltas, commandCount, silentRanges });
    }
    return { plannable, oversizedTargetIds, excludedTargets, silentTargets, constraintOmissions };
}

function readConstraintHolds(input: PlanWholeProjectVibeRunInput): readonly MetricGoal[] {
    if (input.constraintReading === undefined) {
        return [];
    }
    return readPerceptualConstraintGoals(input.constraintReading, input.context);
}

/**
 * Decompose a whole-project vibe request into an ordered run of bounded batches, from project truth
 * alone. Nothing here hardcodes a section name or an output-group name: a batch's scope is a role
 * family (read through the canonical role table from each track's derived role) and the project's own
 * sections, and what it is expected to move comes from the recipe catalog entries for the requested
 * characters on that role.
 *
 * A track the brief protects, or `recipe.expand` would refuse, is excluded and reported. Role
 * families run in the selector vocabulary's order, which puts sources before the groups that carry
 * them and the master last. A batch is bounded by the commands its recipes expand to over its
 * targets, never by its target count. A family no requested character has a measurable recipe for,
 * and a target whose recipes alone pass the cap, are reported, not planned. A target silent over a
 * required range has no goal there and its batch lists the range; one silent over every required range
 * is excluded as `silent`. Anything short of silence over a range still refuses it. The plan reads baselines
 * the caller already measured; it renders nothing and writes nothing.
 */
export function planWholeProjectVibeRun(input: PlanWholeProjectVibeRunInput): VibeRunPlan {
    const protectedIds = new Set(input.protectedTargetIds);
    for (const targetId of readBriefProtectedTrackIds(input.context)) {
        protectedIds.add(targetId);
    }
    const excludedTargets: VibeRunExcludedTarget[] = [];
    const silentTargets: VibeRunPlan['silentTargets'][number][] = [];
    const tracksByRole = new Map<SemanticCommandListRoleFamily, ProjectContextTrack[]>();
    for (const track of input.context.tracks) {
        const reason = findPlannableTrackExclusion(track, protectedIds);
        const role = resolveRoleFamily(track);
        if (reason !== null) {
            excludedTargets.push({ targetId: track.id, reason });
        } else if (role !== null) {
            const roleTracks = tracksByRole.get(role) ?? [];
            roleTracks.push(track);
            tracksByRole.set(role, roleTracks);
        }
    }

    const sections = orderSections(input.context.sections ?? []);
    const sectionIds = new Set(sections.map((section) => section.id));
    const sectionGoals = (input.context.productionBrief?.sectionGoals ?? [])
        .filter((goal) => sectionIds.has(goal.sectionId))
        .map(({ sectionId, statement }) => ({ sectionId, statement }));

    const holds = readConstraintHolds(input);
    const batches: VibeRunBatch[] = [];
    const unplannedRoles: VibeRunUnplannedRole[] = [];
    const constraintOmissions: VibeRunConstraintOmission[] = [];
    for (const role of SEMANTIC_COMMAND_LIST_ROLE_FAMILIES) {
        const roleTracks = tracksByRole.get(role) ?? [];
        if (roleTracks.length === 0) {
            continue;
        }
        const rolePlanRecipes = readRolePlanRecipes(input, role);
        if (rolePlanRecipes.length === 0) {
            unplannedRoles.push({ role, reason: 'no-expected-deltas', targetIds: roleTracks.map((track) => track.id) });
            continue;
        }
        const classified = classifyRoleTracks({ input, role, roleTracks, rolePlanRecipes, holds });
        excludedTargets.push(...classified.excludedTargets);
        silentTargets.push(...classified.silentTargets);
        constraintOmissions.push(...classified.constraintOmissions);
        if (classified.oversizedTargetIds.length > 0) {
            unplannedRoles.push({ role, reason: 'target-exceeds-batch-cap', targetIds: classified.oversizedTargetIds });
        }
        for (const group of packWithinCommandCap(classified.plannable, input.maxTargetsPerBatch)) {
            const targetIds = group.map((target) => target.id);
            const ordinal = batches.length + 1;
            const { baselines, baselineConflicts } = readBatchBaselines(input.measurements, group, sections);
            const measuredTargetIds = new Set(baselines.map((baseline) => baseline.targetId));
            batches.push({
                id: `vibe-batch-${String(ordinal)}`,
                ordinal,
                objective: {
                    descriptors: [
                        ...new Set(
                            group.flatMap((target) =>
                                target.recipes.flatMap((recipe) =>
                                    recipe.descriptor === null ? [] : [recipe.descriptor]
                                )
                            )
                        ),
                    ],
                    role,
                    sections,
                    sectionGoals,
                },
                targetIds,
                targets: group.map((target) => ({
                    targetId: target.id,
                    recipeIds: target.recipes.map((recipe) => recipe.id),
                    expectedDeltas: target.expectedDeltas,
                    commandCount: target.commandCount,
                })),
                commandCount: group.reduce((total, target) => total + target.commandCount, 0),
                baselines,
                unmeasuredTargetIds: targetIds.filter((targetId) => !measuredTargetIds.has(targetId)),
                baselineConflicts,
                silentRanges: group.flatMap((target) =>
                    target.silentRanges.map((range) => ({ targetId: target.id, range }))
                ),
            });
        }
    }

    const coverageRefusals = readCoverageRefusals(input, batches);
    return {
        schemaVersion: 1,
        briefRevision: input.context.productionBrief?.revision ?? null,
        coverageRefusals,
        batches,
        excludedTargets,
        silentTargets,
        unplannedRoles,
        constraintOmissions,
    };
}
