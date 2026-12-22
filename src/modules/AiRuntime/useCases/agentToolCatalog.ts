import { getMixRecipeCatalog } from '#/modules/Arrangement/useCases';
import { getAgentMeasurementMetricIds } from '#/modules/AudioAnalysis/useCases';
import { getDeclarativeTransformDocumentSchema } from '#/modules/Command/useCases';
import {
    getCanonicalTrackRoleOptions,
    getProductionBriefUpdateLimits,
    getProjectProtocolContracts,
    getSemanticProjectQueryFiltersSchema,
} from '#/modules/Project/useCases';
import { MIDI_TRANSFORM_MAX_NOTES } from '#/utils/midiNoteBatchLimits';

import {
    AGENT_CAPABILITIES_TOOL_NAME,
    AGENT_CATALOG_CATEGORIES,
    AGENT_CATALOG_DISCOVERY_TOOL_NAME,
    AGENT_COMMAND_INDEX_SEARCH_TOOL_NAME,
    AGENT_DEVICE_MANIFEST_TOOL_NAME,
    ANALYSIS_COMPARE_REFERENCE_TOOL_NAME,
    ANALYSIS_DETECT_TRANSIENTS_TOOL_NAME,
    ANALYSIS_MEASURE_TOOL_NAME,
    ANALYSIS_REQUEST_TOOL_NAME,
    ANSWER_RESPOND_TOOL_NAME,
    BRIEF_COMPILE_TOOL_NAME,
    COMMAND_BATCH_DECLINE_TOOL_NAME,
    COMMAND_BATCH_PROPOSAL_TOOL_NAME,
    COMMAND_HISTORY_TOOL_NAME,
    MAX_DISCOVERED_COMMAND_SCHEMAS,
    PROJECT_DISCOVERY_TOOL_NAME,
    PROJECT_QUERY_TOOL_NAME,
    PROJECT_RESOLVE_TOOL_NAME,
    RECIPE_DISCOVERY_TOOL_NAME,
    RECIPE_EXPANSION_TOOL_NAME,
    RENDER_REQUEST_TOOL_NAME,
    TRANSFORM_COMPILE_TOOL_NAME,
} from '../models/AgentToolCatalogNames';
import {
    ANALYSIS_COMPARE_REFERENCE_MAX_TARGETS,
    ANALYSIS_MEASURE_MAX_ID_LENGTH,
    ANALYSIS_MEASURE_MAX_PREVIEW_RECIPES,
    ANALYSIS_MEASURE_MAX_TARGETS,
} from '../models/AnalysisMeasureLimits';
import {
    COMMAND_BATCH_DECLINE_KINDS,
    COMMAND_BATCH_DECLINE_MAX_QUESTION_LENGTH,
    COMMAND_BATCH_DECLINE_MAX_QUESTIONS,
    COMMAND_BATCH_DECLINE_MAX_REASON_LENGTH,
} from '../models/CommandBatchDecline';
import { DEVICE_MANIFEST_PARAMETER_PAGE_LIMIT } from '../models/DeviceManifestPageLimits';
import { MAX_LLM_ACTIONS_PER_BATCH } from '../models/LlmActionLimits';
import {
    RECIPE_EXPANSION_MAX_IDENTIFIER_LENGTH,
    RECIPE_EXPANSION_MAX_STEP_INDEX,
    RECIPE_EXPANSION_MAX_TARGET_ID_LENGTH,
    RECIPE_EXPANSION_MAX_VALUES,
} from '../models/RecipeExpansionLimits';
import { SEMANTIC_COMMAND_LIST_V1_JSON_SCHEMA } from '../models/SemanticCommandList';
import { PROPOSAL_REFINES_MAX_LENGTH } from '../models/ThreadContext';
import { type ToolSchema } from '../models/ToolDefinitions';

import { createCanonicalAnswerRespondParameters } from './createCanonicalAnswerRespondParameters';
import { getBriefMixIntentSchema } from './getBriefMixIntentSchema';

export {
    AGENT_CAPABILITIES_TOOL_NAME,
    AGENT_CATALOG_DISCOVERY_TOOL_NAME,
    AGENT_COMMAND_INDEX_SEARCH_TOOL_NAME,
    AGENT_DEVICE_MANIFEST_TOOL_NAME,
    ANALYSIS_COMPARE_REFERENCE_TOOL_NAME,
    ANALYSIS_DETECT_TRANSIENTS_TOOL_NAME,
    ANALYSIS_MEASURE_TOOL_NAME,
    ANALYSIS_REQUEST_TOOL_NAME,
    ANSWER_RESPOND_TOOL_NAME,
    BRIEF_COMPILE_TOOL_NAME,
    COMMAND_BATCH_DECLINE_TOOL_NAME,
    COMMAND_BATCH_PROPOSAL_TOOL_NAME,
    COMMAND_HISTORY_TOOL_NAME,
    MANDATORY_PLANNING_TOOL_NAMES,
    PROJECT_DISCOVERY_TOOL_NAME,
    PROJECT_QUERY_TOOL_NAME,
    PROJECT_RESOLVE_TOOL_NAME,
    RECIPE_DISCOVERY_TOOL_NAME,
    RECIPE_EXPANSION_TOOL_NAME,
    RENDER_REQUEST_TOOL_NAME,
    TRANSFORM_COMPILE_TOOL_NAME,
} from '../models/AgentToolCatalogNames';

export const AGENT_CATALOG_CURSOR_MAX_LENGTH = 2048;
export const AGENT_CATALOG_CURSOR_PATTERN = '^[A-Za-z0-9_-]+$';
export const AGENT_CATALOG_CURSOR_JSON_SCHEMA = {
    type: 'string',
    minLength: 1,
    maxLength: AGENT_CATALOG_CURSOR_MAX_LENGTH,
    pattern: AGENT_CATALOG_CURSOR_PATTERN,
} as const;

const PLAN_BEAT_RANGE_SCHEMA = {
    type: 'object',
    properties: { startBeat: { type: 'number', minimum: 0 }, endBeat: { type: 'number', minimum: 0 } },
    required: ['startBeat', 'endBeat'],
    additionalProperties: false,
} as const;

function tool(
    name: string,
    description: string,
    properties: Record<string, unknown>,
    required: string[] = []
): ToolSchema {
    return {
        type: 'function',
        function: {
            name,
            description,
            parameters: { type: 'object', properties, required, additionalProperties: false },
        },
    };
}

function getProjectQuerySchema(): ToolSchema {
    const queryTypes = getProjectProtocolContracts().query.operations.map((operation) => operation.name);
    return tool(
        PROJECT_QUERY_TOOL_NAME,
        'Read bounded, revision-bearing project facts. For musical-content, filters must name one MIDI clip by stableId and a nonempty timeline range by startBeat and endBeat. Follow nextCursor with the same filters until null. Notes are stored-score evidence with separate projected timing and expression rows, not rendered audio. Query calls must be returned alone; use their receipts in a later planning turn.',
        {
            type: { type: 'string', enum: queryTypes },
            filters: getSemanticProjectQueryFiltersSchema(),
            page: {
                type: 'object',
                properties: {
                    limit: { type: 'integer', minimum: 1, maximum: 50 },
                    cursor: { type: 'string', maxLength: 256 },
                },
                additionalProperties: false,
            },
            sinceRevision: { type: 'string', maxLength: 65_536 },
        },
        ['type']
    );
}

function getProjectDiscoverySchema(): ToolSchema {
    const domains = getProjectProtocolContracts().discovery.operations.map((operation) => operation.name);
    return tool(
        PROJECT_DISCOVERY_TOOL_NAME,
        'Discover the devices, presets, samples, assets, capabilities and groove templates their owners publish, as one bounded revision-bearing page.',
        {
            domain: { type: 'string', enum: domains },
            filters: {
                type: 'object',
                properties: {
                    text: { type: 'string', minLength: 1, maxLength: 256 },
                    stableId: { type: 'string', minLength: 1, maxLength: 256 },
                    kind: { type: 'string', minLength: 1, maxLength: 256 },
                },
                additionalProperties: false,
            },
            page: {
                type: 'object',
                properties: {
                    limit: { type: 'integer', minimum: 1, maximum: 50 },
                    cursor: { type: 'string', maxLength: 256 },
                },
                additionalProperties: false,
            },
        },
        ['domain']
    );
}

function getCatalogDiscoverySchema(): ToolSchema {
    const page = {
        type: 'object',
        properties: {
            limit: { type: 'integer', minimum: 1, maximum: MAX_DISCOVERED_COMMAND_SCHEMAS },
            cursor: { ...AGENT_CATALOG_CURSOR_JSON_SCHEMA },
        },
        additionalProperties: false,
    };
    return tool(
        AGENT_CATALOG_DISCOVERY_TOOL_NAME,
        'Read only named schemas. For drum timing or clip onsets, request analysis.detectTransients in category analysis.',
        {
            category: { type: 'string', enum: AGENT_CATALOG_CATEGORIES },
            names: {
                type: 'array',
                minItems: 1,
                maxItems: MAX_DISCOVERED_COMMAND_SCHEMAS,
                items: { type: 'string', minLength: 1, maxLength: 128 },
            },
            page,
        },
        ['category', 'names']
    );
}

function getCommandIndexSearchSchema(): ToolSchema {
    return tool(
        AGENT_COMMAND_INDEX_SEARCH_TOOL_NAME,
        'Search the compact command index by high-level intent before requesting exact command schemas by canonical names.',
        {
            intent: { type: 'string', minLength: 1, maxLength: 512 },
            page: {
                type: 'object',
                properties: {
                    limit: { type: 'integer', minimum: 1, maximum: MAX_DISCOVERED_COMMAND_SCHEMAS },
                    cursor: { ...AGENT_CATALOG_CURSOR_JSON_SCHEMA },
                },
                additionalProperties: false,
            },
        },
        ['intent']
    );
}

function getRecipeDiscoverySchema(): ToolSchema {
    const roles = getMixRecipeCatalog().roles;
    return tool(
        RECIPE_DISCOVERY_TOOL_NAME,
        "Find mixing recipes for perceptual descriptors (for example warm, brighter, less muddy). Name the target track or bus to filter by its role and existing device chain, or pass role directly; results carry parameter ranges and metric expectations, and final values are chosen inside each range. A candidate with an origin is a factory chain preset: its descriptor (null when its tags name none) and roles are the preset author's tags, and each range is the single value the preset stores. With no terms it lists factory presets.",
        {
            descriptors: {
                type: 'array',
                minItems: 1,
                maxItems: 4,
                items: { type: 'string', minLength: 1, maxLength: 48 },
            },
            presetTerms: {
                type: 'array',
                minItems: 1,
                maxItems: 4,
                items: { type: 'string', minLength: 1, maxLength: 48 },
                description: 'Factory preset name or tag words.',
            },
            targetId: { type: 'string', minLength: 1, maxLength: 256 },
            role: { type: 'string', enum: [...roles] },
            limit: { type: 'integer', minimum: 1, maximum: 8 },
        },
        []
    );
}

function getRecipeExpansionSchema(): ToolSchema {
    const roles = getMixRecipeCatalog().roles;
    return tool(
        RECIPE_EXPANSION_TOOL_NAME,
        "Expand one recipe found by recipe.discover against one track into the ordinary device commands the application builds for you: an addDevice for each insert step and a setDeviceParameter for each authored parameter, in the recipe's order. This is a preview: it does not mutate the project. Use the returned callId in command.batch.propose compiledCallIds to adopt its exact commands; the application grounds and validates them like any command you write. Each parameter takes the middle of its range unless values names it, and a supplied value must lie inside that parameter's range.",
        {
            recipeId: { type: 'string', minLength: 1, maxLength: RECIPE_EXPANSION_MAX_IDENTIFIER_LENGTH },
            targetId: { type: 'string', minLength: 1, maxLength: RECIPE_EXPANSION_MAX_TARGET_ID_LENGTH },
            role: { type: 'string', enum: [...roles] },
            values: {
                type: 'array',
                maxItems: RECIPE_EXPANSION_MAX_VALUES,
                items: {
                    type: 'object',
                    properties: {
                        step: {
                            type: 'integer',
                            minimum: 0,
                            maximum: RECIPE_EXPANSION_MAX_STEP_INDEX,
                            description: "Zero-based position of the step in the recipe's steps list.",
                        },
                        paramId: { type: 'string', minLength: 1, maxLength: RECIPE_EXPANSION_MAX_IDENTIFIER_LENGTH },
                        value: { type: 'number', description: "Value in the parameter's native unit." },
                    },
                    required: ['step', 'paramId', 'value'],
                    additionalProperties: false,
                },
            },
        },
        ['recipeId', 'targetId']
    );
}

/** The scope, range and metrics a project measurement reads, which `analysis.measure` and `analysis.compareReference` share. */
function getProjectMeasurementProperties(maxTargets: number) {
    const metricIds = getAgentMeasurementMetricIds();
    const boundedId = { type: 'string', minLength: 1, maxLength: ANALYSIS_MEASURE_MAX_ID_LENGTH };
    return {
        scope: {
            type: 'object',
            properties: {
                kind: { type: 'string', enum: ['master', 'project', 'tracks', 'buses'] },
                ids: {
                    type: 'array',
                    minItems: 1,
                    maxItems: maxTargets,
                    items: { ...boundedId },
                },
            },
            required: ['kind'],
            additionalProperties: false,
        },
        range: {
            type: 'object',
            properties: {
                sectionId: { ...boundedId },
                startBeat: { type: 'number', minimum: 0 },
                endBeat: { type: 'number', minimum: 0 },
            },
            additionalProperties: false,
        },
        metrics: {
            type: 'array',
            minItems: 1,
            maxItems: metricIds.length,
            items: { type: 'string', enum: [...metricIds] },
        },
    };
}

function getAnalysisMeasureSchema(): ToolSchema {
    return tool(
        ANALYSIS_MEASURE_TOOL_NAME,
        `Measure loudness, peak, dynamics, spectral, stereo and transient figures at the current revision; never audio. Scope master/project applies mute/solo; up to ${String(ANALYSIS_MEASURE_MAX_TARGETS)} tracks/buses render isolated with inserts/send returns, without solo. Range: sectionId or startBeat/endBeat. Project takes no proposal, recipeCallId or recipeCallIds. Preview takes exactly one: recipeCallId from a successful earlier-turn recipe.expand receipt in this run, recipeCallIds listing several such receipts (one per target of a multi-target change) to measure as one cumulative batch, or proposal in command.batch.propose list form. Validate and preview exact commands without project changes; return baseline, preview and deltas over that scope/range. Adopt via this callId in command.batch.propose compiledCallIds.`,
        {
            subject: { type: 'string', enum: ['project', 'preview'] },
            proposal: SEMANTIC_COMMAND_LIST_V1_JSON_SCHEMA,
            recipeCallId: { type: 'string', minLength: 1, maxLength: ANALYSIS_MEASURE_MAX_ID_LENGTH },
            recipeCallIds: {
                type: 'array',
                minItems: 1,
                maxItems: ANALYSIS_MEASURE_MAX_PREVIEW_RECIPES,
                uniqueItems: true,
                items: { type: 'string', minLength: 1, maxLength: ANALYSIS_MEASURE_MAX_ID_LENGTH },
            },
            ...getProjectMeasurementProperties(ANALYSIS_MEASURE_MAX_TARGETS),
        },
        ['scope', 'range']
    );
}

function getTransientOnsetReadSchema(): ToolSchema {
    return tool(
        ANALYSIS_DETECT_TRANSIENTS_TOOL_NAME,
        'Read whole-source transient onsets for one audio clip without creating markers or changing the project. Returns at most 64 source-buffer onset times in seconds with confidence per page, never audio. Continue with the returned cursor and the same clipId and sensitivity.',
        {
            clipId: { type: 'string', minLength: 1, maxLength: 256 },
            sensitivity: { type: 'number', minimum: 0, maximum: 1 },
            cursor: { type: 'string', minLength: 1, maxLength: 128 },
        },
        ['clipId']
    );
}

function getAnalysisCompareReferenceSchema(): ToolSchema {
    return tool(
        ANALYSIS_COMPARE_REFERENCE_TOOL_NAME,
        `Compare the project to the reference the user loaded for comparison. Takes the scope and range analysis.measure takes, with up to ${String(ANALYSIS_COMPARE_REFERENCE_MAX_TARGETS)} tracks/buses. The application measured the reference locally over its whole duration, renders the project scope at the current project revision, and returns the reference's figures, the project's figures for each target, and per-metric deltas that read reference minus project: a positive loudness delta means the reference is louder than the project. A per-band figure has no delta. Only figures are returned, never the reference file or any audio; the reference is named by an opaque identifier. Fails with no-reference-loaded while the user has loaded none. Counts against the one measurement allowed per turn, alongside analysis.measure.`,
        getProjectMeasurementProperties(ANALYSIS_COMPARE_REFERENCE_MAX_TARGETS),
        ['scope', 'range']
    );
}

export function getAgentToolCatalogSchemas(): readonly ToolSchema[] {
    return [
        getProjectQuerySchema(),
        getProjectDiscoverySchema(),
        tool(
            PROJECT_RESOLVE_TOOL_NAME,
            'Resolve one stable project identity through bounded, revision-bearing application evidence.',
            {
                stableId: { type: 'string', minLength: 1, maxLength: 256 },
            },
            ['stableId']
        ),
        tool(
            AGENT_CAPABILITIES_TOOL_NAME,
            'Read application-owned capability availability and lifecycle authority.',
            {}
        ),
        getCatalogDiscoverySchema(),
        getCommandIndexSearchSchema(),
        tool(
            TRANSFORM_COMPILE_TOOL_NAME,
            'Compile a bounded declarative edit against the captured project snapshot. This is a preview: it does not mutate the project. Use the returned callId in command.batch.propose compiledCallIds to select its exact expanded commands.',
            { document: getDeclarativeTransformDocumentSchema() },
            ['document']
        ),
        tool(
            AGENT_DEVICE_MANIFEST_TOOL_NAME,
            `Read the bounded versioned factory manifest for built-in and scanned devices; read evidence, not plugin-state authority. No arguments lists the device types as { id, name }. A full receipt can exceed the per-call budget (tool-receipt-too-large); then request that type alone. page: { index: true } returns the compact parameter index ({ id, name } each) in one call; parameterIds (up to ${String(
                DEVICE_MANIFEST_PARAMETER_PAGE_LIMIT
            )} ids) reads just those parameters with bounds and legal sets. Windows: page: { cursor, limit }, follow nextCursor until null.`,
            {
                types: {
                    type: 'array',
                    minItems: 1,
                    maxItems: 8,
                    items: { type: 'string', minLength: 1, maxLength: 256 },
                },
                parameterIds: {
                    type: 'array',
                    minItems: 1,
                    maxItems: DEVICE_MANIFEST_PARAMETER_PAGE_LIMIT,
                    uniqueItems: true,
                    items: { type: 'string', minLength: 1, maxLength: 256 },
                },
                page: {
                    type: 'object',
                    properties: {
                        limit: { type: 'integer', minimum: 1, maximum: DEVICE_MANIFEST_PARAMETER_PAGE_LIMIT },
                        cursor: { ...AGENT_CATALOG_CURSOR_JSON_SCHEMA },
                        index: { type: 'boolean', enum: [true] },
                    },
                    additionalProperties: false,
                },
            }
        ),
        tool(
            COMMAND_BATCH_PROPOSAL_TOOL_NAME,
            `Propose one ordered command batch. The application validates and grounds each discovered command before preview or approval; this tool cannot commit. A discovered MIDI transform is a list item like any other: it names a clip and a seed, and the application expands it into the addNotes commands that carry its notes, up to ${String(MIDI_TRANSFORM_MAX_NOTES)} notes in total.`,
            {
                commands: {
                    type: 'array',
                    minItems: 0,
                    maxItems: MAX_LLM_ACTIONS_PER_BATCH,
                    items: {
                        type: 'object',
                        properties: {
                            name: { type: 'string', maxLength: 128 },
                            arguments: { type: 'object' },
                        },
                        required: ['name', 'arguments'],
                        additionalProperties: false,
                    },
                },
                list: SEMANTIC_COMMAND_LIST_V1_JSON_SCHEMA,
                compiledCallIds: {
                    type: 'array',
                    maxItems: MAX_LLM_ACTIONS_PER_BATCH,
                    uniqueItems: true,
                    items: { type: 'string', minLength: 1, maxLength: 256 },
                },
                refines: {
                    type: 'string',
                    minLength: 1,
                    maxLength: PROPOSAL_REFINES_MAX_LENGTH,
                    description:
                        'Only when this request refines the pending proposal in thread_context: the confirmation id that pending proposal carries. This batch then replaces it whole, so it holds every pending command with only the requested change. Omit for any other request.',
                },
                plan: {
                    type: 'object',
                    properties: {
                        semantic: {
                            type: 'object',
                            properties: {
                                classification: { type: 'string', enum: ['simple', 'complex'] },
                                uncertainty: {
                                    type: 'array',
                                    maxItems: 32,
                                    items: { type: 'string' },
                                    description:
                                        'ambiguous-target (which object), exploratory-outcome (matter of taste), conflicted-constraints (requests clash), capability-mismatch (no exact command).',
                                },
                            },
                            required: ['classification', 'uncertainty'],
                            additionalProperties: false,
                        },
                        objective: { type: 'string', minLength: 1, maxLength: 512 },
                        constraints: { type: 'array', maxItems: 32, items: { type: 'string', maxLength: 512 } },
                        scope: {
                            type: 'object',
                            properties: {
                                targetIds: { type: 'array', maxItems: 128, items: { type: 'string', maxLength: 512 } },
                                targetRanges: {
                                    type: 'array',
                                    maxItems: 128,
                                    items: PLAN_BEAT_RANGE_SCHEMA,
                                    description:
                                        'Beats as the commands state them; one beat has equal start and end. May be omitted.',
                                },
                                protectedTargetIds: {
                                    type: 'array',
                                    maxItems: 128,
                                    items: { type: 'string', maxLength: 512 },
                                },
                                protectedRanges: {
                                    type: 'array',
                                    maxItems: 128,
                                    items: PLAN_BEAT_RANGE_SCHEMA,
                                    description: 'Beats the user asked to keep unchanged, else empty.',
                                },
                            },
                            required: ['targetIds', 'protectedTargetIds', 'protectedRanges'],
                            additionalProperties: false,
                        },
                        capabilityIds: { type: 'array', maxItems: 32, items: { type: 'string', maxLength: 512 } },
                        assetIds: { type: 'array', maxItems: 32, items: { type: 'string', maxLength: 512 } },
                        alternatives: {
                            type: 'array',
                            maxItems: 32,
                            items: {
                                type: 'object',
                                properties: {
                                    id: { type: 'string', minLength: 1, maxLength: 128 },
                                    label: { type: 'string', minLength: 1, maxLength: 512 },
                                    changesAuthority: {
                                        type: 'boolean',
                                        description: 'True if it changes what may be edited or the outcome.',
                                    },
                                },
                                required: ['id', 'label', 'changesAuthority'],
                                additionalProperties: false,
                            },
                        },
                        validationStrategy: { type: 'array', maxItems: 32, items: { type: 'string', maxLength: 512 } },
                        stoppingConditions: { type: 'array', maxItems: 32, items: { type: 'string', maxLength: 512 } },
                    },
                    required: [
                        'semantic',
                        'objective',
                        'constraints',
                        'scope',
                        'capabilityIds',
                        'assetIds',
                        'alternatives',
                        'validationStrategy',
                        'stoppingConditions',
                    ],
                    additionalProperties: false,
                },
            },
            []
        ),
        tool(
            COMMAND_BATCH_DECLINE_TOOL_NAME,
            `Decline to propose a batch, and say why. Use kind "clarify" only when the request is ambiguous about authority, target, or scope and that ambiguity cannot be resolved from project evidence; supply the concrete questions that would resolve it. Use kind "unsupported" only after ${AGENT_COMMAND_INDEX_SEARCH_TOOL_NAME} found no command for the required capability. Return this call alone in its turn.`,
            {
                kind: { type: 'string', enum: [...COMMAND_BATCH_DECLINE_KINDS] },
                reason: { type: 'string', minLength: 1, maxLength: COMMAND_BATCH_DECLINE_MAX_REASON_LENGTH },
                questions: {
                    type: 'array',
                    maxItems: COMMAND_BATCH_DECLINE_MAX_QUESTIONS,
                    items: { type: 'string', minLength: 1, maxLength: COMMAND_BATCH_DECLINE_MAX_QUESTION_LENGTH },
                },
            },
            ['kind', 'reason', 'questions']
        ),
        {
            type: 'function',
            function: {
                name: ANSWER_RESPOND_TOOL_NAME,
                description:
                    'Alone, {} enters read-only answering without output or bonus; after frozen intake, {intakeCallId,statements} completes from successful reads. Select closed statements referencing receipt callId; the application owns prose, figures, comparisons and ties. Measured audio requires analysis.measure after intake, matching subject, scope, range and metrics. Recipes are attributed knowledge, not project measurements.',
                parameters: createCanonicalAnswerRespondParameters(),
            },
        },
        tool(COMMAND_HISTORY_TOOL_NAME, 'Read bounded, revision-bearing command history.', {
            page: {
                type: 'object',
                properties: {
                    limit: { type: 'integer', minimum: 1, maximum: 50 },
                    cursor: { type: 'string', maxLength: 256 },
                },
                additionalProperties: false,
            },
        }),
        tool(
            RENDER_REQUEST_TOOL_NAME,
            'Propose an application-owned section render. The request is validated and remains subject to application approval.',
            {
                sectionIds: {
                    type: 'array',
                    minItems: 1,
                    maxItems: 32,
                    items: { type: 'string', minLength: 1, maxLength: 256 },
                },
            },
            ['sectionIds']
        ),
        tool(
            ANALYSIS_REQUEST_TOOL_NAME,
            'Propose application-owned mix analysis. The application validates the proposal before execution.',
            {
                scope: { type: 'string', enum: ['mix'] },
            },
            ['scope']
        ),
        getAnalysisMeasureSchema(),
        getTransientOnsetReadSchema(),
        getAnalysisCompareReferenceSchema(),
        getRecipeDiscoverySchema(),
        getRecipeExpansionSchema(),
        getBriefCompileSchema(),
    ];
}

function getBriefCompileSchema(): ToolSchema {
    const limits = getProductionBriefUpdateLimits();
    const statement = { type: 'string', minLength: 1, maxLength: limits.statementMaxLength };
    const entries = (properties: Record<string, unknown>, required: string[]) => ({
        type: 'array',
        maxItems: limits.entriesPerFieldPerUpdate,
        items: { type: 'object', properties, required, additionalProperties: false },
    });
    return tool(
        BRIEF_COMPILE_TOOL_NAME,
        "Compose the next revision of the project's production brief from a whole-project request: its vision, named references, preferences, section goals and roles for tracks that have none. Call it only after the creative interpretation admitted mode brief. The application records the request's protective clauses as hard constraints itself, keeps every lock and decision unchanged, never replaces a role already set, and refuses ids the project does not hold. This is a preview: nothing is written until the user confirms. Propose its callId alone in command.batch.propose compiledCallIds, with an empty commands list.",
        {
            mixIntent: getBriefMixIntentSchema(),
            vision: { type: 'string', minLength: 1, maxLength: limits.visionMaxLength },
            references: entries(
                {
                    label: {
                        type: 'string',
                        minLength: 1,
                        maxLength: limits.referenceLabelMaxLength,
                        description: 'A record, artist or sound in words; never a link.',
                    },
                },
                ['label']
            ),
            preferences: entries(
                {
                    trackId: { type: 'string', minLength: 1, maxLength: 256 },
                    sectionId: { type: 'string', minLength: 1, maxLength: 256 },
                    statement,
                },
                ['statement']
            ),
            sectionGoals: entries({ sectionId: { type: 'string', minLength: 1, maxLength: 256 }, statement }, [
                'sectionId',
                'statement',
            ]),
            trackRoles: entries(
                {
                    trackId: { type: 'string', minLength: 1, maxLength: 256 },
                    role: { type: 'string', enum: getCanonicalTrackRoleOptions().filter((role) => role !== 'unknown') },
                },
                ['trackId', 'role']
            ),
        },
        ['mixIntent']
    );
}
