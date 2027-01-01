import { type MusicalLength, formatMeasuredMusicalLength } from '../../models/MusicalPositionFormat';

/** Format a measured musical length. */
export function formatMusicalLengthParts(parts: MusicalLength): string {
    return formatMeasuredMusicalLength(parts);
}
