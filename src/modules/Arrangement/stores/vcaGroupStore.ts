/**
 * VCA group store.
 *
 * §202.1 — prior to this file using \`createStore\`, the VCA groups lived
 * in a bare module-level \`let\` array, so inspector components reading
 * \`getVcaGroupsState()\` during render had no reactive subscription —
 * creating or renaming a VCA group left the dropdown options stale. The
 * store is now HMR-safe as well (§14.1 pattern).
 */

import { createStore } from '#/infra/store/createStore';
import { createAutomergeStorage } from '#/infra/store/storage/createAutomergeStorage';
import { type Store } from '#/infra/store/types';

import { type Track } from '../models/Track';

const DOC_PREFIX_ROOT = 'root';

export type VcaGroup = {
    id: string;
    name: string;
    gain: number;
    muted: boolean;
    trackIds: string[];
};

export type VcaGroupState = { groups: VcaGroup[] };

export const defaultVcaGroupState: VcaGroupState = { groups: [] };

export function getVcaGroupsState(): VcaGroup[] {
    return vcaGroupStore.value?.groups ?? [];
}

export function setVcaGroupsState(groups: VcaGroup[]): void {
    vcaGroupStore.set({ groups });
}

function isVcaGroup(value: unknown): value is VcaGroup {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return false;
    }
    if (!('id' in value) || typeof value.id !== 'string' || value.id.length === 0) {
        return false;
    }
    if (!('name' in value) || typeof value.name !== 'string') {
        return false;
    }
    if (!('muted' in value) || typeof value.muted !== 'boolean') {
        return false;
    }
    if (!('gain' in value) || typeof value.gain !== 'number' || !Number.isFinite(value.gain)) {
        return false;
    }
    if (!('trackIds' in value) || !Array.isArray(value.trackIds)) {
        return false;
    }
    return value.trackIds.every((trackId) => typeof trackId === 'string');
}

const VCA_GROUP_KEYS = ['id', 'name', 'gain', 'muted', 'trackIds'] as const;

/**
 * Decode persisted VCA groups from a project file or from the `vcaGroups`
 * document slot — one decoder, so the two load paths cannot drift.
 *
 * A group that does not decode is dropped rather than repaired: a member track
 * whose group vanished falls back to a multiplier of `1` in
 * {@link deriveVcaMultiplier}, which is the same unity fallback the loader
 * would otherwise reach by a slower route. Duplicated ids keep the first
 * occurrence, because `deriveVcaMultiplier` resolves by `find` and would
 * silently ignore the rest anyway.
 */
export function sanitizeVcaGroups(value: unknown): VcaGroup[] {
    if (!Array.isArray(value)) {
        return [];
    }

    const groups: VcaGroup[] = [];
    const seenIds = new Set<string>();
    for (const candidate of value) {
        if (!isVcaGroup(candidate) || seenIds.has(candidate.id)) {
            continue;
        }
        seenIds.add(candidate.id);
        groups.push({
            id: candidate.id,
            name: candidate.name,
            gain: candidate.gain,
            muted: candidate.muted,
            trackIds: [...candidate.trackIds],
        });
    }
    return groups;
}

function isExactVcaGroupState(value: unknown): value is VcaGroupState {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return false;
    }
    const keys = Object.keys(value);
    if (keys.length !== 1 || keys[0] !== 'groups') {
        return false;
    }
    if (!('groups' in value) || !Array.isArray(value.groups)) {
        return false;
    }

    const seenIds = new Set<string>();
    for (const candidate of value.groups) {
        if (!isVcaGroup(candidate) || seenIds.has(candidate.id)) {
            return false;
        }
        if (Object.keys(candidate).length !== VCA_GROUP_KEYS.length) {
            return false;
        }
        seenIds.add(candidate.id);
    }
    return true;
}

/**
 * Store-shaped decoder for the `vcaGroups` document slot.
 *
 * Returns the argument itself when it already decodes exactly, so `createStore`
 * sees an identical value and does not write a sanitized copy back over a
 * shared document. Anything else is rebuilt through {@link sanitizeVcaGroups},
 * which yields fresh arrays and therefore never aliases {@link
 * defaultVcaGroupState}.
 */
function sanitizeVcaGroupState(value: unknown): VcaGroupState {
    if (isExactVcaGroupState(value)) {
        return value;
    }
    if (value === null || typeof value !== 'object' || Array.isArray(value) || !('groups' in value)) {
        return { groups: [] };
    }
    return { groups: sanitizeVcaGroups(value.groups) };
}

export const vcaGroupStore: Store<VcaGroupState> = createStore<VcaGroupState>({
    storage: createAutomergeStorage<VcaGroupState>(DOC_PREFIX_ROOT, 'vcaGroups', {
        // A document without the `vcaGroups` slot resets the store to empty
        // rather than back-writing this replica's cache into the new document:
        // projection stays a pure reader (audit CC-2). Without it the outgoing
        // project's masters keep attenuating the incoming project's tracks.
        hydrateMissing: () => ({ groups: [] }),
    }),
    initialData: defaultVcaGroupState,
    sanitize: sanitizeVcaGroupState,
});

export function findActiveVcaTrack(
    vcaGroupId: string | null | undefined,
    tracks: readonly Track[] | undefined
): Track | undefined {
    if (!vcaGroupId || !tracks) {
        return undefined;
    }

    return tracks.find((candidate) => candidate.kind === 'vca' && !candidate.disabled && candidate.id === vcaGroupId);
}

export type DeriveVcaMultiplierInput = {
    /** The track's `vcaGroupId`; `null`/`undefined` means it belongs to no group. */
    vcaGroupId: string | null | undefined;
    groups: readonly VcaGroup[];
    /** Project tracks; when provided, canonical `kind === 'vca'` tracks take precedence over legacy `groups`. */
    tracks?: readonly Track[];
};

/**
 * The plain gain multiplier a track's VCA master contributes, or `1` when
 * the track is in no group (or names a disabled/missing VCA).
 *
 * Kept as a pure derivation over explicit inputs rather than a store read so
 * both runtimes can share it: live resolves it through `getEffectiveGain`, and
 * the offline render — which cannot import Arrangement's use cases without
 * closing an import cycle — reads the group/track lists and calls this directly.
 * One implementation, so a bounce cannot drift from what the mixer plays.
 */
export function deriveVcaMultiplier({ vcaGroupId, groups, tracks }: DeriveVcaMultiplierInput): number {
    if (!vcaGroupId) {
        return 1;
    }

    if (tracks) {
        const vcaTrack = tracks.find((candidate) => candidate.kind === 'vca' && candidate.id === vcaGroupId);
        if (vcaTrack) {
            if (vcaTrack.disabled) {
                return 1;
            }
            return Number.isFinite(vcaTrack.gain) && vcaTrack.gain >= 0 ? vcaTrack.gain : 1;
        }
    }

    const group = groups.find((candidate) => candidate.id === vcaGroupId);
    if (!group) {
        return 1;
    }

    return group.gain;
}
