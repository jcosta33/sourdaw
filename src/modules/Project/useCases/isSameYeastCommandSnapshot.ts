import { yeastGroundingPort } from '../ports/yeastGroundingPort';

export function isSameYeastCommandSnapshot(left: unknown, right: unknown): boolean {
    return yeastGroundingPort.sameSnapshot(left, right);
}
