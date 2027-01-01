import { type LoopSlot } from '../../stores/loopStationStore';

/**
 * Formats a beat position as `"<bar>.<beat>"`. Extracted from
 * `LoopStationPanel` (F10) so `formatLoopProgress` — the one function whose
 * call count actually scales with per-frame ticking — can be spied on from a
 * test without spying on the whole panel module.
 */
export function formatBarBeat(positionBeats: number, numerator: number): string {
    if (numerator <= 0) {
        return '1.1';
    }
    const safeBeat = Math.max(0, positionBeats);
    const bar = Math.floor(safeBeat / numerator) + 1;
    const beat = Math.floor(safeBeat % numerator) + 1;
    return `${bar}.${beat}`;
}

function toOneDecimal(value: number): number {
    return Math.round(value * 10) / 10;
}

/** A loop's own length: in bars when it is a whole number of them, else in beats, and nothing while unset. */
export function formatLoopLength(lengthBeats: number, beatsPerBar: number | null): string {
    if (lengthBeats <= 0) {
        return '';
    }
    const beats = toOneDecimal(lengthBeats);
    if (beats === 0) {
        return '< 0.1 beats';
    }
    if (beatsPerBar !== null && Number.isFinite(beatsPerBar) && beatsPerBar > 0) {
        // Rounded alike, since a bar of five sixteenths is itself 1.25 beats.
        const bars = Math.round(beats / beatsPerBar);
        if (bars > 0 && toOneDecimal(bars * beatsPerBar) === beats) {
            return bars === 1 ? '1 bar' : `${bars} bars`;
        }
    }
    return beats === 1 ? '1 beat' : `${beats} beats`;
}

/** Formats a loop slot's playhead position relative to its own loop length. */
export function formatLoopProgress(slot: LoopSlot, positionBeats: number, numerator: number): string {
    if (slot.lengthBeats <= 0) {
        return `—`;
    }
    const localBeat = ((positionBeats % slot.lengthBeats) + slot.lengthBeats) % slot.lengthBeats;
    return formatBarBeat(localBeat, numerator);
}
