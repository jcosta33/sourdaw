import { isAudioSourceSnapshot, type AudioSourceSnapshot } from '#/utils/audioSourceTime';
import { isRecord, valuesEqual } from '#/utils/structuralEquality';
import { type TempoSourceClock } from '#/utils/tempoSourceClock';

import { type TempoAudioSourcePromotionSnapshot } from '../events/tempoAudioSourceSnapshots';

import {
    createTempoSourceOwnerContext,
    type SourceOwnerValue,
    type RawSources,
    type TempoSourceOwner,
} from './tempoSourceOwnerContext';

export type { TempoSourceClock } from '#/utils/tempoSourceClock';

export type TempoScalarTransition = {
    readonly tempoChangeId: string | null;
    readonly expectedBpm: number;
    readonly bpm: number;
};

export type TempoSourceClockPath = {
    readonly transitions: readonly TempoScalarTransition[];
    readonly before: readonly { readonly tempoChangeId: string | null; readonly tempo: number }[];
};

type RawClock = { readonly transport?: unknown; readonly tempoMap?: unknown };

export type TempoSourceOwnerWitness = {
    readonly rows: readonly {
        readonly owner: TempoSourceOwner;
        readonly fields: readonly string[];
        readonly before: SourceOwnerValue;
        readonly read: SourceOwnerValue;
        readonly after: SourceOwnerValue;
    }[];
};

type OwnerRequest = { readonly owner: TempoSourceOwner; readonly fields: readonly string[] };

/** Undefined is invalid location/ambiguity; null is an authenticated absent row. */
export function readTempoSourceOwner(
    context: RawSources,
    owner: TempoSourceOwner
): Readonly<Record<string, unknown>> | null | undefined {
    return createTempoSourceOwnerContext(context).read(owner);
}

const SOURCE_OWNER_STRING_FIELDS = new Set([
    'id',
    'trackId',
    'type',
    'audioBufferId',
    'fileId',
    'assetHash',
    'stretchMode',
    'clipId',
    'takeId',
]);
const SOURCE_OWNER_NUMBER_FIELDS = new Set([
    'startBeat',
    'endBeat',
    'audioOffsetBeats',
    'audioOffsetSeconds',
    'audioUnwrappedOffsetSeconds',
    'audioLoopStartSeconds',
    'audioLoopPassEntrySeconds',
    'audioLoopPassOriginBeat',
    'loopLength',
    'loopOriginBeat',
    'stretchRatio',
    'sourceOffsetBeats',
    'sourceOffsetSeconds',
    'passAnchorSeconds',
    'passDepthSeconds',
    'passSourceEndSeconds',
    'passOriginBeat',
    'passOriginSourceSeconds',
]);

function jsonNumber(value: number): number | null {
    return Number.isFinite(value) ? prefixNumber(value) : null;
}

function prefixNumber(value: number): number {
    return value === 0 ? 0 : value;
}

function projectAudioSourceSnapshot(value: AudioSourceSnapshot): AudioSourceSnapshot {
    return {
        startBeat: prefixNumber(value.startBeat),
        audioOffsetSeconds: prefixNumber(value.audioOffsetSeconds),
        audioLoopStartSeconds: prefixNumber(value.audioLoopStartSeconds),
        audioLoopPassEntrySeconds: prefixNumber(value.audioLoopPassEntrySeconds),
        audioLoopPassOriginBeat: prefixNumber(value.audioLoopPassOriginBeat),
        loopOriginBeat: prefixNumber(value.loopOriginBeat),
        loopLength: prefixNumber(value.loopLength),
    };
}

function projectSourceOwnerFields(
    row: Readonly<Record<string, unknown>>,
    fields: readonly string[],
    readField: (row: Readonly<Record<string, unknown>>, field: string) => unknown
): Readonly<Record<string, unknown>> | null {
    const selected: Record<string, unknown> = {};
    for (const field of fields) {
        const value = readField(row, field);
        if (value === undefined) {
            continue;
        }
        if (field === 'audioSource') {
            if (!isAudioSourceSnapshot(value)) {
                return null;
            }
            selected[field] = projectAudioSourceSnapshot(value);
        } else if (SOURCE_OWNER_STRING_FIELDS.has(field) && typeof value === 'string') {
            selected[field] = value;
        } else if (SOURCE_OWNER_NUMBER_FIELDS.has(field) && typeof value === 'number') {
            selected[field] = jsonNumber(value);
        } else if (field === 'loopEnabled' && typeof value === 'boolean') {
            selected[field] = value;
        } else {
            return null;
        }
    }
    return selected;
}

function captureOwnerRow(
    row: Readonly<Record<string, unknown>> | null | undefined,
    fields: readonly string[],
    readField: (row: Readonly<Record<string, unknown>>, field: string) => unknown = (source, field) => source[field]
): SourceOwnerValue | null {
    if (row === undefined) {
        return null;
    }
    if (row === null) {
        return { present: false };
    }
    const value = projectSourceOwnerFields(row, fields, readField);
    return value ? { present: true, value } : null;
}

export function captureTempoSourceOwnerValue(
    context: RawSources,
    owner: TempoSourceOwner,
    fields: readonly string[]
): SourceOwnerValue | null {
    return captureOwnerRow(readTempoSourceOwner(context, owner), fields);
}

export function captureTempoSourceOwnerValues(
    context: RawSources,
    requests: readonly OwnerRequest[]
): readonly (SourceOwnerValue | null)[] {
    const reader = createTempoSourceOwnerContext(context);
    return requests.map(({ owner, fields }) => captureOwnerRow(reader.read(owner), fields));
}

export function tempoSourceOwnerWitnessMatches(
    context: RawSources,
    witness: TempoSourceOwnerWitness,
    side: 'before' | 'read' | 'after'
): boolean {
    const values = captureTempoSourceOwnerValues(context, witness.rows);
    return witness.rows.every((row, index) => valuesEqual(values[index], row[side]));
}

/** Value-only source-input projection. A track guard requires its raw clip FROM;
 * other owners may match any captured programme state before a slot write. */
export function normalizeTempoSourceOwnerContext<Context extends RawSources>(
    context: Context,
    witness?: TempoSourceOwnerWitness,
    requireBeforeFor?: 'clip'
): Context | null {
    if (!witness || witness.rows.length === 0) {
        return context;
    }
    const original = createTempoSourceOwnerContext(context);
    const values = new WeakMap<Readonly<Record<string, unknown>>, Map<string, unknown>>();
    function readField(row: Readonly<Record<string, unknown>>, field: string): unknown {
        let fields = values.get(row);
        if (!fields) {
            fields = new Map();
            values.set(row, fields);
        }
        if (!fields.has(field)) {
            fields.set(field, row[field]);
        }
        return fields.get(field);
    }
    const projected = original.fork(readField);
    if (requireBeforeFor) {
        for (const row of witness.rows) {
            if (row.owner.kind === requireBeforeFor) {
                const actual = captureOwnerRow(original.read(row.owner), row.fields, readField);
                if (!valuesEqual(actual, row.before)) {
                    return null;
                }
            }
        }
    }
    for (const row of witness.rows) {
        if (requireBeforeFor !== row.owner.kind) {
            const actual = captureOwnerRow(original.read(row.owner), row.fields, readField);
            if (![row.before, row.read, row.after].some((value) => valuesEqual(actual, value))) {
                return null;
            }
        }
        if (!projected.replace(row.owner, row.fields, row.read)) {
            return null;
        }
    }
    return projected.finish();
}

export function readTempoSourceClockValue(context: RawClock, tempoChangeId: string | null): number | null {
    if (tempoChangeId === null) {
        const tempo = isRecord(context.transport) ? context.transport.tempo : null;
        return typeof tempo === 'number' && Number.isFinite(tempo) && tempo > 0 ? tempo : null;
    }
    const changes = isRecord(context.tempoMap) ? context.tempoMap.changes : null;
    if (!Array.isArray(changes)) {
        return null;
    }
    const rows = changes.filter((row) => isRecord(row) && row.id === tempoChangeId);
    const row: unknown = rows.length === 1 ? rows[0] : null;
    return isRecord(row) && typeof row.tempo === 'number' && Number.isFinite(row.tempo) && row.tempo > 0
        ? row.tempo
        : null;
}

function withRawTempo<Context extends RawClock>(
    context: Context,
    tempoChangeId: string | null,
    tempo: number
): Context | null {
    if (tempoChangeId === null) {
        return isRecord(context.transport) ? { ...context, transport: { ...context.transport, tempo } } : null;
    }
    if (!isRecord(context.tempoMap) || !Array.isArray(context.tempoMap.changes)) {
        return null;
    }
    return {
        ...context,
        tempoMap: {
            ...context.tempoMap,
            changes: context.tempoMap.changes.map((row: unknown) =>
                isRecord(row) && row.id === tempoChangeId ? { ...row, tempo } : row
            ),
        },
    };
}

/** Cross-slot source proofs may observe an owned clock slot before or after
 * its ordered writes. Scalar metadata independently authenticates raw FROM;
 * normalization never authorizes a replacement merely because it equals TO. */
export function normalizeTempoSourceClockContext<Context extends RawClock>(
    context: Context,
    target: TempoScalarTransition,
    path?: TempoSourceClockPath
): Context | null {
    if (!path) {
        const tempo = readTempoSourceClockValue(context, target.tempoChangeId);
        if (tempo === target.expectedBpm || tempo === target.bpm) {
            return withRawTempo(context, target.tempoChangeId, target.expectedBpm);
        }
        return null;
    }
    const values = new Map<string | null, number[]>();
    for (const transition of path.transitions) {
        if (![transition.expectedBpm, transition.bpm].every((tempo) => Number.isFinite(tempo) && tempo > 0)) {
            return null;
        }
        const prior = values.get(transition.tempoChangeId);
        if (prior && prior[prior.length - 1] !== transition.expectedBpm) {
            return null;
        }
        const sequence = prior ? prior.slice() : [transition.expectedBpm];
        sequence.push(transition.bpm);
        values.set(transition.tempoChangeId, sequence);
    }
    if (
        path.before.length !== values.size ||
        new Set(path.before.map((row) => row.tempoChangeId)).size !== values.size
    ) {
        return null;
    }
    if (
        !path.transitions.some((row) => valuesEqual(row, target)) ||
        path.before.find((row) => row.tempoChangeId === target.tempoChangeId)?.tempo !== target.expectedBpm
    ) {
        return null;
    }
    let normalized = context;
    for (const before of path.before) {
        const allowed = values.get(before.tempoChangeId);
        const actual = readTempoSourceClockValue(context, before.tempoChangeId);
        if (!allowed || actual === null || !allowed.includes(actual) || !allowed.includes(before.tempo)) {
            return null;
        }
        const next = withRawTempo(normalized, before.tempoChangeId, before.tempo);
        if (!next) {
            return null;
        }
        normalized = next;
    }
    return normalized;
}

/** Each expected row claims one distinct equal actual row, so a repeated row
 * cannot stand in for a different one. */
function sameRowsIgnoringOrder(expected: readonly unknown[], actual: readonly unknown[]): boolean {
    if (expected.length !== actual.length) {
        return false;
    }
    const claimed = new Set<number>();
    for (const row of expected) {
        const match = actual.findIndex((candidate, index) => !claimed.has(index) && valuesEqual(candidate, row));
        if (match === -1) {
            return false;
        }
        claimed.add(match);
    }
    return true;
}

export function tempoSourcePromotionsEqual(
    actual: TempoAudioSourcePromotionSnapshot,
    expected: TempoAudioSourcePromotionSnapshot
): boolean {
    return (['clips', 'takes', 'regions', 'gaps'] as const).every((field) =>
        sameRowsIgnoringOrder(expected[field], actual[field])
    );
}

/** An ordered scalar prefix changes only its actual named rows or base value. */
export function projectTempoSourceClock(
    clock: TempoSourceClock,
    transitions: readonly TempoScalarTransition[]
): TempoSourceClock | null {
    let result = clock;
    for (const transition of transitions) {
        if (!Number.isFinite(transition.bpm) || transition.bpm <= 0) {
            return null;
        }
        if (transition.tempoChangeId === null) {
            if (result.tempo !== transition.expectedBpm) {
                return null;
            }
            result = { ...result, tempo: transition.bpm };
            continue;
        }
        const matches = result.changes.filter((row) => row.id === transition.tempoChangeId);
        if (matches.length !== 1 || matches[0]!.tempo !== transition.expectedBpm) {
            return null;
        }
        result = {
            ...result,
            changes: result.changes.map((row) =>
                row.id === transition.tempoChangeId ? { ...row, tempo: transition.bpm } : row
            ),
        };
    }
    return result;
}

export { isTempoAudioSourcePromotion } from './isTempoAudioSourcePromotion';
