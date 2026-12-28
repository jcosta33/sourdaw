import { yeastGroundingPort } from '../ports/yeastGroundingPort';

export function parseYeastCommandArpPattern(value: unknown) {
    return yeastGroundingPort.parsePattern(value);
}
