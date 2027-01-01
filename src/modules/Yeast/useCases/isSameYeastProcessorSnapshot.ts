import { isSameYeastProcessorSnapshot as compareSnapshots } from '../models/YeastProcessorSnapshotComparison';

export function isSameYeastProcessorSnapshot(left: unknown, right: unknown): boolean {
    return compareSnapshots(left, right);
}
