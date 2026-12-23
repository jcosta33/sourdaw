import { type Clip } from '../../models/Track';

type CutEdgeFades = Partial<Pick<Clip, 'fadeInBeats' | 'fadeOutBeats'>>;

/** The fade fields a piece of a cut clip overrides: a cut edge has no fade. An edge the cut left alone keeps the clip's fade through the spread. */
export function cutEdgeFadeEntry(cut: { start: boolean; end: boolean }): CutEdgeFades {
    const entry: CutEdgeFades = {};
    if (cut.start) {
        entry.fadeInBeats = 0;
    }
    if (cut.end) {
        entry.fadeOutBeats = 0;
    }
    return entry;
}

/**
 * Drops `skipMicroFadeIn`/`skipMicroFadeOut` for any edge that was cut, without writing explicit
 * `false` or `undefined` keys onto the clip.
 */
export function stripCutEdgeMicroFades<T extends Pick<Clip, 'skipMicroFadeIn' | 'skipMicroFadeOut'>>(
    clip: T,
    cut: { start: boolean; end: boolean }
): T {
    const dropStart = cut.start && Object.hasOwn(clip, 'skipMicroFadeIn');
    const dropEnd = cut.end && Object.hasOwn(clip, 'skipMicroFadeOut');
    if (!dropStart && !dropEnd) {
        return clip;
    }
    const next = { ...clip };
    if (dropStart) {
        delete next.skipMicroFadeIn;
    }
    if (dropEnd) {
        delete next.skipMicroFadeOut;
    }
    return next;
}
