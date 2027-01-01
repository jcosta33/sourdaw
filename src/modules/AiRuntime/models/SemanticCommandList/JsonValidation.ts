import { countCodePoints } from '#/utils/countCodePoints';

import { SEMANTIC_COMMAND_LIST_MAX_JSON_DEPTH, SEMANTIC_COMMAND_LIST_MAX_JSON_NODES } from './Contract';

export function isRecord(value: unknown): value is Record<string, unknown> {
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

type JsonTraversalState = {
    stack: JsonTraversalEntry[];
    ancestors: WeakSet<object>;
    visitedNodes: number;
    pendingNodes: number;
};

type JsonComparisonEntry = { left: unknown; right: unknown; depth: number };

function scheduleJsonEntry(state: JsonTraversalState, entry: unknown, depth: number): boolean {
    if (state.visitedNodes + state.pendingNodes >= SEMANTIC_COMMAND_LIST_MAX_JSON_NODES) {
        return false;
    }
    state.stack.push({ phase: 'enter', value: entry, depth });
    state.pendingNodes += 1;
    return true;
}

function enqueueArrayChildren(state: JsonTraversalState, items: unknown[], depth: number): boolean {
    if (items.length > SEMANTIC_COMMAND_LIST_MAX_JSON_NODES) {
        return false;
    }
    for (let index = items.length - 1; index >= 0; index -= 1) {
        if (!Object.hasOwn(items, index) || !scheduleJsonEntry(state, items[index], depth)) {
            return false;
        }
    }
    return true;
}

function enqueueRecordChildren(state: JsonTraversalState, record: Record<string, unknown>, depth: number): boolean {
    for (const key in record) {
        if (Object.hasOwn(record, key) && !scheduleJsonEntry(state, record[key], depth)) {
            return false;
        }
    }
    return true;
}

function enqueueBoundedChildren(state: JsonTraversalState, currentValue: unknown, depth: number): boolean {
    if (currentValue === null || typeof currentValue === 'string' || typeof currentValue === 'boolean') {
        return true;
    }
    if (typeof currentValue === 'number') {
        return Number.isFinite(currentValue);
    }
    if (!Array.isArray(currentValue) && !isPlainRecord(currentValue)) {
        return false;
    }
    if (state.ancestors.has(currentValue)) {
        return false;
    }
    state.ancestors.add(currentValue);
    state.stack.push({ phase: 'leave', value: currentValue });
    if (Array.isArray(currentValue)) {
        return enqueueArrayChildren(state, currentValue, depth + 1);
    }
    return enqueueRecordChildren(state, currentValue, depth + 1);
}

export function isBoundedJsonValue(value: unknown): boolean {
    const state: JsonTraversalState = {
        stack: [{ phase: 'enter', value, depth: 0 }],
        ancestors: new WeakSet<object>(),
        visitedNodes: 0,
        pendingNodes: 1,
    };

    while (state.stack.length > 0) {
        const current = state.stack.pop();
        if (current === undefined) {
            return false;
        }
        if (current.phase === 'leave') {
            state.ancestors.delete(current.value);
            continue;
        }

        state.pendingNodes -= 1;
        state.visitedNodes += 1;
        if (
            state.visitedNodes > SEMANTIC_COMMAND_LIST_MAX_JSON_NODES ||
            current.depth > SEMANTIC_COMMAND_LIST_MAX_JSON_DEPTH
        ) {
            return false;
        }
        if (!enqueueBoundedChildren(state, current.value, current.depth)) {
            return false;
        }
    }

    return true;
}

function pushArrayComparisonPairs(stack: JsonComparisonEntry[], current: JsonComparisonEntry): boolean {
    if (!Array.isArray(current.left) || !Array.isArray(current.right) || current.left.length !== current.right.length) {
        return false;
    }
    for (let index = current.left.length - 1; index >= 0; index -= 1) {
        stack.push({ left: current.left[index], right: current.right[index], depth: current.depth + 1 });
    }
    return true;
}

function pushRecordComparisonPairs(stack: JsonComparisonEntry[], current: JsonComparisonEntry): boolean {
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
    return true;
}

function pushComparisonPair(stack: JsonComparisonEntry[], current: JsonComparisonEntry): boolean {
    if (Array.isArray(current.left) || Array.isArray(current.right)) {
        return pushArrayComparisonPairs(stack, current);
    }
    if (isRecord(current.left) || isRecord(current.right)) {
        return pushRecordComparisonPairs(stack, current);
    }
    return false;
}

function jsonValuesEqual(left: unknown, right: unknown): boolean {
    const stack: JsonComparisonEntry[] = [{ left, right, depth: 0 }];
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
        if (!pushComparisonPair(stack, current)) {
            return false;
        }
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

function matchesNumberBounds(value: number, schema: Record<string, unknown>): boolean {
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
        return false;
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
        return false;
    }
    return true;
}

function matchesArraySchema(value: unknown[], schema: Record<string, unknown>, depth: number): boolean {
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
    return true;
}

function matchesObjectSchema(value: Record<string, unknown>, schema: Record<string, unknown>, depth: number): boolean {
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
        if (isRecord(schema.additionalProperties) && !matchesSchema(entry, schema.additionalProperties, depth + 1)) {
            return false;
        }
    }
    return true;
}

function matchesValueByKind(value: unknown, schema: Record<string, unknown>, depth: number): boolean {
    if (typeof value === 'string') {
        return matchesStringLength(value, schema);
    }
    if (typeof value === 'number') {
        return matchesNumberBounds(value, schema);
    }
    if (Array.isArray(value)) {
        return matchesArraySchema(value, schema, depth);
    }
    if (isRecord(value)) {
        return matchesObjectSchema(value, schema, depth);
    }
    return true;
}

export function matchesSchema(value: unknown, schema: unknown, depth = 0): boolean {
    if (depth > SEMANTIC_COMMAND_LIST_MAX_JSON_DEPTH || !isRecord(schema)) {
        return false;
    }
    if (schema.type !== undefined && !matchesType(value, schema.type)) {
        return false;
    }
    if (Array.isArray(schema.enum) && !schema.enum.some((entry) => jsonValuesEqual(entry, value))) {
        return false;
    }
    return matchesValueByKind(value, schema, depth);
}
