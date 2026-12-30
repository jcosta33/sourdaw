import { detachAutomergeJsonValue } from '#/infra/store/storage/automergeStorageJsonValue';
import { AutomergeStorageWriteConflictError } from '#/infra/store/storage/createAutomergeStorage';
import { type AutomergeStorageOptions } from '#/infra/store/storage/automergeStorageTypes';
import { isRecord, valuesEqual } from '#/utils/structuralEquality';

import { type AutomationPoint } from '../models/Automation';

import { type AutomationStoreState } from './automationStore';
import { readAutomationWritePassComp } from './readAutomationWritePassComp';

type LaneCapture = { points: AutomationPoint[]; comp: AutomationStoreState['lanes'][number]['writePassComp'] | null };
type CompoundWrite = { laneId: string; before: LaneCapture | null; after: LaneCapture | null };
type Hooks = Pick<AutomergeStorageOptions<AutomationStoreState, CompoundWrite[]>,
    'readRawCrdtValues' | 'mutateCrdtWithMetadata' | 'writeMetadata' | 'validateBeforeMutation'>;

function captureLane(lane: AutomationStoreState['lanes'][number] | undefined): LaneCapture | null {
    return lane === undefined ? null : { points: structuredClone(lane.points), comp: structuredClone(lane.writePassComp ?? null) };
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
            const copy = { ...lane };
            delete copy.writePassComp;
            return copy;
        }),
    };
}

export function createAutomationWritePassStorageHooks(
    isPoint: (point: unknown) => point is AutomationPoint
) {
    let recordingIntent: CompoundWrite[] | null = null;
    const options: Hooks = {
        writeMetadata: {
            captureMode: 'operation',
            capture: () => recordingIntent,
            reduce: ({ current, captured }) => {
                const combined = new Map((current ?? []).map((write) => [write.laneId, write]));
                for (const write of captured) {
                    const previous = combined.get(write.laneId);
                    if (previous && !valuesEqual(previous.after, write.before)) {
                        throw new AutomergeStorageWriteConflictError('Recorded automation changed between compound writes.');
                    }
                    combined.set(write.laneId, { ...write, before: previous === undefined ? write.before : previous.before });
                }
                return [...combined.values()];
            },
        },
        validateBeforeMutation: ({ doc, key, metadata }) => {
            if (!metadata) {
                return;
            }
            const raw = doc[key];
            const lanes: unknown[] = isRecord(raw) && Array.isArray(raw.lanes) ? raw.lanes : [];
            for (const write of metadata) {
                const matches = lanes.filter((lane) => isRecord(lane) && lane.id === write.laneId);
                const lane = matches[0];
                const actual = isRecord(lane) ? {
                    points: detachAutomergeJsonValue(lane.points),
                    comp: readAutomationWritePassComp(lane, isPoint) ?? null,
                } : null;
                if (matches.length > 1 || !valuesEqual(actual, write.before)) {
                    throw new AutomergeStorageWriteConflictError('The recorded automation lane changed before publication.');
                }
            }
        },
        readRawCrdtValues: (document, key) => {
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
        },
        mutateCrdtWithMetadata: {
            withoutDecodedAuthority: ({ doc, key, value, baseValue, reconcile }) => {
                if (value === null) {
                    reconcile(null, baseValue);
                    return;
                }
                if (!value.lanes.some((lane) => lane.writePassComp !== undefined) &&
                    !baseValue?.lanes?.some((lane) => lane.writePassComp !== undefined)) {
                    reconcile(value, baseValue);
                    return;
                }
                const nextWithoutComp = withoutComp(value);
                reconcile(nextWithoutComp, withoutComp(baseValue));
                const raw = doc[key];
                if (!isRecord(raw) || !Array.isArray(raw.lanes)) {
                    throw new Error('Automation storage lost its lane collection during a write.');
                }
                for (const lane of value.lanes) {
                    const base = baseValue?.lanes?.find((candidate) => candidate.id === lane.id);
                    if (valuesEqual(base?.writePassComp, lane.writePassComp)) {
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
            },
        },
    };
    return {
        options,
        withRecordingWrite(
            before: AutomationStoreState['lanes'][number],
            after: AutomationStoreState['lanes'][number],
            write: () => void
        ): void {
            const previous = recordingIntent;
            recordingIntent = [{ laneId: before.id, before: captureLane(before), after: captureLane(after) }];
            try {
                write();
            } finally {
                recordingIntent = previous;
            }
        },
    };
}
