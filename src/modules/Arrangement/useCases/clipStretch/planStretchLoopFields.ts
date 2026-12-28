import { boundStretchRatio } from '#/utils/stretchRatioBound';

import { type ClipStretchStateSnapshot } from '../../events/arrangementClipAppActions';
import { type Clip } from '../../models/Track';

/** The loop fields a stretch rewrites. A field it leaves alone is absent. */
export type StretchLoopFields = Pick<
    ClipStretchStateSnapshot,
    'loopLength' | 'loopOriginBeat' | 'audioLoopPassOriginBeat'
>;

type StretchResult = Readonly<{
    stretchMode: Clip['stretchMode'];
    stretchRatio?: number;
}>;

export const STRETCH_LOOP_KEYS = ['loopLength', 'loopOriginBeat', 'audioLoopPassOriginBeat'] as const;

type LoopAnchorKey = 'loopOriginBeat' | 'audioLoopPassOriginBeat';

/** The rate at which the scheduler and offline projector play the clip's source. */
export function effectiveStretchRate(stretchMode: Clip['stretchMode'], stretchRatio: number | undefined): number {
    return stretchMode !== undefined && stretchMode !== 'off' ? boundStretchRatio(stretchRatio ?? 1) : 1;
}

/**
 * The loop fields of a clip whose source rate changes, so the whole loop keeps
 * its source spans (#8996). MIDI notes, and audio whose effective playback rate
 * does not change, keep every loop field: a stored length repeats them, and a
 * looped clip with none still loops its own new duration.
 *
 * Where the rate changes, the loop length scales by the before/after rate ratio,
 * loop on or off. The loop anchor is restamped at the head when the loop turns
 * on, so it scales while the loop is on. The audio pass origin is the repeat
 * grid that survives cuts and loop-off stretches, so it scales even while the
 * loop is off. An audio clip with only a beat offset keeps both anchors, as that
 * offset does not scale either.
 */
export function planStretchLoopFields(clip: Clip, { stretchMode, stretchRatio }: StretchResult): StretchLoopFields {
    if (clip.type !== 'audio') {
        return {};
    }
    const beforeRate = effectiveStretchRate(clip.stretchMode, clip.stretchRatio);
    const afterRate = effectiveStretchRate(stretchMode, stretchRatio ?? clip.stretchRatio);
    const factor = beforeRate / afterRate;
    // Scaling an anchor by one can still move it a rounding step, so no stretch writes nothing.
    if (factor === 1 || !Number.isFinite(factor) || factor <= 0) {
        return {};
    }
    const fields = scaledLoopLength(clip, factor);
    if (clip.audioOffsetSeconds !== undefined) {
        Object.assign(fields, scaledLoopAnchors(clip, factor, ['audioLoopPassOriginBeat']));
        if (clip.loopEnabled) {
            Object.assign(fields, scaledLoopAnchors(clip, factor, ['loopOriginBeat']));
        }
    }
    return fields;
}

function scaledLoopLength(clip: Clip, factor: number): StretchLoopFields {
    const scaled = (clip.loopLength ?? Number.NaN) * factor;
    if (!Number.isFinite(scaled) || scaled <= 0 || Object.is(scaled, clip.loopLength)) {
        return {};
    }
    return { loopLength: scaled };
}

function scaledLoopAnchors(clip: Clip, factor: number, keys: readonly LoopAnchorKey[]): StretchLoopFields {
    const fields: StretchLoopFields = {};
    for (const key of keys) {
        const anchorBeat = clip[key];
        if (anchorBeat === undefined) {
            continue;
        }
        const scaledAnchorBeat = clip.startBeat + (anchorBeat - clip.startBeat) * factor;
        if (Number.isFinite(scaledAnchorBeat) && !Object.is(scaledAnchorBeat, anchorBeat)) {
            fields[key] = scaledAnchorBeat;
        }
    }
    return fields;
}
