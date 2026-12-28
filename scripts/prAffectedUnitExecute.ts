/**
 * Executes the affected-unit plan produced by `prAffectedUnitPlan.ts`.
 *
 * The sealed plan manifest is untrusted input: this module re-validates its version, digest,
 * checkout identity, outcome and selection before any runner call. Only an `affected` outcome
 * launches tests, with absolute selected spec paths as argv after verifying every selected spec is
 * collectible and no unselected collectible spec embeds a selected path, so Vitest's substring
 * filters cannot collect unselected specs. `not-applicable` runs nothing and exits 0; `full`,
 * `error` and rejected manifests fail closed without launching a full suite.
 */

import { spawnSync } from 'node:child_process';
import { appendFileSync, lstatSync, readdirSync, readFileSync, realpathSync, type Dirent } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { PLAN_FILE_NAME, compareText, type AffectedUnitOutcome } from './prAffectedUnitContract.ts';
import { isV1UnitSpecPath } from './prAffectedUnitGraph.ts';
import { manifestDigestMatches } from './prManifestDigest.ts';
import { git } from './prValidationScopeCheckout.ts';
import { e2eSpecPattern, specFilePattern, vitestExcludePrefixes } from './vitestCollectionPatterns.ts';

export const AFFECTED_UNIT_EXECUTION_TITLE = 'Affected unit tests (non-gating)';
export const AFFECTED_UNIT_MAX_WORKERS = 2;
export const AFFECTED_UNIT_RUNNER_TIMEOUT_MS = 14 * 60 * 1000;

const SHA_PATTERN = /^[a-f0-9]{40}$/u;
const SAFE_SPEC_CHARACTERS = /^[A-Za-z0-9._/-]+$/u;
const NON_GATING_NOTE =
    '**Non-gating job:** this job is not in `validation-gate`/Gate and cannot block a merge. A passing selected run makes no full-suite or coverage claim; Nightly remains the complete unit-suite and coverage authority.';

export class AffectedUnitExecutionError extends Error {
    readonly code: string;

    constructor(code: string, message: string) {
        super(message);
        this.name = 'AffectedUnitExecutionError';
        this.code = code;
    }
}

export type AffectedUnitRunnerResult = {
    status: number | null;
    signal: NodeJS.Signals | null;
    error?: Error;
};

export type AffectedUnitRunnerOptions = {
    cwd: string;
    stdio: 'inherit';
    env: NodeJS.ProcessEnv;
    timeout: number;
    shell: false;
};

export type AffectedUnitRunner = (
    command: string,
    args: readonly string[],
    options: AffectedUnitRunnerOptions
) => AffectedUnitRunnerResult;

export const spawnSyncAffectedUnitRunner: AffectedUnitRunner = (command, args, options) => {
    const result = spawnSync(command, args, options);
    const runnerResult: AffectedUnitRunnerResult = {
        status: result.status,
        signal: result.signal,
    };
    if (result.error !== undefined) {
        runnerResult.error = result.error;
    }
    return runnerResult;
};

export type AffectedUnitExecutionStatus = 'success' | 'failure' | 'not-applicable' | 'full' | 'error';

export type AffectedUnitExecutionResult = {
    exitCode: number;
    status: AffectedUnitExecutionStatus;
    summary: string;
    annotations: string[];
};

type ValidatedPlanReason = { code: string; path?: string; detail?: string };

type ValidatedAffectedUnitPlan = {
    outcome: AffectedUnitOutcome;
    base: string;
    head: string;
    checkout: string;
    selectedSpecs: string[];
    selectedCount: number;
    reasons: ValidatedPlanReason[];
};

type RunnerAnalysis = {
    succeeded: boolean;
    exitCode: number;
    detail: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function errorDetail(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function oneLine(text: string): string {
    return text.replaceAll(/\s+/gu, ' ').trim();
}

function workflowCommandData(text: string): string {
    return text.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
}

function renderAnnotation(level: 'notice' | 'warning' | 'error', message: string): string {
    return `::${level} title=${AFFECTED_UNIT_EXECUTION_TITLE}::${workflowCommandData(oneLine(message))}`;
}

function readPlanManifest(root: string): Record<string, unknown> {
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
    if (value === 'affected' || value === 'full' || value === 'not-applicable' || value === 'error') {
        return value;
    }
    throw new AffectedUnitExecutionError(
        'plan-outcome-invalid',
        `expected outcome affected, full, not-applicable or error; received ${String(value)}`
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

function validateSelection(
    outcome: AffectedUnitOutcome,
    selectedSpecs: readonly string[],
    selectedCount: number
): void {
    if (outcome === 'affected') {
        if (selectedSpecs.length === 0) {
            throw new AffectedUnitExecutionError(
                'plan-selection-empty',
                'outcome affected requires a non-empty selectedSpecs list'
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
        return;
    }
    if (selectedSpecs.length !== 0 || selectedCount !== 0) {
        throw new AffectedUnitExecutionError(
            'plan-selection-invalid',
            `outcome ${outcome} requires an empty selectedSpecs list and selectedCount 0`
        );
    }
}

function validatePlan(
    raw: Record<string, unknown>,
    root: string,
    env: Readonly<Record<string, string | undefined>>
): ValidatedAffectedUnitPlan {
    if (raw.version !== 1) {
        throw new AffectedUnitExecutionError('plan-version', `expected version 1, received ${String(raw.version)}`);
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
    readNullableCount(raw.totalUnitSpecs, 'totalUnitSpecs');
    readNullableCount(raw.skippedCount, 'skippedCount');
    validateEngines(raw.engines);
    validateScopeExclusions(raw.scopeExclusions);
    validateLimitations(raw.limitations);
    const selectedSpecs = readSelectedSpecs(raw.selectedSpecs);
    const selectedCount = readSelectedCount(raw.selectedCount);
    validateSelection(outcome, selectedSpecs, selectedCount);

    return { outcome, base, head, checkout, selectedSpecs, selectedCount, reasons };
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

function collectibleUnitSpecPaths(root: string): string[] {
    let output: string;
    try {
        output = git(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']);
    } catch (error) {
        throw new AffectedUnitExecutionError(
            'spec-collection-enumeration-failed',
            `could not enumerate collectible specs with git ls-files: ${errorDetail(error)}`
        );
    }
    const collectible = new Set<string>();
    for (const path of output.split('\0')) {
        if (
            path !== '' &&
            specFilePattern.test(path) &&
            !e2eSpecPattern.test(path) &&
            !vitestExcludePrefixes.some((prefix) => path.startsWith(prefix))
        ) {
            collectible.add(path);
        }
    }
    return [...collectible];
}

function assertSelectedSpecsCollected(selectedSpecs: readonly string[], collectibleSpecs: readonly string[]): void {
    const collectible = new Set(collectibleSpecs);
    for (const spec of selectedSpecs) {
        if (!collectible.has(spec)) {
            throw new AffectedUnitExecutionError(
                'spec-not-collected',
                `selected spec ${JSON.stringify(spec)} is not in the collectible unit spec set of tracked or untracked non-ignored files matching Vitest collection patterns`
            );
        }
    }
}

function assertNoUnselectedCollectiblePrefixCollision(
    selectedSpecs: readonly string[],
    collectibleSpecs: readonly string[]
): void {
    const selected = new Set(selectedSpecs);
    const unselected = collectibleSpecs
        .filter((spec) => !selected.has(spec))
        .map((spec) => ({ spec, lowercased: spec.toLocaleLowerCase() }));
    for (const selectedSpec of selectedSpecs) {
        const selectedLowercased = selectedSpec.toLocaleLowerCase();
        const collisions = unselected
            .filter((candidate) => candidate.lowercased.includes(selectedLowercased))
            .map((candidate) => candidate.spec)
            .sort(compareText);
        if (collisions.length > 0) {
            const collisionList = collisions.map((collision) => JSON.stringify(collision)).join(', ');
            throw new AffectedUnitExecutionError(
                'spec-prefix-collision',
                `selected spec ${JSON.stringify(selectedSpec)} is embedded in unselected collectible spec ${collisionList}; Vitest file filters match lowercased path substrings, so an unselected spec could be collected`
            );
        }
    }
}

function assertNoSiblingPrefixCollision(canonicalRoot: string, spec: string, selectedSpecs: ReadonlySet<string>): void {
    const directory = dirname(join(canonicalRoot, spec));
    const selectedBase = basename(spec);
    let entries: Dirent[];
    try {
        entries = readdirSync(directory, { withFileTypes: true });
    } catch (error) {
        throw new AffectedUnitExecutionError(
            'spec-directory-unreadable',
            `could not inspect ${JSON.stringify(dirname(spec))}: ${errorDetail(error)}`
        );
    }
    const collisions = entries
        .filter(
            (entry) =>
                entry.name !== selectedBase &&
                entry.name.toLocaleLowerCase().startsWith(selectedBase.toLocaleLowerCase())
        )
        .filter((entry) => {
            if (selectedSpecs.has(join(dirname(spec), entry.name).split(sep).join('/'))) {
                return false;
            }
            if (entry.isDirectory() || entry.isSymbolicLink()) {
                return true;
            }
            return specFilePattern.test(entry.name) && !e2eSpecPattern.test(entry.name);
        })
        .map((entry) => entry.name)
        .sort(compareText);
    if (collisions.length > 0) {
        throw new AffectedUnitExecutionError(
            'spec-prefix-collision',
            `selected spec ${JSON.stringify(spec)} is a path prefix of sibling ${collisions
                .map((name) => JSON.stringify(name))
                .join(', ')}; Vitest file filters match substrings, so an unselected spec could be collected`
        );
    }
}

function resolveSelectedSpecPaths(root: string, selectedSpecs: readonly string[]): string[] {
    const canonicalRoot = realpathSync(root);
    const collectibleSpecs = collectibleUnitSpecPaths(root);
    const selectedSpecSet = new Set(selectedSpecs);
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
        absoluteSpecs.push(resolve(root, spec));
    }
    assertSelectedSpecsCollected(selectedSpecs, collectibleSpecs);
    for (const spec of selectedSpecs) {
        assertNoSiblingPrefixCollision(canonicalRoot, spec, selectedSpecSet);
    }
    assertNoUnselectedCollectiblePrefixCollision(selectedSpecs, collectibleSpecs);
    return absoluteSpecs;
}

function errorCodeOf(error: Error): string | undefined {
    if ('code' in error) {
        const code: unknown = error.code;
        if (typeof code === 'string') {
            return code;
        }
    }
    return undefined;
}

function formatRunnerError(error: Error): string {
    const code = errorCodeOf(error);
    if (code !== undefined && code !== '' && !error.message.includes(code) && !error.message.startsWith(code)) {
        return `${code}: ${error.message}`;
    }
    return error.message;
}

function analyzeRunnerResult(result: AffectedUnitRunnerResult): RunnerAnalysis {
    if (result.error !== undefined) {
        if (errorCodeOf(result.error) === 'ETIMEDOUT') {
            return {
                succeeded: false,
                exitCode: 1,
                detail: `runner timed out after ${AFFECTED_UNIT_RUNNER_TIMEOUT_MS} ms`,
            };
        }
        return {
            succeeded: false,
            exitCode: 1,
            detail: `runner could not complete: ${formatRunnerError(result.error)}`,
        };
    }
    if (result.signal !== null) {
        return {
            succeeded: false,
            exitCode: 1,
            detail: `runner terminated by signal ${result.signal}`,
        };
    }
    if (result.status === null) {
        return {
            succeeded: false,
            exitCode: 1,
            detail: 'runner exited without an exit status',
        };
    }
    if (result.status === 0) {
        return {
            succeeded: true,
            exitCode: 0,
            detail: 'selected unit specs passed with exit status 0',
        };
    }
    return {
        succeeded: false,
        exitCode: result.status,
        detail: `selected unit specs failed with exit status ${result.status}`,
    };
}

function runSelectedSpecs(
    root: string,
    absoluteSpecs: readonly string[],
    env: Readonly<Record<string, string | undefined>>,
    runner: AffectedUnitRunner
): AffectedUnitRunnerResult {
    const runnerEnv: NodeJS.ProcessEnv = {
        ...process.env,
        ...env,
        VITEST_MAX_WORKERS: String(AFFECTED_UNIT_MAX_WORKERS),
    };
    const args = ['test:run', ...absoluteSpecs, `--maxWorkers=${AFFECTED_UNIT_MAX_WORKERS}`];
    const options: AffectedUnitRunnerOptions = {
        cwd: root,
        stdio: 'inherit',
        env: runnerEnv,
        timeout: AFFECTED_UNIT_RUNNER_TIMEOUT_MS,
        shell: false,
    };
    try {
        return runner('pnpm', args, options);
    } catch (error) {
        return {
            status: null,
            signal: null,
            error: error instanceof Error ? error : new Error(String(error)),
        };
    }
}

function summaryStart(headingLabel: string): string[] {
    return [`## ${AFFECTED_UNIT_EXECUTION_TITLE} — ${headingLabel}`, '', NON_GATING_NOTE, ''];
}

function finishSummary(lines: readonly string[]): string {
    return `${lines.join('\n')}\n`;
}

function planIdentityLines(plan: ValidatedAffectedUnitPlan): string[] {
    return [`- **Base:** \`${plan.base}\``, `- **Head:** \`${plan.head}\``, `- **Checkout:** \`${plan.checkout}\``];
}

function reasonLine(reason: ValidatedPlanReason): string {
    const path = reason.path === undefined ? '' : ` \`${reason.path}\``;
    const detail = reason.detail === undefined ? '' : ` — ${oneLine(reason.detail)}`;
    return `- \`${reason.code}\`${path}${detail}`;
}

function reasonSection(reasons: readonly ValidatedPlanReason[]): string[] {
    if (reasons.length === 0) {
        return [];
    }
    const lines = ['', '### Plan reasons', ''];
    for (const reason of reasons) {
        lines.push(reasonLine(reason));
    }
    return lines;
}

function reasonsText(reasons: readonly ValidatedPlanReason[]): string {
    return reasons
        .map((reason) => {
            const path = reason.path === undefined ? '' : ` ${reason.path}`;
            const detail = reason.detail === undefined ? '' : ` — ${oneLine(reason.detail)}`;
            return `${reason.code}${path}${detail}`;
        })
        .join(', ');
}

function rejectionResult(error: unknown): AffectedUnitExecutionResult {
    const failure =
        error instanceof AffectedUnitExecutionError
            ? error
            : new AffectedUnitExecutionError('internal-error', errorDetail(error));
    const summary = finishSummary([
        ...summaryStart('plan rejected (fail closed)'),
        '- **Status:** plan validation failed',
        '- **Tests run:** none',
        '- **Result:** the sealed plan was not accepted. This job fails closed: no unit tests were run and no full suite was launched.',
        `- **Error:** \`${failure.code}\` — ${oneLine(failure.message)}`,
        '',
    ]);
    return {
        exitCode: 1,
        status: 'error',
        summary,
        annotations: [
            renderAnnotation(
                'error',
                `Plan rejected (${failure.code}): ${failure.message}. Fail closed: no unit tests were run and no full suite was launched.`
            ),
        ],
    };
}

function notApplicableResult(plan: ValidatedAffectedUnitPlan): AffectedUnitExecutionResult {
    const summary = finishSummary([
        ...summaryStart('not applicable'),
        '- **Outcome:** `not-applicable`',
        '- **Tests run:** none',
        '- **Result:** no v1 `src/**` unit input changed. The step exits 0 without running tests; this is not a passing test result and no full-suite or coverage claim is made.',
        ...planIdentityLines(plan),
        '',
    ]);
    return {
        exitCode: 0,
        status: 'not-applicable',
        summary,
        annotations: [
            renderAnnotation('notice', 'No v1 src unit input changed; not-applicable. No unit tests were run.'),
        ],
    };
}

function fullResult(plan: ValidatedAffectedUnitPlan): AffectedUnitExecutionResult {
    const detail = reasonsText(plan.reasons);
    const annotationMessage =
        detail === ''
            ? 'Full fallback required. Fail closed: no unit tests were run and no full suite was launched. Nightly remains the complete unit-suite and coverage authority.'
            : `Full fallback required (${detail}). Fail closed: no unit tests were run and no full suite was launched. Nightly remains the complete unit-suite and coverage authority.`;
    const summary = finishSummary([
        ...summaryStart('full fallback required (fail closed)'),
        '- **Outcome:** `full`',
        '- **Tests run:** none',
        '- **Result:** the plan requires a full-suite fallback. This non-gating job fails closed: no unit tests were run and no full suite was launched. Nightly remains the complete unit-suite and coverage authority.',
        ...planIdentityLines(plan),
        ...reasonSection(plan.reasons),
        '',
    ]);
    return {
        exitCode: 1,
        status: 'full',
        summary,
        annotations: [renderAnnotation('error', annotationMessage)],
    };
}

function errorOutcomeResult(plan: ValidatedAffectedUnitPlan): AffectedUnitExecutionResult {
    const detail = reasonsText(plan.reasons);
    const annotationMessage =
        detail === ''
            ? 'Plan reported an error. Fail closed: no unit tests were run and no full suite was launched.'
            : `Plan reported an error (${detail}). Fail closed: no unit tests were run and no full suite was launched.`;
    const summary = finishSummary([
        ...summaryStart('plan error (fail closed)'),
        '- **Outcome:** `error`',
        '- **Tests run:** none',
        '- **Result:** the plan reported an error. This job fails closed: no unit tests were run and no full suite was launched.',
        ...planIdentityLines(plan),
        ...reasonSection(plan.reasons),
        '',
    ]);
    return {
        exitCode: 1,
        status: 'error',
        summary,
        annotations: [renderAnnotation('error', annotationMessage)],
    };
}

function affectedResult(
    plan: ValidatedAffectedUnitPlan,
    absoluteSpecs: readonly string[],
    analysis: RunnerAnalysis
): AffectedUnitExecutionResult {
    const passed = analysis.succeeded;
    const summary = finishSummary([
        ...summaryStart(passed ? 'selected specs passed' : 'selected specs failed'),
        '- **Outcome:** `affected`',
        `- **Tests run:** ${absoluteSpecs.length} selected v1 unit specs from the sealed plan`,
        `- **Workers:** ${AFFECTED_UNIT_MAX_WORKERS} (runner argument and VITEST_MAX_WORKERS)`,
        `- **Runner result:** ${analysis.detail}`,
        `- **Exit code:** ${analysis.exitCode}`,
        ...planIdentityLines(plan),
        passed
            ? '- **Result:** the selected unit specs passed (exit status 0). This is a selected run, not a full-suite result, and makes no coverage claim.'
            : '- **Result:** the selected unit tests failed or could not run. This non-gating job fails visibly; no full suite ran and no coverage claim is made.',
        '',
    ]);
    const annotationMessage = passed
        ? `Selected ${absoluteSpecs.length} affected unit specs passed (exit status 0). Non-gating: this selected run makes no full-suite or coverage claim; Nightly remains the complete unit-suite and coverage authority.`
        : `Selected affected unit tests failed: ${analysis.detail}. This non-gating job fails visibly; no full suite ran and no coverage claim is made.`;
    return {
        exitCode: analysis.exitCode,
        status: passed ? 'success' : 'failure',
        summary,
        annotations: [renderAnnotation(passed ? 'notice' : 'error', annotationMessage)],
    };
}

/** Validate the sealed plan and execute only an affected selection. */
export function executeAffectedUnitPlan(
    root: string,
    env: Readonly<Record<string, string | undefined>>,
    runner: AffectedUnitRunner = spawnSyncAffectedUnitRunner
): AffectedUnitExecutionResult {
    let plan: ValidatedAffectedUnitPlan;
    try {
        plan = validatePlan(readPlanManifest(root), root, env);
    } catch (error) {
        return rejectionResult(error);
    }

    if (plan.outcome === 'not-applicable') {
        return notApplicableResult(plan);
    }
    if (plan.outcome === 'full') {
        return fullResult(plan);
    }
    if (plan.outcome === 'error') {
        return errorOutcomeResult(plan);
    }

    let absoluteSpecs: string[];
    try {
        absoluteSpecs = resolveSelectedSpecPaths(root, plan.selectedSpecs);
    } catch (error) {
        return rejectionResult(error);
    }
    const runnerResult = runSelectedSpecs(root, absoluteSpecs, env, runner);
    return affectedResult(plan, absoluteSpecs, analyzeRunnerResult(runnerResult));
}

function main(): void {
    const result = executeAffectedUnitPlan(process.cwd(), process.env);
    if (process.env.GITHUB_STEP_SUMMARY) {
        appendFileSync(process.env.GITHUB_STEP_SUMMARY, result.summary);
    }
    for (const annotation of result.annotations) {
        console.log(annotation);
    }
    console.log(result.summary);
    process.exitCode = result.exitCode;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    try {
        main();
    } catch (error) {
        console.error(error);
        process.exitCode = 1;
    }
}
