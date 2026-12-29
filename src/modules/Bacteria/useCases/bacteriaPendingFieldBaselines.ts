import { type BacteriaModAssignment, type BacteriaSnapshot } from '../models/BacteriaPatch';

import { type captureBacteriaDeviceIncarnation } from './captureBacteriaDeviceIncarnation';

export type BacteriaFieldBaseline<T> = {
    value: T;
    current: T;
    authority: NonNullable<ReturnType<typeof captureBacteriaDeviceIncarnation>>;
};

export const bacteriaModBaselines = new Map<string, BacteriaFieldBaseline<BacteriaModAssignment[]>>();
export const bacteriaSnapshotBaselines = new Map<string, BacteriaFieldBaseline<BacteriaSnapshot[]>>();

export function ownsPendingBacteriaField(
    deviceId: string,
    field: 'modAssignments' | 'snapshots',
    current: BacteriaModAssignment[] | BacteriaSnapshot[]
): boolean {
    const baseline = field === 'modAssignments' ? bacteriaModBaselines.get(deviceId) : bacteriaSnapshotBaselines.get(deviceId);
    return baseline !== undefined && baseline.current === current && baseline.authority.matchesCommittedParameters({});
}
