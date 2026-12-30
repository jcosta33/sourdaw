/**
 * Validates the sealed affected-unit plan and resolves its exact selected spec set.
 */

import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

import {
    AFFECTED_UNIT_PLAN_VERSION,
    PLAN_FILE_NAME,
    compareText,
    type AffectedUnitOutcome,
} from './prAffectedUnitContract.ts';
import { isV1UnitSpecPath } from './prAffectedUnitGraph.ts';
import { manifestDigestMatches } from './prManifestDigest.ts';
import { git } from './prValidationScopeCheckout.ts';

const SHA_PATTERN = /^[a-f0-9]{40}$/u;
const SAFE_SPEC_CHARACTERS = /^[A-Za-z0-9._/-]+$/u;

export class AffectedUnitExecutionError extends Error {
    readonly code: string;

    constructor(code: string, message: string) {
        super(message);
        this.name = 'AffectedUnitExecutionError';
        this.code = code;
    }
}

export type AffectedUnitSpecCollector = (root: string, absoluteSpecs: readonly string[]) => Promise<readonly string[]>;

export type ValidatedPlanReason = { code: string; path?: string; detail?: string };

export type ValidatedAffectedUnitPlan = {
    outcome: AffectedUnitOutcome;
    base: string;
    head: string;
    checkout: string;
    selectedSpecs: string[];
    selectedCount: number;
    affectedCount: number | null;
    reasons: ValidatedPlanReason[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function errorDetail(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

export function readPlanManifest(root: string): Record<string, unknown> {
    let text: string;
    try {
        text = readFileSync(join(root, PLAN_FILE_NAME), 'utf8');
    } catch (error) {
        throw new AffectedUnitExecutionError(
            'plan-unreadable',
            `could not read ${PLAN_FILE_NAME}: ${errorDetail(error)}`
        );
    }
    let raw: unknown;
    try {
        raw = JSON.parse(text);
    } catch {
        throw new AffectedUnitExecutionError('plan-invalid-json', `${PLAN_FILE_NAME} is not valid JSON`);
    }
    if (!isRecord(raw)) {
        throw new AffectedUnitExecutionError('plan-invalid', `${PLAN_FILE_NAME} must be a JSON object`);
    }
    return raw;
}

function readPlanSha(raw: Record<string, unknown>, field: string): string {
    const value = raw[field];
    if (typeof value !== 'string' || !SHA_PATTERN.test(value)) {
        throw new AffectedUnitExecutionError('plan-identity-invalid', `${field} must be a 40-character lowercase SHA`);
    }
    return value;
}

function readEnvironmentSha(env: Readonly<Record<string, string | undefined>>, key: string): string {
    const value = env[key];
    if (typeof value !== 'string' || !SHA_PATTERN.test(value)) {
        throw new AffectedUnitExecutionError('plan-environment-invalid', `${key} must be a 40-character lowercase SHA`);
    }
    return value;
}

function readOutcome(value: unknown): AffectedUnitOutcome {
    if (
        value === 'affected' ||
        value === 'partial' ||
        value === 'full' ||
        value === 'not-applicable' ||
        value === 'error'
    ) {
        return value;
    }
    throw new AffectedUnitExecutionError(
        'plan-outcome-invalid',
        `expected outcome affected, partial, full, not-applicable or error; received ${String(value)}`
    );
}

function readReasons(value: unknown): ValidatedPlanReason[] {
    if (!Array.isArray(value)) {
        throw new AffectedUnitExecutionError('plan-invalid', 'reasons must be an array');
    }
    const reasons: ValidatedPlanReason[] = [];
    for (const entry of value) {
        if (!isRecord(entry) || typeof entry.code !== 'string' || entry.code === '') {
            throw new AffectedUnitExecutionError(
                'plan-invalid',
                'each reason must be an object with a non-empty string code'
            );
        }
        const reason: ValidatedPlanReason = { code: entry.code };
        if (entry.path !== undefined) {
            if (typeof entry.path !== 'string') {
                throw new AffectedUnitExecutionError('plan-invalid', 'reason path must be a string');
            }
            reason.path = entry.path;
        }
        if (entry.detail !== undefined) {
            if (typeof entry.detail !== 'string') {
                throw new AffectedUnitExecutionError('plan-invalid', 'reason detail must be a string');
            }
            reason.detail = entry.detail;
        }
        reasons.push(reason);
    }
    return reasons;
}

function readNullableCount(value: unknown, field: string): null | number {
    if (value === null) {
        return null;
    }
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
        throw new AffectedUnitExecutionError('plan-invalid', `${field} must be a non-negative integer or null`);
    }
    return value;
}

function validateEngines(value: unknown): void {
    if (
        !isRecord(value) ||
        typeof value.vitest !== 'string' ||
        value.vitest === '' ||
        typeof value.vite !== 'string' ||
        value.vite === ''
    ) {
        throw new AffectedUnitExecutionError('plan-invalid', 'engines must provide non-empty vitest and vite versions');
    }
}

function validateScopeExclusions(value: unknown): void {
    if (!Array.isArray(value)) {
        throw new AffectedUnitExecutionError('plan-invalid', 'scopeExclusions must be an array');
    }
    for (const entry of value) {
        if (!isRecord(entry) || typeof entry.path !== 'string' || typeof entry.reason !== 'string') {
            throw new AffectedUnitExecutionError(
                'plan-invalid',
                'each scope exclusion must be a { path, reason } string record'
            );
        }
    }
}

function validateLimitations(value: unknown): void {
    if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
        throw new AffectedUnitExecutionError('plan-invalid', 'limitations must be an array of strings');
    }
}

function readSelectedSpecs(value: unknown): string[] {
    if (!Array.isArray(value)) {
        throw new AffectedUnitExecutionError('plan-invalid', 'selectedSpecs must be an array of strings');
    }
    const specs: string[] = [];
    for (const entry of value) {
        if (typeof entry !== 'string') {
            throw new AffectedUnitExecutionError('plan-invalid', 'selectedSpecs must be an array of strings');
        }
        specs.push(entry);
    }
    return specs;
}

function readSelectedCount(value: unknown): number {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
        throw new AffectedUnitExecutionError('plan-invalid', 'selectedCount must be a non-negative integer');
    }
    return value;
}

function validateSelectedSpecs(
    outcome: AffectedUnitOutcome,
    selectedSpecs: readonly string[],
    selectedCount: number
): void {
    if (selectedSpecs.length === 0) {
        throw new AffectedUnitExecutionError(
            'plan-selection-empty',
            `outcome ${outcome} requires a non-empty selectedSpecs list`
        );
    }
    let previous: string | undefined;
    for (const current of selectedSpecs) {
        if (previous !== undefined) {
            const order = compareText(previous, current);
            if (order === 0) {
                throw new AffectedUnitExecutionError(
                    'plan-selection-duplicate',
                    `selectedSpecs contains duplicate path ${JSON.stringify(current)}`
                );
            }
            if (order > 0) {
                throw new AffectedUnitExecutionError(
                    'plan-selection-unsorted',
                    `selectedSpecs must be sorted; ${JSON.stringify(current)} follows ${JSON.stringify(previous)}`
                );
            }
        }
        previous = current;
    }
    if (selectedCount !== selectedSpecs.length) {
        throw new AffectedUnitExecutionError(
            'plan-selection-count-mismatch',
            `selectedCount ${selectedCount} does not match selectedSpecs length ${selectedSpecs.length}`
        );
    }
}

function validateSelection(
    outcome: AffectedUnitOutcome,
    selectedSpecs: readonly string[],
    selectedCount: number,
    affectedCount: number | null
): void {
    if (outcome === 'affected' || outcome === 'partial') {
        validateSelectedSpecs(outcome, selectedSpecs, selectedCount);
        if (outcome === 'affected') {
            if (affectedCount !== selectedCount) {
                throw new AffectedUnitExecutionError(
                    'plan-affected-count-mismatch',
                    `outcome affected requires affectedCount ${selectedCount}, received ${String(affectedCount)}`
                );
            }
            return;
        }
        if (affectedCount === null || affectedCount < selectedCount) {
            throw new AffectedUnitExecutionError(
                'plan-affected-count-invalid',
                `outcome partial requires affectedCount at least selectedCount ${selectedCount}, received ${String(affectedCount)}`
            );
        }
        return;
    }
    if (selectedSpecs.length > 0 || selectedCount !== 0) {
        throw new AffectedUnitExecutionError(
            'plan-selection-invalid',
            `outcome ${outcome} requires an empty selectedSpecs list and selectedCount 0`
        );
    }
    if (outcome === 'not-applicable' && affectedCount !== null && affectedCount !== 0) {
        throw new AffectedUnitExecutionError(
            'plan-affected-count-invalid',
            `outcome not-applicable requires affectedCount null or 0, received ${String(affectedCount)}`
        );
    }
    if (outcome === 'full' && affectedCount !== null) {
        throw new AffectedUnitExecutionError(
            'plan-affected-count-invalid',
            `outcome full requires affectedCount null, received ${String(affectedCount)}`
        );
    }
}

function validatePlanCounts(
    outcome: AffectedUnitOutcome,
    selectedCount: number,
    affectedCount: number | null,
    totalUnitSpecs: number | null,
    skippedCount: number | null
): void {
    const requiresUnitPopulation = outcome === 'affected' || outcome === 'partial';
    if (totalUnitSpecs === null) {
        if (requiresUnitPopulation) {
            throw new AffectedUnitExecutionError(
                'plan-count-invalid',
                `outcome ${outcome} requires a numeric totalUnitSpecs`
            );
        }
        if (skippedCount !== null) {
            throw new AffectedUnitExecutionError(
                'plan-count-invalid',
                'skippedCount must be null when totalUnitSpecs is null'
            );
        }
        return;
    }
    if (skippedCount === null) {
        throw new AffectedUnitExecutionError(
            'plan-count-invalid',
            'skippedCount must be numeric when totalUnitSpecs is numeric'
        );
    }
    if (selectedCount > totalUnitSpecs) {
        throw new AffectedUnitExecutionError(
            'plan-count-invalid',
            `selectedCount ${selectedCount} exceeds totalUnitSpecs ${totalUnitSpecs}`
        );
    }
    if (skippedCount !== totalUnitSpecs - selectedCount) {
        throw new AffectedUnitExecutionError(
            'plan-count-mismatch',
            `skippedCount ${skippedCount} does not equal totalUnitSpecs ${totalUnitSpecs} minus selectedCount ${selectedCount}`
        );
    }
    if (affectedCount !== null && affectedCount > totalUnitSpecs) {
        throw new AffectedUnitExecutionError(
            'plan-count-invalid',
            `affectedCount ${affectedCount} exceeds totalUnitSpecs ${totalUnitSpecs}`
        );
    }
}

export function validatePlan(
    raw: Record<string, unknown>,
    root: string,
    env: Readonly<Record<string, string | undefined>>
): ValidatedAffectedUnitPlan {
    if (raw.version !== AFFECTED_UNIT_PLAN_VERSION) {
        throw new AffectedUnitExecutionError(
            'plan-version',
            `expected version ${AFFECTED_UNIT_PLAN_VERSION}, received ${String(raw.version)}`
        );
    }
    if (!manifestDigestMatches(raw)) {
        throw new AffectedUnitExecutionError(
            'plan-digest-mismatch',
            'manifest SHA-256 digest does not match its content'
        );
    }

    const base = readPlanSha(raw, 'base');
    const head = readPlanSha(raw, 'head');
    const checkout = readPlanSha(raw, 'checkout');
    const outcome = readOutcome(raw.outcome);

    const environmentBase = readEnvironmentSha(env, 'BASE_SHA');
    const environmentHead = readEnvironmentSha(env, 'HEAD_SHA');
    const environmentCheckout = readEnvironmentSha(env, 'GITHUB_SHA');
    if (environmentBase !== base) {
        throw new AffectedUnitExecutionError(
            'plan-base-mismatch',
            `BASE_SHA ${environmentBase} does not match manifest base ${base}`
        );
    }
    if (environmentHead !== head) {
        throw new AffectedUnitExecutionError(
            'plan-head-mismatch',
            `HEAD_SHA ${environmentHead} does not match manifest head ${head}`
        );
    }

    let gitHead: string;
    try {
        gitHead = git(root, ['rev-parse', 'HEAD']).trim();
    } catch (error) {
        throw new AffectedUnitExecutionError(
            'plan-git-unavailable',
            `git rev-parse HEAD failed: ${errorDetail(error)}`
        );
    }
    if (!SHA_PATTERN.test(gitHead)) {
        throw new AffectedUnitExecutionError(
            'plan-git-unavailable',
            `git HEAD ${JSON.stringify(gitHead)} is not a 40-character lowercase SHA`
        );
    }
    if (gitHead !== checkout) {
        throw new AffectedUnitExecutionError(
            'plan-checkout-mismatch',
            `git HEAD ${gitHead} does not match manifest checkout ${checkout}`
        );
    }
    if (environmentCheckout !== checkout) {
        throw new AffectedUnitExecutionError(
            'plan-checkout-mismatch',
            `GITHUB_SHA ${environmentCheckout} does not match manifest checkout ${checkout}`
        );
    }

    const reasons = readReasons(raw.reasons);
    const totalUnitSpecs = readNullableCount(raw.totalUnitSpecs, 'totalUnitSpecs');
    const skippedCount = readNullableCount(raw.skippedCount, 'skippedCount');
    validateEngines(raw.engines);
    validateScopeExclusions(raw.scopeExclusions);
    validateLimitations(raw.limitations);
    const selectedSpecs = readSelectedSpecs(raw.selectedSpecs);
    const selectedCount = readSelectedCount(raw.selectedCount);
    const affectedCount = readNullableCount(raw.affectedCount, 'affectedCount');
    validateSelection(outcome, selectedSpecs, selectedCount, affectedCount);
    validatePlanCounts(outcome, selectedCount, affectedCount, totalUnitSpecs, skippedCount);

    return { outcome, base, head, checkout, selectedSpecs, selectedCount, affectedCount, reasons };
}

function unsafeRepoRelativePathReason(path: string): string | undefined {
    if (path === '') {
        return 'path is empty';
    }
    if (path.startsWith('/')) {
        return 'path is absolute';
    }
    if (path.includes('\\')) {
        return 'path contains a backslash';
    }
    if (path.includes('\0')) {
        return 'path contains a NUL character';
    }
    for (const character of path) {
        const codePoint = character.codePointAt(0);
        if (codePoint === undefined || codePoint < 32 || codePoint === 127) {
            return 'path contains a control character';
        }
    }
    if (path.includes(':')) {
        return 'path contains a colon, which Vitest treats as a line filter';
    }
    if (!SAFE_SPEC_CHARACTERS.test(path)) {
        return 'path contains characters outside the repository spec path shape';
    }
    const segments = path.split('/');
    if (segments.some((segment) => segment === '')) {
        return 'path has an empty segment';
    }
    if (segments.some((segment) => segment === '.')) {
        return 'path has a "." segment';
    }
    if (segments.some((segment) => segment === '..')) {
        return 'path has a ".." segment';
    }
    return undefined;
}

function isSafeRepoRelativePath(path: string): boolean {
    return path !== '' && path !== '..' && !path.startsWith('../') && !isAbsolute(path);
}

function toRepoRelativeSpecPath(root: string, canonicalRoot: string, moduleId: string): string | undefined {
    if (!isAbsolute(moduleId)) {
        return undefined;
    }
    const direct = relative(root, moduleId).split(sep).join('/');
    if (isSafeRepoRelativePath(direct)) {
        return direct;
    }
    try {
        const real = realpathSync(moduleId);
        const canonical = relative(canonicalRoot, real).split(sep).join('/');
        return isSafeRepoRelativePath(canonical) ? canonical : undefined;
    } catch (error) {
        throw new AffectedUnitExecutionError(
            'spec-collection-failed',
            `could not resolve collected spec ${JSON.stringify(moduleId)}: ${errorDetail(error)}`
        );
    }
}

export async function collectAffectedUnitSpecsWithVitest(
    root: string,
    absoluteSpecs: readonly string[]
): Promise<readonly string[]> {
    const { createVitest } = await import('vitest/node');
    const vitest = await createVitest({ root, watch: false, related: [] });
    try {
        const canonicalRoot = realpathSync(root);
        const specifications = await vitest.globTestSpecifications([...absoluteSpecs]);
        const collected = new Set<string>();
        for (const specification of specifications) {
            const path = toRepoRelativeSpecPath(root, canonicalRoot, specification.moduleId);
            if (path === undefined) {
                throw new Error(
                    `collected spec ${JSON.stringify(specification.moduleId)} is outside the checkout root`
                );
            }
            collected.add(path);
        }
        return Array.from(collected).sort(compareText);
    } finally {
        await vitest.close();
    }
}

export function assertCollectedSpecsMatchSelection(
    selectedSpecs: readonly string[],
    collectedSpecs: readonly string[]
): void {
    const selected = new Set(selectedSpecs);
    const collected = new Set(collectedSpecs);
    const missing = selectedSpecs.filter((spec) => !collected.has(spec));
    if (missing.length > 0) {
        throw new AffectedUnitExecutionError(
            'spec-not-collected',
            `Vitest did not collect every selected spec; missing: ${missing
                .map((spec) => JSON.stringify(spec))
                .join(', ')}`
        );
    }
    const extra = Array.from(collected)
        .filter((spec) => !selected.has(spec))
        .sort(compareText);
    if (extra.length > 0) {
        throw new AffectedUnitExecutionError(
            'spec-prefix-collision',
            `Vitest collected specs outside the sealed selection: ${extra
                .map((spec) => JSON.stringify(spec))
                .join(', ')}; sealed selection: ${selectedSpecs
                .map((spec) => JSON.stringify(spec))
                .join(', ')}; fail closed rather than run an unselected spec`
        );
    }
}

export function resolveSelectedSpecPaths(root: string, selectedSpecs: readonly string[]): string[] {
    const canonicalRoot = realpathSync(root);
    const seenRealPaths = new Set<string>();
    const absoluteSpecs: string[] = [];
    for (const spec of selectedSpecs) {
        const unsafe = unsafeRepoRelativePathReason(spec);
        if (unsafe !== undefined) {
            throw new AffectedUnitExecutionError(
                'spec-path-unsafe',
                `selected spec path ${JSON.stringify(spec)} is unsafe: ${unsafe}`
            );
        }
        if (!isV1UnitSpecPath(spec)) {
            throw new AffectedUnitExecutionError(
                'spec-not-selectable',
                `selected spec ${JSON.stringify(spec)} is not a selectable v1 unit spec path`
            );
        }
        const lexical = join(root, spec);
        let stats: ReturnType<typeof lstatSync>;
        try {
            stats = lstatSync(lexical);
        } catch (error) {
            throw new AffectedUnitExecutionError(
                'spec-missing',
                `selected spec ${JSON.stringify(spec)} does not exist: ${errorDetail(error)}`
            );
        }
        if (stats.isSymbolicLink()) {
            throw new AffectedUnitExecutionError(
                'spec-symlink',
                `selected spec ${JSON.stringify(spec)} is a symbolic link`
            );
        }
        if (!stats.isFile()) {
            throw new AffectedUnitExecutionError(
                'spec-not-file',
                `selected spec ${JSON.stringify(spec)} is not a regular file`
            );
        }
        let real: string;
        try {
            real = realpathSync(lexical);
        } catch (error) {
            throw new AffectedUnitExecutionError(
                'spec-missing',
                `selected spec ${JSON.stringify(spec)} could not be resolved: ${errorDetail(error)}`
            );
        }
        const realRelative = relative(canonicalRoot, real).split(sep).join('/');
        if (
            realRelative === '' ||
            realRelative === '..' ||
            realRelative.startsWith('../') ||
            isAbsolute(realRelative)
        ) {
            throw new AffectedUnitExecutionError(
                'spec-outside-checkout',
                `selected spec ${JSON.stringify(spec)} resolves outside the checkout root`
            );
        }
        if (seenRealPaths.has(real)) {
            throw new AffectedUnitExecutionError(
                'spec-ambiguous',
                `selected spec ${JSON.stringify(spec)} resolves to the same file as another selected spec`
            );
        }
        seenRealPaths.add(real);
        // Vitest canonicalizes its root; a filter spelled through a symlinked checkout would collect nothing.
        absoluteSpecs.push(resolve(canonicalRoot, spec));
    }
    return absoluteSpecs;
}
