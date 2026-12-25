/**
 * Why a control of the Modulation tab has no effect on the sound now, each null while it has one. Read from
 * `voice.rs`.
 */
import { isAboveEngineFloor } from '../../models/FermenterModulation';

export function seqRateReason(seqToPitch: number): string | null {
    return isAboveEngineFloor(seqToPitch) ? null : 'Rate has no effect while Pitch is at 0%.';
}

export function chaosSpeedReason(chaosAmount: number): string | null {
    return isAboveEngineFloor(chaosAmount) ? null : 'Speed has no effect while Amount is at 0%.';
}

export function glideModeReason(portamentoTime: number): string | null {
    return isAboveEngineFloor(portamentoTime) ? null : 'Glide mode has no effect while Time is off.';
}
