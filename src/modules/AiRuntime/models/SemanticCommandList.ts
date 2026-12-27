import { countCodePoints } from '#/utils/countCodePoints';

import { DEFAULT_AGENT_RESOURCE_LIMITS } from './AgentResourceLimits';
import { MAX_LLM_ACTIONS_PER_BATCH } from './LlmActionLimits';

export const SEMANTIC_COMMAND_LIST_SCHEMA_VERSION = 1 as const;
export const SEMANTIC_COMMAND_LIST_MAX_ITEMS = 16;
/** The most commands one approved batch carries; a larger expansion runs as successive batches. */
export const SEMANTIC_COMMAND_LIST_MAX_COMMANDS = MAX_LLM_ACTIONS_PER_BATCH;
/**
 * The most targets one selector may resolve, and the most ids it may exclude. A set is the unit a
 * musician names ("every vocal track"), so it is bounded by what one request can reasonably name,
 * not by the per-batch command cap its expansion is later split under.
 */
export const SEMANTIC_COMMAND_LIST_MAX_SET_TARGETS = 128;
/**
 * The most commands one list may expand to across all of its successive batches. It is the default
 * run `maxCommands` budget, so a list the compiler admits is never one the run could not afford.
 */
export const SEMANTIC_COMMAND_LIST_MAX_EXPANDED_COMMANDS = DEFAULT_AGENT_RESOURCE_LIMITS.maxCommands;
export const SEMANTIC_COMMAND_LIST_MAX_REPEAT = 8;
/**
 * A creative request compiles into new tracks and clips, and every creation is an object the user
 * must inspect and undo. The bound is on expanded commands, so a `repeat` cannot smuggle a wider
 * creation batch past the item budget.
 */
export const SEMANTIC_COMMAND_LIST_MAX_CREATIONS = 12;
/**
 * The longest span a plan may give a clip the user never dimensioned. Sixty-four bars of common time
 * is a whole arrangement; past it a creative request is writing an object no musician asked for.
 */
export const SEMANTIC_CLIP_MAX_BEATS = 256;
/**
 * The furthest a plan may place a clip the user never positioned. A short clip parked past any
 * musical timeline is as unreviewable as an endless one, so position is bounded beside span.
 */
export const SEMANTIC_CLIP_MAX_END_BEAT = 4096;
export const SEMANTIC_COMMAND_LIST_MAX_JSON_DEPTH = 16;
export const SEMANTIC_COMMAND_LIST_MAX_JSON_NODES = SEMANTIC_COMMAND_LIST_MAX_ITEMS * 256;
/** The most predicates a `match.all` or `match.any` group may name. */
export const SEMANTIC_COMMAND_LIST_MAX_MATCH_PREDICATES = 8;

export const SEMANTIC_COMMAND_LIST_ENTITIES = [
    'track',
    'clip',
    'device',
    'automation-lane',
    'adjustment-layer',
] as const;

export const SEMANTIC_COMMAND_LIST_CONDITION_FIELDS = ['muted', 'locked', 'bypassed', 'enabled'] as const;

/**
 * The canonical-role families a `roleFamily` predicate or the shared resolver's role-family table
 * may name. Kept here, beside the rest of the selector vocabulary, because `services/` may import
 * `models/` but never a `useCases/` role table, and this is the one role vocabulary both the
 * selector schema and the shared resolver can legally read.
 */
export const SEMANTIC_COMMAND_LIST_ROLE_FAMILIES = [
    'drums',
    'vocal',
    'bass',
    'guitar',
    'keys',
    'bus',
    'master',
] as const;

export type SemanticCommandListEntity = (typeof SEMANTIC_COMMAND_LIST_ENTITIES)[number];
export type SemanticCommandListConditionField = (typeof SEMANTIC_COMMAND_LIST_CONDITION_FIELDS)[number];
export type SemanticCommandListRoleFamily = (typeof SEMANTIC_COMMAND_LIST_ROLE_FAMILIES)[number];

/**
 * A set predicate names exactly one of these facts about a candidate or its owning track — the
 * track itself when the candidate is a track, otherwise the track its `trackId` names. Compile-time
 * checks (predicate field count, role/section validity, entity compatibility) live in the compiler,
 * not here: this is only the closed structural shape.
 */
export type SemanticCommandListPredicate =
    | { role: string }
    | { roleFamily: SemanticCommandListRoleFamily }
    | { nameIncludes: string }
    | { tag: string }
    | { kind: string }
    | { hasDeviceType: string }
    | { isMuted: boolean }
    | { isFrozen: boolean }
    | { inSection: string };

/** At least one of `all`/`any` must be present and non-empty; both present means both hold. */
export type SemanticCommandListMatch = {
    all?: SemanticCommandListPredicate[];
    any?: SemanticCommandListPredicate[];
};

/** Exactly one of `exactly`/`maximum` is set: `exactly` demands a count, `maximum` bounds it. */
export type SemanticCommandListQuantity = { unit: 'targets'; exactly: number } | { unit: 'targets'; maximum: number };

export type SemanticCommandListSelector = {
    targetArgument: string;
    entity: SemanticCommandListEntity;
    where?: Partial<Record<'name' | 'kind' | 'type' | 'trackId', string>>;
    excludeIds?: string[];
    condition?: { field: SemanticCommandListConditionField; equals: boolean };
    match?: SemanticCommandListMatch;
    quantity: SemanticCommandListQuantity;
};

/**
 * Where one batch's targets sit inside the whole set a selector resolved, when that set expanded past
 * one batch. `setStableIds` is the whole set in resolution order and `offset` counts the members
 * earlier batches of the same run carried, so a replay can tell the members those batches changed
 * from members the project gained or lost since.
 */
export type BulkSetSlice = { setStableIds: string[]; offset: number };

/**
 * One fact of one candidate that an earlier batch of the same run wrote, with the value the
 * candidate held when the list was compiled and exactly what the run wrote to it: the value a
 * boolean fact was set to, or the entries an array fact gained. A later batch accepts the live fact
 * only while it is exactly the compiled value plus the run's own write, and then reads the candidate
 * with the compiled value restored; any other live value is an outside change and is read as it is.
 */
export type BulkSetRunWrittenFact =
    | {
          candidateId: string;
          field: 'muted' | 'locked' | 'bypassed' | 'ownerMuted';
          value: boolean | null;
          written: boolean;
      }
    | { candidateId: string; field: 'ownerDeviceTypes' | 'ownerTags'; value: string[] | null; added: string[] };

/** The selector fields a set slice re-resolves against the live project; its quantity is relaxed at replay. */
export type BulkSetReplaySelector = Omit<SemanticCommandListSelector, 'targetArgument' | 'quantity'>;

/**
 * One `match` selector a compiled batch carried, recording the exact selector fields
 * `ArbitraryCommandListSelectorEvidence.predicate` compiled plus the stable ids it resolved to at
 * that moment. Carried on the pending confirmation's approval snapshot so an approval-time project
 * change can re-resolve the same selector against the live project before rebinding the batch,
 * rather than trusting a fingerprint check that only covers ids already in the resolved set.
 *
 * `actionPositions` names the indexes, in the confirmation's `actions`, of every planned action the
 * record's own list item compiled to — not the indexes of every action touching one of `stableIds`,
 * which a different item's action can also touch. A subset re-preview keeps this record only when it
 * keeps every one of these positions, and rewrites them to the kept positions' new indexes; keeping
 * the record whenever the subset merely still touches `stableIds` would carry it forward for a subset
 * that dropped the item's own actions entirely but happened to keep another item touching the same ids.
 */
export type SemanticCommandListMatchSelectorRecord = {
    itemId: string;
    entity: SemanticCommandListEntity;
    where?: SemanticCommandListSelector['where'];
    /** Absent only for a `where`-only selector carried as one slice of a set larger than one batch. */
    match?: SemanticCommandListMatch;
    condition?: SemanticCommandListSelector['condition'];
    excludeIds?: string[];
    quantity: SemanticCommandListQuantity;
    stableIds: string[];
    actionPositions: number[];
    /** Present only when this batch carries one slice of a set larger than one batch. */
    slice?: BulkSetSlice;
    /** Facts the run's own earlier batches wrote, restored to their compiled values before replay. */
    runWrittenFacts?: BulkSetRunWrittenFact[];
};

export type SemanticCommandListItem = {
    id: string;
    name: string;
    arguments: Record<string, unknown>;
    selector?: SemanticCommandListSelector;
    repeat?: { count: number };
    dependsOn?: string[];
};

export type SemanticCommandListV1 = {
    schemaVersion: typeof SEMANTIC_COMMAND_LIST_SCHEMA_VERSION;
    items: SemanticCommandListItem[];
};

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

type SemanticCommandListParseResult =
    { status: 'accepted'; value: SemanticCommandListV1 } | { status: 'rejected'; reason: string };

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    if (!isRecord(value)) {
        return false;
    }
    const prototype = Reflect.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

type JsonTraversalEntry = { phase: 'enter'; value: unknown; depth: number } | { phase: 'leave'; value: object };

function isBoundedJsonValue(value: unknown): boolean {
    const stack: JsonTraversalEntry[] = [{ phase: 'enter', value, depth: 0 }];
    const ancestors = new WeakSet<object>();
    let visitedNodes = 0;
    let pendingNodes = 1;

    const schedule = (entry: unknown, depth: number): boolean => {
        if (visitedNodes + pendingNodes >= SEMANTIC_COMMAND_LIST_MAX_JSON_NODES) {
            return false;
        }
        stack.push({ phase: 'enter', value: entry, depth });
        pendingNodes += 1;
        return true;
    };

    while (stack.length > 0) {
        const current = stack.pop();
        if (current === undefined) {
            return false;
        }
        if (current.phase === 'leave') {
            ancestors.delete(current.value);
            continue;
        }

        pendingNodes -= 1;
        visitedNodes += 1;
        if (
            visitedNodes > SEMANTIC_COMMAND_LIST_MAX_JSON_NODES ||
            current.depth > SEMANTIC_COMMAND_LIST_MAX_JSON_DEPTH
        ) {
            return false;
        }

        const currentValue = current.value;
        if (currentValue === null || typeof currentValue === 'string' || typeof currentValue === 'boolean') {
            continue;
        }
        if (typeof currentValue === 'number') {
            if (!Number.isFinite(currentValue)) {
                return false;
            }
            continue;
        }
        if (!Array.isArray(currentValue) && !isPlainRecord(currentValue)) {
            return false;
        }
        if (ancestors.has(currentValue)) {
            return false;
        }

        ancestors.add(currentValue);
        stack.push({ phase: 'leave', value: currentValue });
        if (Array.isArray(currentValue)) {
            if (currentValue.length > SEMANTIC_COMMAND_LIST_MAX_JSON_NODES) {
                return false;
            }
            for (let index = currentValue.length - 1; index >= 0; index -= 1) {
                if (!Object.hasOwn(currentValue, index) || !schedule(currentValue[index], current.depth + 1)) {
                    return false;
                }
            }
            continue;
        }
        for (const key in currentValue) {
            if (Object.hasOwn(currentValue, key) && !schedule(currentValue[key], current.depth + 1)) {
                return false;
            }
        }
    }

    return true;
}

function jsonValuesEqual(left: unknown, right: unknown): boolean {
    const stack: Array<{ left: unknown; right: unknown; depth: number }> = [{ left, right, depth: 0 }];
    let comparedNodes = 0;

    while (stack.length > 0) {
        const current = stack.pop();
        if (current === undefined) {
            return false;
        }
        comparedNodes += 1;
        if (
            comparedNodes > SEMANTIC_COMMAND_LIST_MAX_JSON_NODES ||
            current.depth > SEMANTIC_COMMAND_LIST_MAX_JSON_DEPTH
        ) {
            return false;
        }
        if (Object.is(current.left, current.right)) {
            continue;
        }
        if (Array.isArray(current.left) || Array.isArray(current.right)) {
            if (
                !Array.isArray(current.left) ||
                !Array.isArray(current.right) ||
                current.left.length !== current.right.length
            ) {
                return false;
            }
            for (let index = current.left.length - 1; index >= 0; index -= 1) {
                stack.push({ left: current.left[index], right: current.right[index], depth: current.depth + 1 });
            }
            continue;
        }
        if (isRecord(current.left) || isRecord(current.right)) {
            if (!isRecord(current.left) || !isRecord(current.right)) {
                return false;
            }
            const leftKeys = Object.keys(current.left);
            const rightKeys = Object.keys(current.right);
            if (leftKeys.length !== rightKeys.length) {
                return false;
            }
            for (const key of leftKeys) {
                if (!Object.hasOwn(current.right, key)) {
                    return false;
                }
                stack.push({ left: current.left[key], right: current.right[key], depth: current.depth + 1 });
            }
            continue;
        }
        return false;
    }

    return true;
}

function matchesType(value: unknown, type: unknown): boolean {
    if (type === 'object') {
        return isRecord(value);
    }
    if (type === 'array') {
        return Array.isArray(value);
    }
    if (type === 'integer') {
        return typeof value === 'number' && Number.isInteger(value);
    }
    return typeof type === 'string' && typeof value === type;
}

function matchesStringLength(value: string, schema: Record<string, unknown>): boolean {
    const min = typeof schema.minLength === 'number' ? schema.minLength : undefined;
    const max = typeof schema.maxLength === 'number' ? schema.maxLength : undefined;
    if (min === undefined && max === undefined) {
        return true;
    }
    const codePointLength = countCodePoints(value);
    if (min !== undefined && codePointLength < min) {
        return false;
    }
    if (max !== undefined && codePointLength > max) {
        return false;
    }
    return true;
}

function matchesSchema(value: unknown, schema: unknown, depth = 0): boolean {
    if (depth > SEMANTIC_COMMAND_LIST_MAX_JSON_DEPTH || !isRecord(schema)) {
        return false;
    }
    if (schema.type !== undefined && !matchesType(value, schema.type)) {
        return false;
    }
    if (Array.isArray(schema.enum) && !schema.enum.some((entry) => jsonValuesEqual(entry, value))) {
        return false;
    }
    if (typeof value === 'string' && !matchesStringLength(value, schema)) {
        return false;
    }
    if (typeof value === 'number') {
        if (typeof schema.minimum === 'number' && value < schema.minimum) {
            return false;
        }
        if (typeof schema.maximum === 'number' && value > schema.maximum) {
            return false;
        }
    }
    if (Array.isArray(value)) {
        if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
            return false;
        }
        if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
            return false;
        }
        if (
            schema.uniqueItems === true &&
            value.some((entry, index) =>
                value.some((candidate, candidateIndex) => candidateIndex > index && jsonValuesEqual(entry, candidate))
            )
        ) {
            return false;
        }
        if (schema.items !== undefined && !value.every((entry) => matchesSchema(entry, schema.items, depth + 1))) {
            return false;
        }
    }
    if (isRecord(value)) {
        const properties = isRecord(schema.properties) ? schema.properties : {};
        if (
            Array.isArray(schema.required) &&
            schema.required.some((required) => typeof required !== 'string' || !(required in value))
        ) {
            return false;
        }
        for (const [key, entry] of Object.entries(value)) {
            if (key in properties) {
                if (!matchesSchema(entry, properties[key], depth + 1)) {
                    return false;
                }
                continue;
            }
            if (schema.additionalProperties === false) {
                return false;
            }
            if (
                isRecord(schema.additionalProperties) &&
                !matchesSchema(entry, schema.additionalProperties, depth + 1)
            ) {
                return false;
            }
        }
    }
    return true;
}

function quantityFieldNames(quantity: Record<string, unknown>): string[] {
    return ['exactly', 'maximum'].filter((key) => Object.hasOwn(quantity, key));
}

function hasNonEmptyMatchGroup(match: Record<string, unknown>): boolean {
    return (Array.isArray(match.all) && match.all.length > 0) || (Array.isArray(match.any) && match.any.length > 0);
}

/**
 * Invariants the hand-rolled matcher above cannot express — it has no `oneOf` — so "quantity names
 * exactly one of exactly/maximum", "match names a non-empty predicate group", and "each predicate
 * names exactly one field" are checked here, once the generic schema match has already closed every
 * object and bounded every string. Live-data validity (unknown role, unknown section, entity
 * compatibility) needs the project snapshot and stays a compiler check.
 */
function validateSelectorStructuralInvariants(item: Record<string, unknown>): string | null {
    const selector = item.selector;
    if (!isRecord(selector)) {
        return null;
    }
    const quantity = selector.quantity;
    if (isRecord(quantity) && quantityFieldNames(quantity).length !== 1) {
        return `Structured command list item ${String(item.id)} quantity must name exactly one of exactly or maximum.`;
    }
    const match = selector.match;
    if (!isRecord(match)) {
        return null;
    }
    if (!hasNonEmptyMatchGroup(match)) {
        return `Structured command list item ${String(item.id)} match must name a non-empty predicate group.`;
    }
    const allPredicates: unknown[] = Array.isArray(match.all) ? match.all : [];
    const anyPredicates: unknown[] = Array.isArray(match.any) ? match.any : [];
    const predicates = [...allPredicates, ...anyPredicates];
    if (predicates.some((predicate) => !isRecord(predicate) || Object.keys(predicate).length !== 1)) {
        return `Structured command list item ${String(item.id)} match predicate must name exactly one field.`;
    }
    return null;
}

/** Parses only the closed structural grammar; command ownership and composition remain compiler checks. */
export function parseSemanticCommandList(value: unknown): SemanticCommandListParseResult {
    try {
        if (!isBoundedJsonValue(value) || !matchesSchema(value, SEMANTIC_COMMAND_LIST_V1_JSON_SCHEMA)) {
            return {
                status: 'rejected',
                reason: 'Structured command list does not match the versioned application contract.',
            };
        }
        const items = isRecord(value) && Array.isArray(value.items) ? value.items : [];
        for (const item of items) {
            if (!isRecord(item)) {
                continue;
            }
            const invariantError = validateSelectorStructuralInvariants(item);
            if (invariantError !== null) {
                return { status: 'rejected', reason: invariantError };
            }
        }
        return { status: 'accepted', value: structuredClone(value) as SemanticCommandListV1 };
    } catch {
        return {
            status: 'rejected',
            reason: 'Structured command list does not match the versioned application contract.',
        };
    }
}
