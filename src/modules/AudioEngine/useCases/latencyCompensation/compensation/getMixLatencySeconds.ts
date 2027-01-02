import { getMaxTrackLatency } from './getMaxTrackLatency';
import { type LatencyCompensationInput } from './LatencyCompensationInput';

/**
 * How late the whole mix is heard behind the raw transport clock, in seconds
 * (Master track included), used for recording latency compensation.
 *
 * Distinct from per-track playback [getCompensationDelay]: playback delays
 * each strip to match the deepest strip in the session, whereas recording
 * must rewind every captured event by the full delay of the mix the musician
 * is playing along to.
 */
export function getMixLatencySeconds(input?: LatencyCompensationInput): number {
    return getMaxTrackLatency(input) / 1000;
}
