import { getObjectId } from '@automerge/automerge';

import { detachAutomergeJsonValue } from '#/infra/store/storage/automergeStorageJsonValue';
import { type AutomergeStorageOptions } from '#/infra/store/storage/automergeStorageTypes';
import { AutomergeStorageWriteConflictError } from '#/infra/store/storage/createAutomergeStorage';
import { captureProjectRootIdentity } from '#/modules/CrdtDocument/useCases';
import { isRecord, valuesEqual } from '#/utils/structuralEquality';

import { type AutomationLane, type AutomationPoint } from '../models/Automation';
import { type GainRecordingLaneIdentity } from '../models/AutomationRecordingHistory';

import { readAutomationWritePassComp } from './readAutomationWritePassComp';

type AutomationStoreState = { lanes: AutomationLane[] };

type LaneCapture = {
    points: AutomationPoint[];
    comp: AutomationStoreState['lanes'][number]['writePassComp'] | null;
};
type CompoundWrite = { pin: GainRecordingLaneIdentity; before: LaneCapture | null; after: LaneCapture | null };
type RecordingWrite = {
    before: AutomationStoreState['lanes'][number];
    after: AutomationStoreState['lanes'][number];
    pin: GainRecordingLaneIdentity;
};
type Hooks = Pick<
    AutomergeStorageOptions<AutomationStoreState, CompoundWrite[]>,
    'readRawCrdtValues' | 'mutateCrdtWithMetadata' | 'writeMetadata' | 'validateBeforeMutation'
>;
type PointParser = (point: unknown) => point is AutomationPoint;
type ValidationInput = Parameters<NonNullable<Hooks['validateBeforeMutation']>>[0];
type Mutation = Extract<NonNullable<Hooks['mutateCrdtWithMetadata']>, { withoutDecodedAuthority: unknown }>;
type MutationInput = Parameters<Mutation['withoutDecodedAuthority']>[0];

function captureLane(lane: AutomationStoreState['lanes'][number] | undefined): LaneCapture | null {
    if (lane === undefined) {
        return null;
    }
    return { points: structuredClone(lane.points), comp: structuredClone(lane.writePassComp ?? null) };
}

function withoutComp(state: AutomationStoreState): AutomationStoreState;
function withoutComp(state: Partial<AutomationStoreState> | null): Partial<AutomationStoreState> | null;
function withoutComp(state: Partial<AutomationStoreState> | null): Partial<AutomationStoreState> | null {
    if (!state?.lanes) {
        return state;
    }
    return {
        ...state,
        lanes: state.lanes.map((lane) => {
            const { writePassComp: _comp, ...copy } = lane;
            return copy;
        }),
    };
}

function combineRecordingWrites(current: CompoundWrite[] | null, captured: CompoundWrite[]): CompoundWrite[] {
    const combined = new Map((current ?? []).map((write) => [write.pin.laneId, write]));
    for (const write of captured) {
        const previous = combined.get(write.pin.laneId);
        if (previous && (!valuesEqual(previous.after, write.before) || !valuesEqual(previous.pin, write.pin))) {
            throw new AutomergeStorageWriteConflictError('Recorded automation changed between compound writes.');
        }
        combined.set(write.pin.laneId, { ...write, before: previous === undefined ? write.before : previous.before });
    }
    return [...combined.values()];
}

function hasRecordingAuthority(lane: unknown, pin: GainRecordingLaneIdentity): lane is Record<string, unknown> {
    return (
        isRecord(lane) &&
        typeof pin.laneObjectId === 'string' &&
        pin.rootIdentity === captureProjectRootIdentity() &&
        getObjectId(lane) === pin.laneObjectId
    );
}

function validateRecordingWrites({ doc, key, metadata }: ValidationInput, isPoint: PointParser): void {
    if (!metadata) {
        return;
    }
    const raw = doc[key];
    const lanes: unknown[] = isRecord(raw) && Array.isArray(raw.lanes) ? raw.lanes : [];
    for (const write of metadata) {
        const matches = lanes.filter((lane) => isRecord(lane) && lane.id === write.pin.laneId);
        const lane = matches[0];
        if (matches.length !== 1 || !hasRecordingAuthority(lane, write.pin)) {
            throw new AutomergeStorageWriteConflictError('The recorded automation owner changed before publication.');
        }
        const actual = {
            points: detachAutomergeJsonValue(lane.points),
            comp: readAutomationWritePassComp(lane, isPoint) ?? null,
        };
        if (!valuesEqual(actual, write.before)) {
            throw new AutomergeStorageWriteConflictError('The recorded automation lane changed before publication.');
        }
    }
}

function readRawValues(document: Readonly<Record<string, unknown>>, key: string, isPoint: PointParser) {
    const raw = document[key];
    if (raw === undefined) {
        return undefined;
    }
    if (!isRecord(raw) || !Array.isArray(raw.lanes)) {
        return [raw];
    }
    if (!raw.lanes.some((lane: unknown) => isRecord(lane) && lane.writePassComp !== undefined)) {
        return [raw];
    }
    const lanes = raw.lanes.map((lane: unknown) => {
        if (!isRecord(lane)) {
            return lane;
        }
        const comp = readAutomationWritePassComp(lane, isPoint);
        return comp === undefined ? lane : { ...lane, writePassComp: comp };
    });
    return [{ ...raw, lanes }];
}

function baseCompForLane(baseValue: Partial<AutomationStoreState> | null, laneId: string) {
    return baseValue?.lanes?.find((lane) => lane.id === laneId)?.writePassComp;
}

function settleChangedComp(input: MutationInput, value: AutomationStoreState): void {
    const { doc, key, baseValue } = input;
    const raw = doc[key];
    if (!isRecord(raw) || !Array.isArray(raw.lanes)) {
        throw new Error('Automation storage lost its lane collection during a write.');
    }
    for (const lane of value.lanes) {
        const baseComp = baseCompForLane(baseValue, lane.id);
        if (valuesEqual(baseComp, lane.writePassComp)) {
            continue;
        }
        const matches = raw.lanes.filter((candidate: unknown) => isRecord(candidate) && candidate.id === lane.id);
        if (matches.length > 1) {
            throw new Error('Automation storage contains duplicate lane identities.');
        }
        const target: unknown = matches[0];
        if (!isRecord(target)) {
            continue;
        }
        if (lane.writePassComp === undefined) {
            delete target.writePassComp;
        } else {
            target.writePassComp = detachAutomergeJsonValue(lane.writePassComp);
        }
    }
}

function reconcileWithoutDecodedAuthority(input: MutationInput): void {
    const { value, baseValue, reconcile } = input;
    if (value === null) {
        reconcile(null, baseValue);
        return;
    }
    if (
        !value.lanes.some((lane) => lane.writePassComp !== undefined) &&
        !baseValue?.lanes?.some((lane) => lane.writePassComp !== undefined)
    ) {
        reconcile(value, baseValue);
        return;
    }
    const nextWithoutComp = withoutComp(value);
    reconcile(nextWithoutComp, withoutComp(baseValue));
    settleChangedComp(input, value);
}

export function createAutomationWritePassStorageHooks(isPoint: PointParser) {
    let recordingIntent: CompoundWrite[] | null = null;
    const options: Hooks = {
        writeMetadata: {
            captureMode: 'operation',
            capture: () => recordingIntent,
            reduce: ({ current, captured }) => combineRecordingWrites(current, captured),
        },
        validateBeforeMutation: (input) => validateRecordingWrites(input, isPoint),
        readRawCrdtValues: (document, key) => readRawValues(document, key, isPoint),
        mutateCrdtWithMetadata: {
            withoutDecodedAuthority: reconcileWithoutDecodedAuthority,
        },
    };
    return {
        options,
        withRecordingWrite({ before, after, pin }: RecordingWrite, write: () => void): void {
            if (before.id !== pin.laneId || after.id !== pin.laneId) {
                throw new AutomergeStorageWriteConflictError('The recorded automation owner does not match its lane.');
            }
            const previous = recordingIntent;
            recordingIntent = [{ pin: structuredClone(pin), before: captureLane(before), after: captureLane(after) }];
            try {
                write();
            } finally {
                recordingIntent = previous;
            }
        },
    };
}
