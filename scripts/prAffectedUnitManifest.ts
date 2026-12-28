import { manifestDigestMatches } from './prManifestDigest.ts';
import { canonicalChangedRecords, normalizeDiffSummary, type ChangedRecord } from './prValidationScopeCheckout.ts';

import type { AffectedUnitPlanManifest, AffectedUnitReason } from './prAffectedUnitContract.ts';

const SHA_PATTERN = /^[a-f0-9]{40}$/u;
const CHANGED_STATUS_PATTERN = /^(?:[AMDUT]|[RC]\d+)$/u;

export class AffectedUnitPlanFailure extends Error {
    readonly reason: AffectedUnitReason;

    constructor(reason: AffectedUnitReason) {
        super(reason.detail ?? reason.code);
        this.name = 'AffectedUnitPlanFailure';
        this.reason = reason;
    }
}

export type ValidatedScopeManifest = {
    base: string;
    head: string;
    checkout: string;
    changes: ChangedRecord[];
    diffSummary: string[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isSafeRepoRelativePath(path: string): boolean {
    if (path === '' || path.startsWith('/') || path.includes('\\') || path.includes('\0')) {
        return false;
    }
    for (const character of path) {
        const codePoint = character.codePointAt(0);
        if (codePoint === undefined || codePoint < 32 || codePoint === 127) {
            return false;
        }
    }
    return path.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

function invalidManifest(detail: string): AffectedUnitPlanFailure {
    return new AffectedUnitPlanFailure({ code: 'scope-manifest-invalid', detail });
}

function readManifestSha(value: unknown, field: string): string {
    if (typeof value !== 'string' || !SHA_PATTERN.test(value)) {
        throw invalidManifest(`${field} must be a 40-character lowercase SHA`);
    }
    return value;
}

/** Validate the trusted v2 scope artifact; any failure is an `error` outcome, never "no changes". */
export function validateValidationScopeManifest(raw: unknown): ValidatedScopeManifest {
    if (!isRecord(raw)) {
        throw invalidManifest('manifest must be a JSON object');
    }
    if (raw.version !== 2) {
        throw new AffectedUnitPlanFailure({
            code: 'scope-manifest-version',
            detail: `expected version 2, received ${String(raw.version)}`,
        });
    }
    if (!manifestDigestMatches(raw)) {
        throw new AffectedUnitPlanFailure({ code: 'scope-manifest-digest-mismatch' });
    }

    const base = readManifestSha(raw.base, 'base');
    const head = readManifestSha(raw.head, 'head');
    const checkout = readManifestSha(raw.checkout, 'checkout');
    if (!Array.isArray(raw.changes) || raw.changes.length === 0) {
        throw invalidManifest('changes must be a non-empty array');
    }
    const changes: ChangedRecord[] = [];
    for (const entry of raw.changes) {
        if (!isRecord(entry) || typeof entry.path !== 'string' || typeof entry.status !== 'string') {
            throw invalidManifest('each change must be a { path, status } record');
        }
        if (!isSafeRepoRelativePath(entry.path)) {
            throw new AffectedUnitPlanFailure({ code: 'scope-manifest-unsafe-path', detail: entry.path });
        }
        if (!CHANGED_STATUS_PATTERN.test(entry.status)) {
            throw new AffectedUnitPlanFailure({
                code: 'scope-manifest-invalid-status',
                path: entry.path,
                detail: entry.status,
            });
        }
        changes.push({ path: entry.path, status: entry.status });
    }
    if (!Array.isArray(raw.diffSummary) || raw.diffSummary.some((line) => typeof line !== 'string')) {
        throw invalidManifest('diffSummary must be an array of strings');
    }

    return {
        base,
        head,
        checkout,
        changes: canonicalChangedRecords(changes),
        diffSummary: normalizeDiffSummary(raw.diffSummary.join('\n')),
    };
}

export type AffectedUnitPlanRun = { manifest: AffectedUnitPlanManifest; exitCode: 0 | 1 };

export function isInvalidEnvironmentSha(env: Readonly<Record<string, string | undefined>>, key: string): boolean {
    const value = env[key];
    return typeof value !== 'string' || value === '' || !SHA_PATTERN.test(value);
}

function oneLine(text: string): string {
    return text.replaceAll(/\s+/gu, ' ').trim();
}

function outputValue(value: number | null): string {
    return value === null ? '' : String(value);
}

export function renderAffectedUnitOutputs(manifest: AffectedUnitPlanManifest): string {
    return [
        `outcome=${manifest.outcome}`,
        `selectedCount=${outputValue(manifest.selectedCount)}`,
        `totalUnitSpecs=${outputValue(manifest.totalUnitSpecs)}`,
        `skippedCount=${outputValue(manifest.skippedCount)}`,
        '',
    ].join('\n');
}

function reasonLine(reason: AffectedUnitReason): string {
    const path = reason.path === undefined ? '' : ` \`${reason.path}\``;
    const detail = reason.detail === undefined ? '' : ` — ${oneLine(reason.detail)}`;
    return `- \`${reason.code}\`${path}${detail}`;
}

export function renderAffectedUnitStepSummary(manifest: AffectedUnitPlanManifest): string {
    const lines: string[] = [];
    lines.push('## Affected unit selection — non-gating');
    lines.push('');
    lines.push(
        '**Non-gating job:** this job is not in `validation-gate`/Gate and cannot block a merge. For outcome `affected`, the execution step runs only the specs selected in this sealed plan. `not-applicable` runs no tests; `full` and `error` fail closed and launch no full suite. A passing selected run makes no full-suite or coverage claim; Nightly remains the complete unit-suite and coverage authority.'
    );
    lines.push('');
    lines.push(`- **Outcome:** \`${manifest.outcome}\``);
    lines.push(
        `- **Selected:** ${outputValue(manifest.selectedCount)} of ${outputValue(manifest.totalUnitSpecs)} v1 unit specs`
    );
    lines.push(`- **Skipped by this plan:** ${outputValue(manifest.skippedCount)}`);
    lines.push(`- **Base:** \`${manifest.base}\``);
    lines.push(`- **Head:** \`${manifest.head}\``);
    lines.push(`- **Checkout:** \`${manifest.checkout}\``);
    lines.push(`- **Engines:** vitest ${manifest.engines.vitest}, vite ${manifest.engines.vite}`);
    if (manifest.outcome === 'not-applicable') {
        lines.push('');
        lines.push(
            'No v1 `src/**` unit input changed. The execution step runs no unit tests and exits 0; this is not a passing test result.'
        );
    } else if (manifest.outcome === 'full') {
        lines.push('');
        lines.push(
            'A full-suite safety fallback is required. The execution step fails closed: it runs no unit tests and launches no full suite.'
        );
    } else if (manifest.outcome === 'error') {
        lines.push('');
        lines.push(
            'The plan reported an error. The execution step fails closed: it runs no unit tests, launches no full suite, and the condition is not converted into a fallback or a pass.'
        );
    }
    lines.push('');
    lines.push('### Reasons');
    lines.push('');
    if (manifest.reasons.length === 0) {
        lines.push('- None.');
    } else {
        for (const reason of manifest.reasons) {
            lines.push(reasonLine(reason));
        }
    }
    if (manifest.scopeExclusions.length > 0) {
        lines.push('');
        lines.push('### Scope exclusions');
        lines.push('');
        for (const exclusion of manifest.scopeExclusions) {
            lines.push(`- \`${exclusion.path}\` — ${exclusion.reason}`);
        }
    }
    lines.push('');
    lines.push('### Known limits');
    lines.push('');
    for (const limitation of manifest.limitations) {
        lines.push(`- ${limitation}`);
    }
    lines.push('');
    return `${lines.join('\n')}\n`;
}

function workflowCommandData(text: string): string {
    return text.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
}

export function renderAffectedUnitAnnotations(manifest: AffectedUnitPlanManifest): string[] {
    const title = 'Affected unit tests (non-gating)';
    const reasons = manifest.reasons
        .map((reason) => (reason.path === undefined ? reason.code : `${reason.code} ${reason.path}`))
        .join(', ');
    if (manifest.outcome === 'error') {
        const detail = manifest.reasons.map((reason) => reason.detail ?? reason.code).join('; ');
        return [
            `::error title=${title}::${workflowCommandData(oneLine(detail))} Fail closed: the execution step runs no unit tests and launches no full suite.`,
        ];
    }
    if (manifest.outcome === 'full') {
        return [
            `::warning title=${title}::Full fallback required (${workflowCommandData(oneLine(reasons))}). The execution step fails closed: no unit tests will run and no full suite will be launched.`,
        ];
    }
    if (manifest.outcome === 'not-applicable') {
        return [`::notice title=${title}::No v1 src unit input changed; not-applicable. No unit tests will run.`];
    }
    return [
        `::notice title=${title}::Selected ${manifest.selectedCount} of ${outputValue(manifest.totalUnitSpecs)} v1 unit specs (${workflowCommandData(oneLine(reasons))}). The execution step runs only these selected specs. Non-gating: a passing selected run makes no full-suite or coverage claim; Nightly remains the complete unit-suite and coverage authority.`,
    ];
}
