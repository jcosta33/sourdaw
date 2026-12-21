import { type MidiMappingScaleMode } from '../../stores/midiLearnStore';

function scaleLogPosition(t: number, min: number, max: number): number {
    if (min <= 0 || max <= 0 || !Number.isFinite(min) || !Number.isFinite(max)) {
        // Convex audio-pot taper when either endpoint touches or crosses zero
        // (e.g. trackGain [0, FADER_MAX_GAIN] or bipolar/inverted ranges):
        // stays low longer so equal MIDI steps cover more range up high.
        return min + t * t * (max - min);
    }

    if (t === 0) {
        return min;
    }
    if (t === 1) {
        return max;
    }

    // Geometric log curve whenever both endpoints are strictly positive
    // (ascending or descending), matching `RotaryKnob` and
    // `DeviceParameterControl` so equal CC steps cover equal ratios/octaves.
    return min * (max / min) ** t;
}

/**
 * Map a raw 7-bit MIDI value (0-127) into [min, max] using the given curve.
 * `linear` is the default and matches the historical behaviour; `log` applies
 * geometric logarithmic scaling `min * (max / min) ** t` whenever both
 * `min > 0` and `max > 0` (ascending or descending, matching on-screen log
 * knobs for Hz/time parameters) and falls back to the convex `t * t` audio-pot
 * taper when either endpoint is `<= 0` (such as track gain
 * `[0, FADER_MAX_GAIN]`); `exp` is the concave `sqrt(t)` inverse taper (more
 * range near the bottom). The normalised position is clamped to [0, 1] so
 * out-of-spec raw values can't push the result outside the target range.
 *
 * `normalized` overrides `raw / 127` for controllers that arrived as a 14-bit
 * MSB/LSB pair (audit MD-7): the caller has already resolved the position at
 * full resolution and `raw` is only its MSB, so re-deriving it here would throw
 * the extra 7 bits away. The curve and the clamp are unchanged either way.
 */
export function scaleMidiValue(
    raw: number,
    min: number,
    max: number,
    scaleMode: MidiMappingScaleMode = 'linear',
    normalized?: number
): number {
    const position = normalized ?? raw / 127;
    const t = Math.max(0, Math.min(1, position));
    switch (scaleMode) {
        case 'log':
            return scaleLogPosition(t, min, max);
        case 'exp':
            // Concave inverse taper: reaches higher faster, so equal MIDI
            // steps cover more range down low.
            return min + Math.sqrt(t) * (max - min);
        case 'linear':
        default:
            return min + t * (max - min);
    }
}
