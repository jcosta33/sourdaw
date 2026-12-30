import { detachAutomergeJsonValue } from '#/infra/store/storage/automergeStorageJsonValue';
import { type AutomergeStorageOptions } from '#/infra/store/storage/automergeStorageTypes';
import { isRecord, valuesEqual } from '#/utils/structuralEquality';

import { type AutomationPoint } from '../models/Automation';

import { type AutomationStoreState } from './automationStore';
import { readAutomationWritePassComp } from './readAutomationWritePassComp';

type Hooks = Pick<AutomergeStorageOptions<AutomationStoreState>, 'readRawCrdtValues' | 'mutateCrdtWithMetadata'>;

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
): Hooks {
    return {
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
}
