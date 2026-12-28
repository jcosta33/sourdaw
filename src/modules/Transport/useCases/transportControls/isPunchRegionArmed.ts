import { type TransportState } from '../../models/TransportState';

/** Automatic punch is enabled and its region is well formed. */
export function isPunchRegionArmed(
    transport: Pick<TransportState, 'punchInEnabled' | 'punchInBeat' | 'punchOutBeat'>
): boolean {
    return transport.punchInEnabled && transport.punchInBeat < transport.punchOutBeat;
}
