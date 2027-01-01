import {
    SEMANTIC_COMMAND_LIST_CONDITION_FIELDS,
    SEMANTIC_COMMAND_LIST_ENTITIES,
    SEMANTIC_COMMAND_LIST_MAX_ITEMS,
    SEMANTIC_COMMAND_LIST_MAX_MATCH_PREDICATES,
    SEMANTIC_COMMAND_LIST_MAX_REPEAT,
    SEMANTIC_COMMAND_LIST_MAX_SET_TARGETS,
    SEMANTIC_COMMAND_LIST_ROLE_FAMILIES,
    SEMANTIC_COMMAND_LIST_SCHEMA_VERSION,
} from './Contract';

const boundedStringSchema = { type: 'string', minLength: 1, maxLength: 256 } as const;

/**
 * Every set predicate is closed to exactly the nine recognized fields; the schema matcher has no
 * `oneOf`, so "exactly one field present" is a compiler-level structural check, not a schema one.
 */
const semanticCommandListPredicateSchema = {
    type: 'object',
    properties: {
        role: { type: 'string', minLength: 1, maxLength: 32 },
        roleFamily: { type: 'string', enum: SEMANTIC_COMMAND_LIST_ROLE_FAMILIES },
        nameIncludes: { type: 'string', minLength: 1, maxLength: 64 },
        tag: { type: 'string', minLength: 1, maxLength: 64 },
        kind: { type: 'string', minLength: 1, maxLength: 32 },
        hasDeviceType: { type: 'string', minLength: 1, maxLength: 128 },
        isMuted: { type: 'boolean' },
        isFrozen: { type: 'boolean' },
        inSection: { type: 'string', minLength: 1, maxLength: 256 },
    },
    additionalProperties: false,
} as const;

/**
 * The provider-facing and runtime structural contract for semantic command lists.
 * Command arguments remain command-owned and are disclosed through catalog discovery;
 * every semantic-list field and nested enum is closed here.
 */
export const SEMANTIC_COMMAND_LIST_V1_JSON_SCHEMA = {
    type: 'object',
    description:
        'Version 1 bounded semantic command list. Each item names a discovered command and may use one bounded selector, exclusion, condition, an optional match predicate set (all/any groups of up to 8 predicates, each predicate naming exactly one of role, roleFamily, nameIncludes, tag, kind, hasDeviceType, isMuted, isFrozen, or inSection), a quantity naming exactly one of an exact count or a maximum, dependency set, and local repetition descriptor. Command arguments may reference an earlier declared batch-local binding as $<binding>. The application resolves IDs and guards from one snapshot.',
    properties: {
        schemaVersion: { type: 'integer', enum: [SEMANTIC_COMMAND_LIST_SCHEMA_VERSION] },
        items: {
            type: 'array',
            minItems: 1,
            maxItems: SEMANTIC_COMMAND_LIST_MAX_ITEMS,
            items: {
                type: 'object',
                properties: {
                    id: boundedStringSchema,
                    name: boundedStringSchema,
                    arguments: { type: 'object', additionalProperties: true },
                    selector: {
                        type: 'object',
                        properties: {
                            targetArgument: boundedStringSchema,
                            entity: { type: 'string', enum: SEMANTIC_COMMAND_LIST_ENTITIES },
                            where: {
                                type: 'object',
                                properties: {
                                    name: boundedStringSchema,
                                    kind: boundedStringSchema,
                                    type: boundedStringSchema,
                                    trackId: boundedStringSchema,
                                },
                                additionalProperties: false,
                            },
                            excludeIds: {
                                type: 'array',
                                maxItems: SEMANTIC_COMMAND_LIST_MAX_SET_TARGETS,
                                uniqueItems: true,
                                items: boundedStringSchema,
                            },
                            condition: {
                                type: 'object',
                                properties: {
                                    field: { type: 'string', enum: SEMANTIC_COMMAND_LIST_CONDITION_FIELDS },
                                    equals: { type: 'boolean' },
                                },
                                required: ['field', 'equals'],
                                additionalProperties: false,
                            },
                            match: {
                                type: 'object',
                                properties: {
                                    all: {
                                        type: 'array',
                                        minItems: 1,
                                        maxItems: SEMANTIC_COMMAND_LIST_MAX_MATCH_PREDICATES,
                                        items: semanticCommandListPredicateSchema,
                                    },
                                    any: {
                                        type: 'array',
                                        minItems: 1,
                                        maxItems: SEMANTIC_COMMAND_LIST_MAX_MATCH_PREDICATES,
                                        items: semanticCommandListPredicateSchema,
                                    },
                                },
                                additionalProperties: false,
                            },
                            quantity: {
                                type: 'object',
                                properties: {
                                    unit: { type: 'string', enum: ['targets'] },
                                    exactly: {
                                        type: 'integer',
                                        minimum: 1,
                                        maximum: SEMANTIC_COMMAND_LIST_MAX_SET_TARGETS,
                                    },
                                    maximum: {
                                        type: 'integer',
                                        minimum: 1,
                                        maximum: SEMANTIC_COMMAND_LIST_MAX_SET_TARGETS,
                                    },
                                },
                                required: ['unit'],
                                additionalProperties: false,
                            },
                        },
                        required: ['targetArgument', 'entity', 'quantity'],
                        additionalProperties: false,
                    },
                    repeat: {
                        type: 'object',
                        properties: {
                            count: {
                                type: 'integer',
                                minimum: 1,
                                maximum: SEMANTIC_COMMAND_LIST_MAX_REPEAT,
                            },
                        },
                        required: ['count'],
                        additionalProperties: false,
                    },
                    dependsOn: {
                        type: 'array',
                        maxItems: SEMANTIC_COMMAND_LIST_MAX_ITEMS,
                        uniqueItems: true,
                        items: boundedStringSchema,
                    },
                },
                required: ['id', 'name', 'arguments'],
                additionalProperties: false,
            },
        },
    },
    required: ['schemaVersion', 'items'],
    additionalProperties: false,
} as const;
