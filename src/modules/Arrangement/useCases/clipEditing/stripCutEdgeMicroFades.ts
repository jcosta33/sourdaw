import { type Clip } from '../../models/Track';

type CutEdgeStripClip = Pick<
    Clip,
    | 'skipMicroFadeIn'
    | 'skipMicroFadeOut'
    | 'fadeInBeats'
    | 'fadeOutBeats'
    | 'fadeInStartGain'
    | 'fadeInEndGain'
    | 'fadeOutStartGain'
    | 'fadeOutEndGain'
>;

function resolveCutEdgeDrops(clip: CutEdgeStripClip, cut: { start: boolean; end: boolean }) {
    const dropFadeInEndpoints =
        cut.start &&
        clip.fadeInBeats <= 0 &&
        (Object.hasOwn(clip, 'fadeInStartGain') || Object.hasOwn(clip, 'fadeInEndGain'));
    const dropFadeOutEndpoints =
        cut.end &&
        clip.fadeOutBeats <= 0 &&
        (Object.hasOwn(clip, 'fadeOutStartGain') || Object.hasOwn(clip, 'fadeOutEndGain'));
    return {
        dropStart: cut.start && Object.hasOwn(clip, 'skipMicroFadeIn'),
        dropEnd: cut.end && Object.hasOwn(clip, 'skipMicroFadeOut'),
        dropFadeInEndpoints,
        dropFadeOutEndpoints,
    };
}

function applyCutEdgeDeletes<TClip extends CutEdgeStripClip>(
    next: TClip,
    drops: ReturnType<typeof resolveCutEdgeDrops>
): void {
    if (drops.dropStart) {
        delete next.skipMicroFadeIn;
    }
    if (drops.dropEnd) {
        delete next.skipMicroFadeOut;
    }
    if (drops.dropFadeInEndpoints) {
        delete next.fadeInStartGain;
        delete next.fadeInEndGain;
    }
    if (drops.dropFadeOutEndpoints) {
        delete next.fadeOutStartGain;
        delete next.fadeOutEndGain;
    }
}

/**
 * Drops `skipMicroFadeIn`/`skipMicroFadeOut` and any dangling partial fade endpoints (when that
 * side's fade length is zero) for any edge that was cut, without writing explicit `false` or
 * `undefined` keys onto the clip.
 */
export function stripCutEdgeMicroFades<TClip extends CutEdgeStripClip>(
    clip: TClip,
    cut: { start: boolean; end: boolean }
): TClip {
    const drops = resolveCutEdgeDrops(clip, cut);
    if (!drops.dropStart && !drops.dropEnd && !drops.dropFadeInEndpoints && !drops.dropFadeOutEndpoints) {
        return clip;
    }
    const next: TClip = Object.assign({}, clip);
    applyCutEdgeDeletes(next, drops);
    return next;
}
