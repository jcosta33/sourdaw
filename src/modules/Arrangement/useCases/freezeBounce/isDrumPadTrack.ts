import { resolveToasterPadBinding } from '#/modules/AudioEngine/useCases';

export const DRUM_PAD_TRACK_RENDER_REFUSAL_MESSAGE =
    'Drum pad tracks cannot be frozen, bounced, or consolidated on their own because their sound is produced by their parent drum track. Export stems or render the full mix instead.';

export function isDrumPadTrack(
    tracks: readonly Parameters<typeof resolveToasterPadBinding>[0][number][],
    trackId: string
): boolean {
    return resolveToasterPadBinding(tracks, trackId) !== undefined;
}
