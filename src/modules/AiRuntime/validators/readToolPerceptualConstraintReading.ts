import { type PerceptualConstraintReading } from '../models/PerceptualConstraint';

import { readPerceptualConstraintReading } from './readPerceptualConstraintReading';

const READING_KEYS: ReadonlySet<string> = new Set(['constraints', 'unsupported']);
const CONSTRAINT_KEYS: ReadonlySet<string> = new Set(['constraintId', 'clause', 'scope', 'protection']);
const SCOPE_KEYS: ReadonlySet<string> = new Set(['kind', 'trackIds']);
const PROTECTION_KEYS: ReadonlySet<string> = new Set(['kind', 'dimension']);
const UNSUPPORTED_KEYS: ReadonlySet<string> = new Set(['constraintId', 'clause', 'reason']);

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(record: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
    return Object.keys(record).every((key) => allowed.has(key));
}

function normalizeScope(value: unknown): Record<string, unknown> | null {
    if (!isRecord(value) || !hasOnlyKeys(value, SCOPE_KEYS)) {
        return null;
    }
    if (value.kind === 'mix') {
        if (value.trackIds !== undefined && value.trackIds !== null) {
            return null;
        }
        return { kind: 'mix' };
    }
    if (value.kind === 'tracks') {
        return { kind: 'tracks', trackIds: value.trackIds };
    }
    return null;
}

function normalizeProtection(value: unknown): Record<string, unknown> | null {
    if (!isRecord(value) || !hasOnlyKeys(value, PROTECTION_KEYS)) {
        return null;
    }
    if (value.kind === 'measured') {
        if (value.dimension !== undefined && value.dimension !== null) {
            return null;
        }
        return { kind: 'measured' };
    }
    if (value.kind === 'exclude-dimension') {
        return { kind: 'exclude-dimension', dimension: value.dimension };
    }
    return null;
}

function normalizeConstraint(value: unknown): Record<string, unknown> | null {
    if (!isRecord(value) || !hasOnlyKeys(value, CONSTRAINT_KEYS)) {
        return null;
    }
    const scope = normalizeScope(value.scope);
    const protection = normalizeProtection(value.protection);
    if (scope === null || protection === null) {
        return null;
    }
    return {
        constraintId: value.constraintId,
        clause: value.clause,
        scope,
        protection,
    };
}

function normalizeUnsupported(value: unknown): Record<string, unknown> | null {
    if (!isRecord(value) || !hasOnlyKeys(value, UNSUPPORTED_KEYS)) {
        return null;
    }
    return {
        constraintId: value.constraintId,
        clause: value.clause,
        reason: value.reason,
    };
}

/**
 * Validate and normalize a structured `constraints` tool argument at the tool boundary.
 * Absent (`undefined` or `null`) reads as an empty reading; malformed payloads return `null`.
 */
export function readToolPerceptualConstraintReading(value: unknown): PerceptualConstraintReading | null {
    if (value === undefined || value === null) {
        return { constraints: [], unsupported: [] };
    }
    if (!isRecord(value) || !hasOnlyKeys(value, READING_KEYS)) {
        return null;
    }
    if (!Array.isArray(value.constraints) || !Array.isArray(value.unsupported)) {
        return null;
    }
    const constraints: Record<string, unknown>[] = [];
    for (const entry of value.constraints) {
        const normalized = normalizeConstraint(entry);
        if (normalized === null) {
            return null;
        }
        constraints.push(normalized);
    }
    const unsupported: Record<string, unknown>[] = [];
    for (const entry of value.unsupported) {
        const normalized = normalizeUnsupported(entry);
        if (normalized === null) {
            return null;
        }
        unsupported.push(normalized);
    }
    return readPerceptualConstraintReading({ constraints, unsupported });
}
