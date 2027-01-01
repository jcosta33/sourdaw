import { type SemanticCommandListV1 } from './SemanticCommandList/Contract';
import { isBoundedJsonValue, isRecord, matchesSchema } from './SemanticCommandList/JsonValidation';
import { SEMANTIC_COMMAND_LIST_V1_JSON_SCHEMA } from './SemanticCommandList/Schema';

export {
    SEMANTIC_CLIP_MAX_BEATS,
    SEMANTIC_CLIP_MAX_END_BEAT,
    SEMANTIC_COMMAND_LIST_CONDITION_FIELDS,
    SEMANTIC_COMMAND_LIST_ENTITIES,
    SEMANTIC_COMMAND_LIST_MAX_COMMANDS,
    SEMANTIC_COMMAND_LIST_MAX_CREATIONS,
    SEMANTIC_COMMAND_LIST_MAX_EXPANDED_COMMANDS,
    SEMANTIC_COMMAND_LIST_MAX_ITEMS,
    SEMANTIC_COMMAND_LIST_MAX_JSON_DEPTH,
    SEMANTIC_COMMAND_LIST_MAX_JSON_NODES,
    SEMANTIC_COMMAND_LIST_MAX_MATCH_PREDICATES,
    SEMANTIC_COMMAND_LIST_MAX_REPEAT,
    SEMANTIC_COMMAND_LIST_MAX_SET_TARGETS,
    SEMANTIC_COMMAND_LIST_ROLE_FAMILIES,
    SEMANTIC_COMMAND_LIST_SCHEMA_VERSION,
} from './SemanticCommandList/Contract';
export type {
    BulkSetReplaySelector,
    BulkSetRunWrittenFact,
    BulkSetSlice,
    SemanticCommandListConditionField,
    SemanticCommandListEntity,
    SemanticCommandListItem,
    SemanticCommandListMatch,
    SemanticCommandListMatchSelectorRecord,
    SemanticCommandListPredicate,
    SemanticCommandListQuantity,
    SemanticCommandListRoleFamily,
    SemanticCommandListSelector,
    SemanticCommandListV1,
} from './SemanticCommandList/Contract';
export { SEMANTIC_COMMAND_LIST_V1_JSON_SCHEMA } from './SemanticCommandList/Schema';

type SemanticCommandListParseResult =
    | { status: 'accepted'; value: SemanticCommandListV1 }
    | { status: 'rejected'; reason: string };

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
