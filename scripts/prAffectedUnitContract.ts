import { EXISTING_RUNNER_EXCLUDED_UNIT_SPECS, type AffectedUnitEngineVersions } from './prAffectedUnitGraph.ts';
import {
    BASE_UNIT_SPEC_COST_MS,
    DEDICATED_AFFECTED_UNIT_SHARD_MS,
    MAX_AFFECTED_UNIT_SHARDS,
    SINGLE_SHARD_MAX_SPECS,
    TARGET_AFFECTED_UNIT_SHARD_MS,
    compareText,
    isolatedShardIndices,
    partitionAffectedUnitShards,
    shardNeedsIsolatedAccount,
    type AffectedUnitShard,
} from './prAffectedUnitShards.ts';
import { manifestDigest } from './prManifestDigest.ts';

import type { ChangedRecord } from './prValidationScopeCheckout.ts';

export {
    BASE_UNIT_SPEC_COST_MS,
    DEDICATED_AFFECTED_UNIT_SHARD_MS,
    MAX_AFFECTED_UNIT_SHARDS,
    SINGLE_SHARD_MAX_SPECS,
    TARGET_AFFECTED_UNIT_SHARD_MS,
    compareText,
    isolatedShardIndices,
    shardNeedsIsolatedAccount,
    type AffectedUnitShard,
};

export const PLAN_FILE_NAME = 'pr-affected-unit-scope.json';
export const SCOPE_MANIFEST_FILE_NAME = 'pr-validation-scope.json';
export const AFFECTED_UNIT_PLAN_VERSION = 3;

export type AffectedUnitOutcome = 'affected' | 'partial' | 'full' | 'not-applicable' | 'error';

export type AffectedUnitReasonCode =
    | 'change-status-not-modified'
    | 'diff-summary-change'
    | 'added-file-mode-unproven'
    | 'graph-path-unsupported'
    | 'global-config-input'
    | 'test-runner-input'
    | 'selector-self-change'
    | 'workflow-self-change'
    | 'existing-runner-excluded'
    | 'changed-spec-not-collected'
    | 'no-covering-spec'
    | 'no-selected-specs'
    | 'outside-v1-scope'
    | 'changed-spec-selected'
    | 'graph-affected'
    | 'path-trigger'
    | 'scope-manifest-unreadable'
    | 'scope-manifest-invalid'
    | 'scope-manifest-version'
    | 'scope-manifest-digest-mismatch'
    | 'scope-manifest-unsafe-path'
    | 'scope-manifest-invalid-status'
    | 'scope-base-mismatch'
    | 'scope-head-mismatch'
    | 'scope-checkout-mismatch'
    | 'scope-environment-missing'
    | 'scope-git-unavailable'
    | 'graph-open-failed'
    | 'graph-selection-failed'
    | 'internal-error';

export type AffectedUnitReason = {
    code: AffectedUnitReasonCode;
    path?: string;
    detail?: string;
};

export type AffectedUnitPlanIdentity = { base: string; head: string; checkout: string };

export type AffectedUnitPlanContent = {
    version: typeof AFFECTED_UNIT_PLAN_VERSION;
    outcome: AffectedUnitOutcome;
    reasons: AffectedUnitReason[];
    base: string;
    head: string;
    checkout: string;
    selectedSpecs: string[];
    selectedCount: number;
    affectedCount: number | null;
    totalUnitSpecs: number | null;
    skippedCount: number | null;
    shards: AffectedUnitShard[];
    engines: AffectedUnitEngineVersions;
    scopeExclusions: readonly { path: string; reason: string }[];
    limitations: readonly string[];
};

export type AffectedUnitPlanManifest = AffectedUnitPlanContent & { digest: string };

export type AffectedUnitPlanSource = AffectedUnitPlanIdentity & {
    changes: readonly ChangedRecord[];
    diffSummary: readonly string[];
};

export const AFFECTED_UNIT_SCOPE_EXCLUSIONS: readonly { path: string; reason: string }[] =
    EXISTING_RUNNER_EXCLUDED_UNIT_SPECS.map((path) => ({
        path,
        reason: 'already run by Nightly static checks; excluded from the selectable unit shard population',
    }));

export const AFFECTED_UNIT_V1_LIMITATIONS: readonly string[] = [
    'Changes to CSS under src/styles/ also select runtime dependents of the stylesheet reader. Per-file coverage still follows resolved graph edges. Other filesystem, subprocess and non-literal dynamic imports remain outside this selection.',
    'Type-only import edges are erased by Vite and are covered by test typechecking, not by this selection.',
    'Selection covers unit specs under src/** and scripts/** plus path-triggered repository-scanning specs; electron/** and tests/e2e/** specs themselves remain outside this plan.',
    'Per-source completeness follows the resolved runtime dependency graph; trigger files Vitest evaluates separately (for example snapshots and Vite `.env` files) are not in that index and are reported as coverage gaps rather than claimed covered.',
];

function compareReasons(left: AffectedUnitReason, right: AffectedUnitReason): number {
    return (
        compareText(left.path ?? '', right.path ?? '') ||
        compareText(left.code, right.code) ||
        compareText(left.detail ?? '', right.detail ?? '')
    );
}

/** Deterministic, de-duplicated reason order for both manifests. */
export function sortAffectedUnitReasons(reasons: readonly AffectedUnitReason[]): AffectedUnitReason[] {
    const seen = new Set<string>();
    const unique: AffectedUnitReason[] = [];
    for (const reason of reasons) {
        const key = JSON.stringify([reason.code, reason.path ?? '', reason.detail ?? '']);
        if (!seen.has(key)) {
            seen.add(key);
            unique.push(reason);
        }
    }
    return unique.sort(compareReasons);
}

function defaultAffectedCount(outcome: AffectedUnitOutcome, selectedCount: number): number | null {
    if (outcome === 'affected') {
        return selectedCount;
    }
    if (outcome === 'not-applicable') {
        return 0;
    }
    return null;
}

function assertAffectedCountInvariant(
    outcome: AffectedUnitOutcome,
    selectedCount: number,
    affectedCount: number | null
): void {
    if (outcome === 'affected' && affectedCount !== selectedCount) {
        throw new Error(`affected requires affectedCount ${selectedCount}, received ${String(affectedCount)}`);
    }
    if (outcome === 'partial' && (affectedCount === null || affectedCount < selectedCount)) {
        throw new Error(
            `partial requires affectedCount at least selectedCount ${selectedCount}, received ${String(affectedCount)}`
        );
    }
    if (outcome === 'not-applicable' && affectedCount !== null && affectedCount !== 0) {
        throw new Error(`not-applicable requires affectedCount null or 0, received ${String(affectedCount)}`);
    }
    if (outcome === 'full' && affectedCount !== null) {
        throw new Error(`full requires affectedCount null, received ${String(affectedCount)}`);
    }
}

export function makePlanContent(
    outcome: AffectedUnitOutcome,
    reasons: readonly AffectedUnitReason[],
    selectedSpecs: readonly string[],
    identity: AffectedUnitPlanIdentity,
    totalUnitSpecs: number | null,
    engines: AffectedUnitEngineVersions,
    affectedCount?: number | null
): AffectedUnitPlanContent {
    const keepsSelection = outcome === 'affected' || outcome === 'partial';
    const selected = keepsSelection ? [...new Set(selectedSpecs)].sort(compareText) : [];
    if (outcome === 'partial' && (affectedCount === undefined || affectedCount === null)) {
        throw new Error('partial requires the complete affected count');
    }
    const resolvedAffectedCount =
        affectedCount === undefined ? defaultAffectedCount(outcome, selected.length) : affectedCount;
    assertAffectedCountInvariant(outcome, selected.length, resolvedAffectedCount);
    return {
        version: AFFECTED_UNIT_PLAN_VERSION,
        outcome,
        reasons: sortAffectedUnitReasons(reasons),
        base: identity.base,
        head: identity.head,
        checkout: identity.checkout,
        selectedSpecs: selected,
        selectedCount: selected.length,
        affectedCount: resolvedAffectedCount,
        totalUnitSpecs,
        skippedCount: totalUnitSpecs === null ? null : totalUnitSpecs - selected.length,
        shards: keepsSelection ? partitionAffectedUnitShards(selected) : [],
        engines,
        scopeExclusions: AFFECTED_UNIT_SCOPE_EXCLUSIONS,
        limitations: AFFECTED_UNIT_V1_LIMITATIONS,
    };
}

export function sealAffectedUnitPlan(content: AffectedUnitPlanContent): AffectedUnitPlanManifest {
    return { ...content, digest: manifestDigest(content) };
}
