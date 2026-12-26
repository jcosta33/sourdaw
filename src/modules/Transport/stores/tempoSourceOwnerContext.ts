import { isRecord } from '#/utils/structuralEquality';

export type RawSources = { readonly tracks?: unknown; readonly takeLanes?: unknown };

export type TempoSourceOwner =
    | {
          readonly kind: 'clip';
          readonly trackId: string;
          readonly collection: 'active' | 'alternative';
          readonly alternativeId: string;
          readonly clipId: string;
      }
    | { readonly kind: 'take'; readonly trackId: string; readonly laneId: string; readonly takeId: string }
    | {
          readonly kind: 'region';
          readonly trackId: string;
          readonly laneId: string;
          readonly takeId: string;
          readonly startBeat: number;
          readonly endBeat: number;
      }
    | {
          readonly kind: 'gap';
          readonly trackId: string;
          readonly laneId: string;
          readonly clipId: string;
          readonly startBeat: number;
          readonly endBeat: number;
      };
export type SourceOwnerValue =
    { readonly present: false } | { readonly present: true; readonly value: Readonly<Record<string, unknown>> };
type LaneOwner = Exclude<TempoSourceOwner, { readonly kind: 'clip' }>;
type Group = {
    readonly owner: TempoSourceOwner;
    readonly parentIndex: number;
    readonly alternativeIndex: number | undefined;
    readonly rows: unknown[];
    readonly keys: (string | null)[];
};

function sourceLaneField(owner: LaneOwner): 'takes' | 'activeCompRegions' | 'baseGapAudioSources' {
    if (owner.kind === 'take') {
        return 'takes';
    }
    if (owner.kind === 'region') {
        return 'activeCompRegions';
    }
    return 'baseGapAudioSources';
}

function idKey(id: unknown): string | null {
    if (typeof id !== 'string') {
        return null;
    }
    return JSON.stringify([id]);
}

function intervalKey(id: unknown, start: unknown, end: unknown): string | null {
    if (
        typeof id !== 'string' ||
        typeof start !== 'number' ||
        typeof end !== 'number' ||
        Number.isNaN(start) ||
        Number.isNaN(end)
    ) {
        return null;
    }
    return JSON.stringify([id, String(start), String(end)]);
}

function rowKey(row: unknown, owner: TempoSourceOwner): string | null {
    if (!isRecord(row)) {
        return null;
    }
    if (owner.kind === 'clip' || owner.kind === 'take') {
        return idKey(row.id);
    }
    const id = owner.kind === 'region' ? row.takeId : row.clipId;
    return intervalKey(id, row.startBeat, row.endBeat);
}

function ownerKey(owner: TempoSourceOwner): string | null {
    if (owner.kind === 'clip') {
        return idKey(owner.clipId);
    }
    if (owner.kind === 'take') {
        return idKey(owner.takeId);
    }
    const id = owner.kind === 'region' ? owner.takeId : owner.clipId;
    return intervalKey(id, owner.startBeat, owner.endBeat);
}

function uniqueIndexes(
    rows: readonly unknown[],
    key: (row: Record<string, unknown>) => string | null
): Map<string, number> {
    const result = new Map<string, number>();
    for (const [index, row] of rows.entries()) {
        if (!isRecord(row)) {
            continue;
        }
        const id = key(row);
        if (id !== null) {
            result.set(id, result.has(id) ? -1 : index);
        }
    }
    return result;
}

function groupId(owner: TempoSourceOwner): string {
    if (owner.kind === 'clip') {
        return JSON.stringify(['clip', owner.trackId, owner.collection, owner.alternativeId]);
    }
    return JSON.stringify([owner.kind, owner.trackId, owner.laneId]);
}

type OwnerState<Context extends RawSources> = {
    readonly context: Context;
    readonly original?: OwnerState<Context>;
    readonly readField?: (row: Readonly<Record<string, unknown>>, field: string) => unknown;
    readonly trackSlot: Record<string, unknown> | null;
    readonly laneSlot: Record<string, unknown> | null;
    readonly tracks: readonly unknown[] | null;
    readonly lanes: readonly unknown[] | null;
    trackIndexes?: Map<string, number>;
    laneIndexes?: Map<string, number>;
    readonly groups: Map<string, Group | null>;
    readonly alternativeIndexes: Map<number, Map<string, number>>;
};

type ClipOwner = Extract<TempoSourceOwner, { readonly kind: 'clip' }>;

function sourceGroup(
    owner: TempoSourceOwner,
    parentIndex: number,
    rows: readonly unknown[],
    alternativeIndex?: number
): Group {
    const copy = [...rows];
    return {
        owner,
        parentIndex,
        alternativeIndex,
        rows: copy,
        keys: copy.map((row) => rowKey(row, owner)),
    };
}

function locateClip(state: OwnerState<RawSources>, owner: ClipOwner): Group | null {
    const { tracks } = state;
    if (!tracks) {
        return null;
    }
    state.trackIndexes ??= uniqueIndexes(tracks, (row) => {
        const id = row.id;
        return typeof id === 'string' ? id : null;
    });
    const parentIndex = state.trackIndexes.get(owner.trackId) ?? -1;
    const track = parentIndex >= 0 ? tracks[parentIndex] : undefined;
    if (!isRecord(track)) {
        return null;
    }
    if (owner.collection === 'active') {
        if (track.activeAlternativeId !== owner.alternativeId || !Array.isArray(track.clips)) {
            return null;
        }
        return sourceGroup(owner, parentIndex, track.clips);
    }
    return locateInactiveClip(state, owner, parentIndex, track);
}

function locateInactiveClip(
    state: OwnerState<RawSources>,
    owner: ClipOwner,
    parentIndex: number,
    track: Record<string, unknown>
): Group | null {
    if (track.activeAlternativeId === owner.alternativeId || !Array.isArray(track.alternatives)) {
        return null;
    }
    let matches = state.alternativeIndexes.get(parentIndex);
    if (!matches) {
        matches = uniqueIndexes(track.alternatives, (row) => {
            const id = row.id;
            return typeof id === 'string' ? id : null;
        });
        state.alternativeIndexes.set(parentIndex, matches);
    }
    const alternativeIndex = matches.get(owner.alternativeId) ?? -1;
    const alternative: unknown = alternativeIndex >= 0 ? track.alternatives[alternativeIndex] : undefined;
    if (!isRecord(alternative) || !Array.isArray(alternative.clips)) {
        return null;
    }
    return sourceGroup(owner, parentIndex, alternative.clips, alternativeIndex);
}

function locateLane(state: OwnerState<RawSources>, owner: LaneOwner): Group | null {
    const { lanes } = state;
    if (!lanes) {
        return null;
    }
    state.laneIndexes ??= uniqueIndexes(lanes, (row) => {
        const trackId = row.trackId;
        const id = row.id;
        if (typeof trackId !== 'string' || typeof id !== 'string') {
            return null;
        }
        return JSON.stringify([trackId, id]);
    });
    const parentIndex = state.laneIndexes.get(JSON.stringify([owner.trackId, owner.laneId])) ?? -1;
    const lane = parentIndex >= 0 ? lanes[parentIndex] : undefined;
    if (!isRecord(lane)) {
        return null;
    }
    const field = sourceLaneField(owner);
    if (owner.kind === 'gap' && !Object.hasOwn(lane, field)) {
        return sourceGroup(owner, parentIndex, []);
    }
    const rows = lane[field];
    if (!Array.isArray(rows)) {
        return null;
    }
    return sourceGroup(owner, parentIndex, rows);
}

function locate(state: OwnerState<RawSources>, owner: TempoSourceOwner): Group | null {
    const id = groupId(owner);
    if (state.groups.has(id)) {
        return state.groups.get(id) ?? null;
    }
    let group: Group | null;
    if (state.original) {
        const original = locate(state.original, owner);
        group = original ? { ...original, rows: original.rows.slice(), keys: original.keys.slice() } : null;
    } else if (owner.kind === 'clip') {
        group = locateClip(state, owner);
    } else {
        group = locateLane(state, owner);
    }
    state.groups.set(id, group);
    return group;
}

function find(group: Group, owner: TempoSourceOwner): number | null {
    const key = ownerKey(owner);
    if (key === null) {
        return -1;
    }
    const index = group.keys.indexOf(key);
    if (index !== -1 && group.keys.includes(key, index + 1)) {
        return null;
    }
    return index;
}

function read(
    state: OwnerState<RawSources>,
    owner: TempoSourceOwner
): Readonly<Record<string, unknown>> | null | undefined {
    const group = locate(state, owner);
    if (!group) {
        return undefined;
    }
    const index = find(group, owner);
    if (index === null) {
        return undefined;
    }
    if (index === -1) {
        return null;
    }
    const row = group.rows[index];
    return isRecord(row) ? row : undefined;
}

function replacementRow(
    old: Readonly<Record<string, unknown>> | null,
    fields: readonly string[],
    target: SourceOwnerValue,
    readField: (row: Readonly<Record<string, unknown>>, field: string) => unknown
): Record<string, unknown> {
    const replacement: Record<string, unknown> = {};
    if (old) {
        for (const field of Object.keys(old)) {
            if (!fields.includes(field)) {
                replacement[field] = readField(old, field);
            }
        }
    }
    if (target.present) {
        Object.assign(replacement, target.value);
    }
    return replacement;
}

function insertProjectedRow(group: Group, owner: TempoSourceOwner, replacement: Record<string, unknown>): void {
    let destination = -1;
    if (owner.kind === 'region' || owner.kind === 'gap') {
        destination = group.rows.findIndex(
            (row) =>
                isRecord(row) &&
                (owner.kind === 'region' || row.clipId === owner.clipId) &&
                typeof row.startBeat === 'number' &&
                row.startBeat > owner.startBeat
        );
    }
    if (destination < 0) {
        destination = group.rows.length;
    }
    group.rows.splice(destination, 0, replacement);
    group.keys.splice(destination, 0, rowKey(replacement, owner));
}

function replace(
    state: OwnerState<RawSources>,
    owner: TempoSourceOwner,
    fields: readonly string[],
    target: SourceOwnerValue
): boolean {
    const group = locate(state, owner);
    if (!group) {
        return false;
    }
    const index = find(group, owner);
    if (index === null) {
        return false;
    }
    const old = index < 0 ? null : group.rows[index];
    if (old !== null && !isRecord(old)) {
        return false;
    }
    const replacement = replacementRow(old, fields, target, state.readField ?? ((row, field) => row[field]));
    if (target.present) {
        if (index < 0) {
            insertProjectedRow(group, owner, replacement);
        } else {
            group.rows[index] = replacement;
            group.keys[index] = rowKey(replacement, owner);
        }
    } else if (index >= 0) {
        group.rows.splice(index, 1);
        group.keys.splice(index, 1);
    }
    return true;
}

function projectClipGroup(track: unknown, group: Group, owner: ClipOwner): Record<string, unknown> | null {
    if (!isRecord(track)) {
        return null;
    }
    if (owner.collection === 'active') {
        return { ...track, clips: group.rows };
    }
    if (!Array.isArray(track.alternatives) || group.alternativeIndex === undefined) {
        return null;
    }
    const alternatives: unknown[] = track.alternatives.slice();
    const alternative: unknown = alternatives[group.alternativeIndex];
    if (!isRecord(alternative)) {
        return null;
    }
    alternatives[group.alternativeIndex] = { ...alternative, clips: group.rows };
    return { ...track, alternatives };
}

type ParentCopies = { tracks: unknown[] | undefined; lanes: unknown[] | undefined };

function applyClipGroup(state: OwnerState<RawSources>, copies: ParentCopies, group: Group, owner: ClipOwner): boolean {
    if (!state.tracks || !state.trackSlot) {
        return false;
    }
    copies.tracks ??= state.tracks.slice();
    const track = projectClipGroup(copies.tracks[group.parentIndex], group, owner);
    if (!track) {
        return false;
    }
    copies.tracks[group.parentIndex] = track;
    return true;
}

function applyLaneGroup(state: OwnerState<RawSources>, copies: ParentCopies, group: Group, owner: LaneOwner): boolean {
    if (!state.lanes || !state.laneSlot) {
        return false;
    }
    copies.lanes ??= state.lanes.slice();
    const lane = copies.lanes[group.parentIndex];
    if (!isRecord(lane)) {
        return false;
    }
    copies.lanes[group.parentIndex] = { ...lane, [sourceLaneField(owner)]: group.rows };
    return true;
}

function finish<Context extends RawSources>(state: OwnerState<Context>): Context | null {
    const copies: ParentCopies = { tracks: undefined, lanes: undefined };
    for (const group of state.groups.values()) {
        if (!group) {
            continue;
        }
        const owner = group.owner;
        if (owner.kind === 'clip') {
            if (!applyClipGroup(state, copies, group, owner)) {
                return null;
            }
        } else if (!applyLaneGroup(state, copies, group, owner)) {
            return null;
        }
    }
    let result = state.context;
    if (copies.tracks && state.trackSlot) {
        result = { ...result, tracks: { ...state.trackSlot, tracks: copies.tracks } };
    }
    if (copies.lanes && state.laneSlot) {
        result = { ...result, takeLanes: { ...state.laneSlot, lanes: copies.lanes } };
    }
    return result;
}

export function createTempoSourceOwnerContext<Context extends RawSources>(context: Context) {
    const trackSlot = isRecord(context.tracks) ? context.tracks : null;
    const laneSlot = isRecord(context.takeLanes) ? context.takeLanes : null;
    const state: OwnerState<Context> = {
        context,
        trackSlot,
        laneSlot,
        tracks: Array.isArray(trackSlot?.tracks) ? trackSlot.tracks : null,
        lanes: Array.isArray(laneSlot?.lanes) ? laneSlot.lanes : null,
        groups: new Map(),
        alternativeIndexes: new Map(),
    };
    return {
        read: (owner: TempoSourceOwner) => read(state, owner),
        fork: (readField: (row: Readonly<Record<string, unknown>>, field: string) => unknown) => {
            const projected: OwnerState<Context> = {
                ...state,
                original: state,
                readField,
                groups: new Map(),
                alternativeIndexes: new Map(),
            };
            return {
                replace: (owner: TempoSourceOwner, fields: readonly string[], target: SourceOwnerValue) =>
                    replace(projected, owner, fields, target),
                finish: () => finish(projected),
            };
        },
    };
}
