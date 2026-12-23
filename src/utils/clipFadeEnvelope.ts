/**
 * Optional normalized gain endpoints for an audio clip's linear fade-in and fade-out.
 *
 * When a clip is cut inside a fade, each piece keeps only its segment of the original
 * ramp rather than resetting the ramp to 0..1. Absent fields keep their defaults:
 * fade-in runs 0 -> 1, fade-out runs 1 -> 0.
 *
 * RT-safe: pure, zero module imports.
 */
export type PartialClipFadeEndpoints = {
    fadeInStartGain?: number;
    fadeInEndGain?: number;
    fadeOutStartGain?: number;
    fadeOutEndGain?: number;
};

export const PARTIAL_FADE_ENDPOINT_KEYS = [
    'fadeInStartGain',
    'fadeInEndGain',
    'fadeOutStartGain',
    'fadeOutEndGain',
] as const;

/** Absorbs non-dyadic tempo float rounding when comparing adjacent fade edges in seconds. */
export const FADE_BOUNDARY_TOLERANCE_SECONDS = 1e-9;

export function isNormalizedFadeGain(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
}

export function hasPartialFadeEndpoints(clip: PartialClipFadeEndpoints): boolean {
    return (
        clip.fadeInStartGain !== undefined ||
        clip.fadeInEndGain !== undefined ||
        clip.fadeOutStartGain !== undefined ||
        clip.fadeOutEndGain !== undefined
    );
}

/** Returns a fresh record holding only valid normalized partial fade endpoint keys. */
export function extractPartialFadeEndpoints(clip: PartialClipFadeEndpoints): PartialClipFadeEndpoints {
    const endpoints: PartialClipFadeEndpoints = {};
    copyPartialFadeEndpoints(clip, endpoints);
    return endpoints;
}

export function partialFadeEndpointsMatch(
    left: PartialClipFadeEndpoints | undefined,
    right: PartialClipFadeEndpoints | undefined
): boolean {
    return PARTIAL_FADE_ENDPOINT_KEYS.every((key) => left?.[key] === right?.[key]);
}

/** Copies only valid finite normalized [0, 1] values, leaving absent/undefined keys omitted. */
export function copyPartialFadeEndpoints(source: Record<string, unknown>, target: PartialClipFadeEndpoints): void {
    for (const key of PARTIAL_FADE_ENDPOINT_KEYS) {
        const value = source[key];
        if (isNormalizedFadeGain(value)) {
            target[key] = value;
        }
    }
}

/** Returns a shallow copy with partial fade endpoint keys deleted for each cleared side. */
export function stripPartialFadeEndpoints<TClip extends PartialClipFadeEndpoints>(
    clip: TClip,
    sides: { fadeIn: boolean; fadeOut: boolean }
): TClip {
    const next = Object.assign({}, clip);
    if (sides.fadeIn) {
        delete next.fadeInStartGain;
        delete next.fadeInEndGain;
    }
    if (sides.fadeOut) {
        delete next.fadeOutStartGain;
        delete next.fadeOutEndGain;
    }
    return next;
}

type EdgeFadeCheckClip = PartialClipFadeEndpoints & {
    startBeat: number;
    endBeat: number;
    fadeInBeats: number;
    fadeOutBeats: number;
};

/** True when a clip's fade-out spans the full clip from head below full level so a head micro-fade would dip it. */
export function fadeSuppressesEdgeMicroFadeIn(clip: EdgeFadeCheckClip): boolean {
    const clipLengthBeats = clip.endBeat - clip.startBeat;
    return (
        clip.fadeOutBeats > 0 &&
        clip.fadeInBeats <= 0 &&
        clip.fadeOutStartGain !== undefined &&
        clip.fadeOutStartGain < 1 &&
        clip.fadeOutBeats >= clipLengthBeats - 1e-9
    );
}

/** True when a clip's fade-in spans the full clip to tail below full level so a tail micro-fade would dip it. */
export function fadeSuppressesEdgeMicroFadeOut(clip: EdgeFadeCheckClip): boolean {
    const clipLengthBeats = clip.endBeat - clip.startBeat;
    return (
        clip.fadeInBeats > 0 &&
        clip.fadeOutBeats <= 0 &&
        clip.fadeInEndGain !== undefined &&
        clip.fadeInEndGain < 1 &&
        clip.fadeInBeats >= clipLengthBeats - 1e-9
    );
}
