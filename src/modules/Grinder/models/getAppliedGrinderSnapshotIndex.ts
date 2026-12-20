import { isRecord } from '#/utils/structuralEquality';

import { type GrinderPatch, type GrinderSnapshot } from './GrinderPatch';
import { GRINDER_PROJECT_PARAM_KEYS } from './GrinderProjectParameterMap';

function matchesOverrides(patch: GrinderPatch, overrides: Record<string, unknown>): boolean {
    for (const [key, value] of Object.entries(overrides)) {
        if (!GRINDER_PROJECT_PARAM_KEYS.some((parameter) => parameter === key) || !Object.hasOwn(patch, key)) {
            return false;
        }
        const actual = patch[key as keyof GrinderPatch];
        if (
            typeof actual !== 'number' ||
            !Number.isFinite(actual) ||
            typeof value !== 'number' ||
            !Number.isFinite(value) ||
            actual !== value
        ) {
            return false;
        }
    }
    return true;
}

function matchesPedals(patch: GrinderPatch, base: GrinderPatch, bypasses: Record<string, unknown>): boolean {
    for (const [id, enabled] of Object.entries(bypasses)) {
        if (!id || typeof enabled !== 'boolean') {
            return false;
        }
        const pre = base.prePedals.filter((pedal) => pedal.id === id);
        const post = base.postPedals.filter((pedal) => pedal.id === id);
        if (pre.length + post.length !== 1) {
            return false;
        }
        const expected = pre[0] ?? post[0];
        const current = (pre.length === 1 ? patch.prePedals : patch.postPedals).filter((pedal) => pedal.id === id);
        if (
            current.length !== 1 ||
            !current.some((pedal) => pedal.type === expected?.type && pedal.enabled === enabled)
        ) {
            return false;
        }
    }
    return true;
}

function matchesSnapshot(patch: GrinderPatch, base: GrinderPatch, snapshot: GrinderSnapshot): boolean {
    if (!isRecord(snapshot.paramOverrides) || !isRecord(snapshot.bypassStates)) {
        return false;
    }
    if (Object.keys(snapshot.paramOverrides).length + Object.keys(snapshot.bypassStates).length === 0) {
        return false;
    }
    return matchesOverrides(patch, snapshot.paramOverrides) && matchesPedals(patch, base, snapshot.bypassStates);
}

export function getAppliedGrinderSnapshotIndex(patch: GrinderPatch, base: GrinderPatch): number | null {
    const ids = patch.snapshots.map((snapshot) => snapshot.id);
    if (ids.some((id) => typeof id !== 'string' || id.length === 0) || new Set(ids).size !== ids.length) {
        return null;
    }
    const matches = patch.snapshots.flatMap((snapshot, index) =>
        matchesSnapshot(patch, base, snapshot) ? [index] : []
    );
    return matches.length === 1 ? (matches[0] ?? null) : null;
}
