import { type Clip } from '../../models/Track';

/**
 * Drops `skipMicroFadeIn`/`skipMicroFadeOut` for any edge that was cut, without writing explicit
 * `false` or `undefined` keys onto the clip.
 */
export function stripCutEdgeMicroFades<TClip extends Pick<Clip, 'skipMicroFadeIn' | 'skipMicroFadeOut'>>(
    clip: TClip,
    cut: { start: boolean; end: boolean }
): TClip {
    const dropStart = cut.start && Object.hasOwn(clip, 'skipMicroFadeIn');
    const dropEnd = cut.end && Object.hasOwn(clip, 'skipMicroFadeOut');
    if (!dropStart && !dropEnd) {
        return clip;
    }
    const next: TClip = Object.assign({}, clip);
    if (dropStart) {
        delete next.skipMicroFadeIn;
    }
    if (dropEnd) {
        delete next.skipMicroFadeOut;
    }
    return next;
}
