import { getEnvelope } from '../../stores/gainEnvelopeStore';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';

/**
 * Pre-flight check for gain-envelope replay handlers: refuses MIDI clips with
 * `no-write` and rejects guarded replays whose target clip and envelope are
 * absent (e.g. clip deleted via `removeClip`) with `conflict`. Leaves
 * uninitialized unit-mocked `trackStore` (`null`) and store-only envelope tests
 * untouched.
 */
export function preflightGainEnvelopeClip(
    clipId: string,
    isGuarded: boolean
): { status: 'no-write' } | { status: 'conflict' } | null {
    const trackState = getTrackStoreState();
    if (!trackState) {
        return null;
    }
    const clip = trackState.tracks.flatMap((track) => track.clips).find((candidate) => candidate.id === clipId);
    if (clip?.type === 'midi') {
        return { status: 'no-write' };
    }
    if (!clip && isGuarded && getEnvelope(clipId) === undefined) {
        return { status: 'conflict' };
    }
    return null;
}
