import { sendProofParam } from './helpers';

/** A/B comparison is a listening aid and never changes project truth. */
export function setProofAbCompare(deviceId: string, bypassed: boolean): void {
    sendProofParam(deviceId, 'ab_bypass', bypassed ? 1 : 0);
}
