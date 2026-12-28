import { yeastGroundingPort } from '../ports/yeastGroundingPort';

export function isYeastCommandScalarValue(type: string, id: string, value: number): boolean {
    return yeastGroundingPort.validateScalar(type, id, value);
}
