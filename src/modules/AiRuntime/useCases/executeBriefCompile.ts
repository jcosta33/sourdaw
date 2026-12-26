import { projectStore } from '#/modules/Project/stores';
import { composeProductionBriefUpdate, describeProductionBriefChange } from '#/modules/Project/useCases';

import { BRIEF_COMPILE_TOOL_NAME } from '../models/AgentToolCatalogNames';
import { type BriefCompileResult } from '../models/BriefCompileResult';
import { type BriefMixAlternative } from '../models/BriefReading';
import { type PerceptualConstraintReading } from '../models/PerceptualConstraint';
import { type ProjectContext, type ProjectContextProductionBrief } from '../models/ProjectContext';
import { type RetainedCommand } from '../models/RetainedCompilation';
import { type ToolCallResult } from '../transformers/toolCallParser';
import { readToolPerceptualConstraintReading } from '../validators/readToolPerceptualConstraintReading';

import { agentRunLifecycle } from './agentRunLifecycle';
import { type CatalogBriefMixAlternative, readBriefMixIntentWithAlternatives } from './readBriefMixAlternatives';
import { type CatalogBriefMixIntent, readBriefMixIntent } from './readBriefMixIntent';
import { prepareVibeRunSchedule } from './vibeRun/prepareVibeRunSchedule';
import { readOpposingBriefAlternatives } from './vibeRun/readOpposingBriefAlternatives';
import { readVibeTrackName } from './vibeRun/readVibeTrackName';

type BriefUpdate = Parameters<typeof composeProductionBriefUpdate>[0]['update'];
type BriefStatement = NonNullable<BriefUpdate['preferences']>[number];

type Parsed = { status: 'parsed'; update: BriefUpdate } | { status: 'invalid'; reason: string };

const UPDATE_KEYS = new Set(['vision', 'references', 'preferences', 'sectionGoals', 'trackRoles']);

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
    return Object.keys(value).every((key) => keys.includes(key));
}

function isText(value: unknown): value is string {
    return typeof value === 'string';
}

/**
 * An absent list is no change; anything else must be an array whose every entry is a record holding
 * only these keys and reads as one entry, or the whole list is refused.
 */
function readEntries<Entry>(
    value: unknown,
    keys: readonly string[],
    read: (entry: Record<string, unknown>) => Entry | null
): Entry[] | null {
    if (value === undefined) {
        return [];
    }
    if (!Array.isArray(value)) {
        return null;
    }
    const entries: Entry[] = [];
    for (const candidate of value) {
        const entry = isRecord(candidate) && hasOnlyKeys(candidate, keys) ? read(candidate) : null;
        if (entry === null) {
            return null;
        }
        entries.push(entry);
    }
    return entries;
}

function readReference(entry: Record<string, unknown>): { label: string } | null {
    if (!isText(entry.label)) {
        return null;
    }
    return { label: entry.label };
}

function readSectionGoal(entry: Record<string, unknown>): { sectionId: string; statement: string } | null {
    if (!isText(entry.sectionId) || !isText(entry.statement)) {
        return null;
    }
    return { sectionId: entry.sectionId, statement: entry.statement };
}

function readTrackRole(entry: Record<string, unknown>): { trackId: string; role: string } | null {
    if (!isText(entry.trackId) || !isText(entry.role)) {
        return null;
    }
    return { trackId: entry.trackId, role: entry.role };
}

function readPreference(entry: Record<string, unknown>): BriefStatement | null {
    const { trackId, sectionId, statement } = withoutNulls(entry);
    if (!isText(statement) || (trackId !== undefined && !isText(trackId))) {
        return null;
    }
    if ((sectionId !== undefined && !isText(sectionId)) || (trackId !== undefined && sectionId !== undefined)) {
        return null;
    }
    if (isText(trackId)) {
        return { scope: { kind: 'track', trackId }, statement };
    }
    if (isText(sectionId)) {
        return { scope: { kind: 'section', sectionId }, statement };
    }
    return { scope: { kind: 'project' }, statement };
}

/** A strict reply states every optional property, as `null` when it means none. */
function withoutNulls(value: Record<string, unknown>): Record<string, unknown> {
    return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== null));
}

function parseBriefUpdate(provided: Record<string, unknown>): Parsed {
    const args = withoutNulls(provided);
    if (Object.keys(args).some((key) => !UPDATE_KEYS.has(key))) {
        return {
            status: 'invalid',
            reason: 'brief.compile takes only vision, references, preferences, sectionGoals and trackRoles.',
        };
    }
    if (args.vision !== undefined && !isText(args.vision)) {
        return { status: 'invalid', reason: 'vision: a vision is one string.' };
    }
    const references = readEntries(args.references, ['label'], readReference);
    if (references === null) {
        return { status: 'invalid', reason: 'references: each reference is an object with one label string.' };
    }
    const preferences = readEntries(args.preferences, ['trackId', 'sectionId', 'statement'], readPreference);
    if (preferences === null) {
        return {
            status: 'invalid',
            reason: 'preferences: each preference states a statement and at most one of trackId or sectionId.',
        };
    }
    const sectionGoals = readEntries(args.sectionGoals, ['sectionId', 'statement'], readSectionGoal);
    if (sectionGoals === null) {
        return { status: 'invalid', reason: 'sectionGoals: each section goal names a sectionId and a statement.' };
    }
    const trackRoles = readEntries(args.trackRoles, ['trackId', 'role'], readTrackRole);
    if (trackRoles === null) {
        return { status: 'invalid', reason: 'trackRoles: each track role names a trackId and a role.' };
    }
    const update: BriefUpdate = { references, preferences, sectionGoals, trackRoles };
    if (isText(args.vision)) {
        update.vision = args.vision;
    }
    return { status: 'parsed', update };
}

type BriefCallPreparation =
    | {
          status: 'parsed';
          mixIntent: CatalogBriefMixIntent;
          alternatives: readonly CatalogBriefMixAlternative[];
          update: BriefUpdate;
          constraints: PerceptualConstraintReading;
      }
    | { status: 'invalid'; reason: string };

function parseBriefCall(call: ToolCallResult): BriefCallPreparation {
    const { mixIntent: providedIntent, constraints: providedConstraints, ...update } = call.arguments;
    const readIntent = readBriefMixIntentWithAlternatives(providedIntent);
    if (readIntent.status === 'invalid') {
        return { status: 'invalid', reason: readIntent.reason };
    }
    const constraints = readToolPerceptualConstraintReading(providedConstraints);
    if (constraints === null) {
        return {
            status: 'invalid',
            reason: 'constraints: provide a valid perceptual constraint reading with constraints and unsupported lists.',
        };
    }
    const parsed = parseBriefUpdate(update);
    if (parsed.status === 'invalid') {
        return parsed;
    }
    return {
        status: 'parsed',
        mixIntent: readIntent.mixIntent,
        alternatives: readIntent.alternatives,
        update: parsed.update,
        constraints,
    };
}

/**
 * The request's own protective clauses, as the perceptual constraint reader resolved them: the
 * application writes these, never provider text, so a hard constraint in the brief always names
 * what the request said and the objects it said it about.
 */
function readRequestHardConstraints(reading: PerceptualConstraintReading): BriefStatement[] {
    return reading.constraints.flatMap((constraint): BriefStatement[] => {
        if (constraint.scope.kind === 'mix') {
            return [{ scope: { kind: 'project' }, statement: constraint.clause }];
        }
        return constraint.scope.trackIds.map((trackId) => ({
            scope: { kind: 'track', trackId },
            statement: constraint.clause,
        }));
    });
}

type ReadingPreparation =
    { status: 'prepared'; alternatives: BriefMixAlternative[] } | { status: 'refused'; reason: string };

type ReadingPreparationInput = {
    alternatives: readonly CatalogBriefMixAlternative[];
    catalogId: string;
    prompt: string;
    context: ProjectContext;
    reading: PerceptualConstraintReading;
    brief: ProjectContextProductionBrief;
    sourceRunId: string | null;
    onUnplannable: 'refuse' | 'omit';
};

type SingleReadingPreparationInput = Omit<ReadingPreparationInput, 'alternatives' | 'sourceRunId'> & {
    alternative: CatalogBriefMixAlternative;
    sourceRunId: string;
    priorReceipts: Parameters<typeof prepareVibeRunSchedule>[0]['priorReceipts'];
};

function refuseReading(alternative: CatalogBriefMixAlternative, why: string): ReadingPreparation {
    return {
        status: 'refused',
        reason: `mixIntent.alternatives: "${alternative.name}" (${alternative.requestedDescriptors.join(', ')}) ${why}; offer readings the project can take.`,
    };
}

function refuseReadingsWithoutLiveRun(): ReadingPreparation {
    return {
        status: 'refused',
        reason: 'mixIntent.alternatives: readings are planned against the run that offers them, and this request has no live run; offer one selection in requestedDescriptors instead.',
    };
}

function resolveUnplannableReading(
    alternative: CatalogBriefMixAlternative,
    prepared: Exclude<ReturnType<typeof prepareVibeRunSchedule>, { status: 'prepared' }>,
    onUnplannable: ReadingPreparationInput['onUnplannable']
): ReadingPreparation {
    if (onUnplannable === 'omit') {
        return { status: 'prepared', alternatives: [] };
    }
    if (prepared.status === 'none') {
        return refuseReading(alternative, "has no authored recipe that plans on this project's tracks");
    }
    return refuseReading(alternative, `cannot be planned on this project: ${prepared.lines.join(' ')}`);
}

function prepareReading(input: SingleReadingPreparationInput): ReadingPreparation {
    const { alternative } = input;
    const mixIntent = readBriefMixIntent({
        catalogId: input.catalogId,
        requestedDescriptors: alternative.requestedDescriptors,
    });
    if (mixIntent === null) {
        return refuseReading(alternative, 'is not a selection from the current catalog');
    }
    const prepared = prepareVibeRunSchedule({
        prompt: input.prompt,
        context: input.context,
        reading: input.reading,
        brief: input.brief,
        mixIntent,
        runId: input.sourceRunId,
        priorReceipts: input.priorReceipts,
    });
    if (prepared.status !== 'prepared') {
        return resolveUnplannableReading(alternative, prepared, input.onUnplannable);
    }
    return {
        status: 'prepared',
        alternatives: [
            {
                ...alternative,
                plan: {
                    batches: prepared.batches,
                    planDigest: prepared.planDigest,
                    trackNames: Object.fromEntries(
                        prepared.batches
                            .flatMap((batch) => batch.targetIds)
                            .map((trackId) => [trackId, readVibeTrackName(input.context, trackId)])
                    ),
                    constraintReading: input.reading,
                },
            },
        ],
    };
}

/**
 * Prepares every reading the way a vibe run begins, before anything is measured, and retains each
 * one's plan. Under `refuse`, the first reading no plan can be prepared for is refused with the
 * stage's own reason; under `omit`, only those readings are left out. An invalid catalog selection
 * always refuses. Preparation is CPU only: it renders nothing, reserves no budget and writes nothing.
 */
function prepareReadings(input: ReadingPreparationInput): ReadingPreparation {
    if (input.alternatives.length === 0) {
        return { status: 'prepared', alternatives: [] };
    }
    const sourceRunId = input.sourceRunId;
    if (sourceRunId === null) {
        return refuseReadingsWithoutLiveRun();
    }
    const run = agentRunLifecycle.get(sourceRunId);
    if (run === null) {
        return refuseReadingsWithoutLiveRun();
    }
    const priorReceipts = run.plan?.applicationToolReceipts ?? [];
    const planned: BriefMixAlternative[] = [];
    for (const alternative of input.alternatives) {
        const prepared = prepareReading({ ...input, alternative, priorReceipts, sourceRunId });
        if (prepared.status === 'refused') {
            return prepared;
        }
        planned.push(...prepared.alternatives);
    }
    return { status: 'prepared', alternatives: planned };
}

/**
 * The readings a request retains: the provider's own, held to all-or-nothing planning, or, for one
 * selection whose characters oppose and so could never run as one batch, the ones the application
 * derives. Derived readings that cannot plan are omitted; when none survives, the original selection
 * remains so the pooled run refuses at its card naming the opposing pair.
 */
function chooseReadings(input: {
    alternatives: readonly CatalogBriefMixAlternative[];
    mixIntent: CatalogBriefMixIntent;
    prompt: string;
    context: ProjectContext;
    reading: PerceptualConstraintReading;
    brief: ProjectContextProductionBrief;
    sourceRunId: string | null;
}): { readings: ReadingPreparation; retainedIntent: CatalogBriefMixIntent } {
    const { alternatives, mixIntent, ...preparation } = input;
    const provided = prepareReadings({
        ...preparation,
        catalogId: mixIntent.catalogId,
        alternatives,
        onUnplannable: 'refuse',
    });
    if (alternatives.length > 0) {
        return { readings: provided, retainedIntent: mixIntent };
    }
    const derived = prepareReadings({
        ...preparation,
        catalogId: mixIntent.catalogId,
        alternatives: readOpposingBriefAlternatives({
            prompt: input.prompt,
            context: input.context,
            brief: input.brief,
            mixIntent,
        }),
        onUnplannable: 'omit',
    });
    if (derived.status === 'prepared' && derived.alternatives.length > 0) {
        return { readings: derived, retainedIntent: { ...mixIntent, requestedDescriptors: [] } };
    }
    return { readings: provided, retainedIntent: mixIntent };
}

/** The lines describing what the composed brief changes, naming tracks and sections as the context does. */
function describeBriefChange(
    before: ProjectContextProductionBrief,
    after: ProjectContextProductionBrief,
    context: ProjectContext
): ReturnType<typeof describeProductionBriefChange> {
    return describeProductionBriefChange({
        before,
        after,
        trackNames: Object.fromEntries(context.tracks.map((track) => [track.id, track.name])),
        sectionNames: Object.fromEntries((context.sections ?? []).map((section) => [section.id, section.name])),
    });
}

/** The one `setProductionBrief` a composed brief is retained as. */
function buildBriefCommand(
    callId: string,
    expectedRevision: number,
    brief: ProjectContextProductionBrief
): RetainedCommand {
    return {
        key: `${callId}:brief`,
        stepId: 'brief',
        operation: 'setProductionBrief',
        arguments: { expectedRevision, brief },
        reason: 'Record the project intent the request describes in the production brief.',
        expectedEffect: `The production brief moves to revision ${String(brief.revision)}.`,
        binding: null,
        dependencyKeys: [],
    };
}

/** A refused `brief.compile`: no command, and a failure receipt naming what the provider can correct. */
function refuseBriefCompile(
    call: { callId: string; turn: number; revision: string },
    refusal: { code: string; reason: string; retryable: boolean }
): BriefCompileResult {
    return {
        commands: null,
        briefChangeLines: null,
        composedBrief: null,
        mixIntent: null,
        receipt: {
            schema: 'sourdaw.application-tool-receipt',
            schemaVersion: 1,
            callId: call.callId,
            toolName: BRIEF_COMPILE_TOOL_NAME,
            turn: call.turn,
            status: 'failure',
            revision: call.revision,
            data: null,
            summary: refusal.reason,
            warnings: [],
            error: { code: refusal.code, safeMessage: refusal.reason, retryable: refusal.retryable },
        },
    };
}

function readBriefRequestRefusal(input: {
    isBriefOffered: boolean;
    isBriefRequested: () => boolean;
}): Parameters<typeof refuseBriefCompile>[1] | null {
    if (!input.isBriefOffered) {
        return {
            code: 'brief-not-requested',
            reason: 'brief.compile is offered only to a chat request; this request cannot write the production brief.',
            retryable: false,
        };
    }
    if (!input.isBriefRequested()) {
        return {
            code: 'brief-not-requested',
            reason: 'brief.compile writes the production brief only for a request whose interpretation selected mode brief.',
            retryable: false,
        };
    }
    return null;
}

/**
 * One `brief.compile` call as the loop sees it. It composes the whole next brief from the live
 * project's brief, the provider's requested additions and the request's own protective clauses, and
 * retains it as one `setProductionBrief` the user confirms alone. It refuses unless the run's
 * interpretation admitted a brief request, and every other refusal names the field a provider can
 * correct.
 */
export function executeBriefCompile(input: {
    call: ToolCallResult;
    callId: string;
    turn: number;
    revision: string;
    prompt: string;
    context: ProjectContext;
    sourceRunId: string | null;
    /**
     * Whether this request was offered the brief at all: only a chat request, or a Prompt Bar chat
     * hand-off, on an all-hosted or all-local chain is.
     */
    isBriefOffered: boolean;
    isBriefRequested: () => boolean;
}): BriefCompileResult {
    const { callId, turn, revision } = input;
    const failure = (code: string, reason: string, retryable: boolean) =>
        refuseBriefCompile({ callId, turn, revision }, { code, reason, retryable });
    const requestRefusal = readBriefRequestRefusal(input);
    if (requestRefusal !== null) {
        return failure(requestRefusal.code, requestRefusal.reason, requestRefusal.retryable);
    }
    const parsed = parseBriefCall(input.call);
    if (parsed.status === 'invalid') {
        return failure('invalid-tool-arguments', parsed.reason, true);
    }
    const { mixIntent, alternatives } = parsed;
    const before = projectStore.value?.productionBrief;
    if (before === undefined || before.revision !== input.context.productionBrief?.revision) {
        return failure('stale-production-brief', 'The production brief changed while this request was planned.', false);
    }
    const constraintReading = parsed.constraints;
    const composed = composeProductionBriefUpdate({
        brief: before,
        update: { ...parsed.update, hardConstraints: readRequestHardConstraints(constraintReading) },
        trackIds: input.context.tracks.map((track) => track.id),
        sectionIds: (input.context.sections ?? []).map((section) => section.id),
        sourceRunId: input.sourceRunId,
        now: Date.now(),
    });
    if (composed.status === 'refused') {
        return failure('invalid-tool-arguments', `${composed.field}: ${composed.reason}`, true);
    }
    const { readings, retainedIntent } = chooseReadings({
        alternatives,
        mixIntent,
        prompt: input.prompt,
        context: input.context,
        reading: constraintReading,
        brief: composed.brief,
        sourceRunId: input.sourceRunId,
    });
    if (readings.status === 'refused') {
        return failure('invalid-tool-arguments', readings.reason, true);
    }
    const changeLines = describeBriefChange(before, composed.brief, input.context);
    if (changeLines === null) {
        return failure('invalid-tool-arguments', 'update: the composed brief could not be described.', false);
    }
    const command = buildBriefCommand(callId, before.revision, composed.brief);
    const result: BriefCompileResult = {
        commands: [command],
        briefChangeLines: changeLines,
        composedBrief: composed.brief,
        mixIntent: retainedIntent,
        constraintReading,
        receipt: {
            schema: 'sourdaw.application-tool-receipt',
            schemaVersion: 1,
            callId,
            toolName: BRIEF_COMPILE_TOOL_NAME,
            turn,
            status: 'success',
            revision,
            data: { schema: 'sourdaw.brief-compile', schemaVersion: 1, changes: changeLines },
            summary: `Composed production brief revision ${String(composed.brief.revision)}; propose this callId alone.`,
            warnings: [],
            error: null,
        },
    };
    if (readings.alternatives.length > 0) {
        result.mixAlternatives = readings.alternatives;
    }
    return result;
}
