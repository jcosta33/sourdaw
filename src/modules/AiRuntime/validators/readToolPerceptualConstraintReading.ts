import {
    PERCEPTUAL_CONSTRAINT_MAX_ITEMS,
    PERCEPTUAL_CONSTRAINT_MAX_TEXT_LENGTH,
    PERCEPTUAL_CONSTRAINT_MAX_TRACK_ID_LENGTH,
    PERCEPTUAL_CONSTRAINT_MAX_TRACK_IDS,
    type ExcludingPerceptualConstraint,
    type PerceptualConstraintReading,
    type PerceptualExcludedDimension,
} from '../models/PerceptualConstraint';

import { readPerceptualConstraintReading } from './readPerceptualConstraintReading';

const READING_KEYS: ReadonlySet<string> = new Set(['constraints', 'unsupported']);
const CONSTRAINT_KEYS: ReadonlySet<string> = new Set(['constraintId', 'clause', 'scope', 'protection']);
const SCOPE_KEYS: ReadonlySet<string> = new Set(['kind', 'trackIds']);
const PROTECTION_KEYS: ReadonlySet<string> = new Set(['kind', 'dimension']);
const UNSUPPORTED_KEYS: ReadonlySet<string> = new Set(['constraintId', 'clause', 'reason']);

const EXCLUDING_DIMENSION_BY_ID: Readonly<
    Record<ExcludingPerceptualConstraint['constraintId'], PerceptualExcludedDimension>
> = {
    'low-end-untouched-v1': 'low-frequency-band',
    'vocal-intimacy-v1': 'ambience',
};

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === Object.prototype;
}

function hasOnlyKeys(record: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
    return Object.keys(record).every((key) => allowed.has(key));
}

function isBoundedText(value: unknown, maxLength: number): value is string {
    return typeof value === 'string' && value.trim().length > 0 && Array.from(value).length <= maxLength;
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
    if (
        value.kind !== 'tracks' ||
        !Array.isArray(value.trackIds) ||
        value.trackIds.length === 0 ||
        value.trackIds.length > PERCEPTUAL_CONSTRAINT_MAX_TRACK_IDS ||
        !value.trackIds.every((id) => isBoundedText(id, PERCEPTUAL_CONSTRAINT_MAX_TRACK_ID_LENGTH))
    ) {
        return null;
    }
    return { kind: 'tracks', trackIds: value.trackIds };
}

function normalizeProtection(value: unknown, constraintId: unknown): Record<string, unknown> | null {
    if (!isRecord(value) || !hasOnlyKeys(value, PROTECTION_KEYS)) {
        return null;
    }
    if (value.kind === 'measured') {
        if (value.dimension !== undefined && value.dimension !== null) {
            return null;
        }
        return { kind: 'measured' };
    }
    if (value.kind !== 'exclude-dimension' || typeof constraintId !== 'string') {
        return null;
    }
    const expectedDimension = EXCLUDING_DIMENSION_BY_ID[constraintId as ExcludingPerceptualConstraint['constraintId']];
    if (expectedDimension === undefined || value.dimension !== expectedDimension) {
        return null;
    }
    return { kind: 'exclude-dimension', dimension: value.dimension };
}

function normalizeConstraint(value: unknown): Record<string, unknown> | null {
    if (!isRecord(value) || !hasOnlyKeys(value, CONSTRAINT_KEYS)) {
        return null;
    }
    if (!isBoundedText(value.clause, PERCEPTUAL_CONSTRAINT_MAX_TEXT_LENGTH)) {
        return null;
    }
    const scope = normalizeScope(value.scope);
    const protection = normalizeProtection(value.protection, value.constraintId);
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
    if (
        !isBoundedText(value.clause, PERCEPTUAL_CONSTRAINT_MAX_TEXT_LENGTH) ||
        !isBoundedText(value.reason, PERCEPTUAL_CONSTRAINT_MAX_TEXT_LENGTH)
    ) {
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
    if (
        !Array.isArray(value.constraints) ||
        !Array.isArray(value.unsupported) ||
        value.constraints.length > PERCEPTUAL_CONSTRAINT_MAX_ITEMS ||
        value.unsupported.length > PERCEPTUAL_CONSTRAINT_MAX_ITEMS
    ) {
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
