/** The strength a pad's element shows while nothing strikes it. */
export const PAD_LIGHT_REST = 0.08;

const DECAY_PER_FRAME = 0.93;
const FRAME_MS = 1000 / 60;
// The frame by which the light is under 0.4% of the hit and can end.
const FADE_FRAMES = 76;
const FRAMES_PER_EASING_POINT = 4;
const UNFADED_HIT_MS = 120;

const FADE_EASING = `linear(${Array.from({ length: FADE_FRAMES / FRAMES_PER_EASING_POINT }, (_, point) =>
    (1 - DECAY_PER_FRAME ** (point * FRAMES_PER_EASING_POINT)).toFixed(3)
).join(', ')}, 1)`;

const running = new WeakMap<Element, Animation>();

/**
 * Lights a pad's element at a hit's strength and lets it fade. A Web Animation restarts on a new hit
 * without the forced layout a CSS animation would need. With reduced motion it goes out without a fade.
 */
export function lightPadElement(element: Element | null | undefined, strength: number): void {
    // jsdom has no Web Animations.
    if (!element || !('animate' in element)) {
        return;
    }
    running.get(element)?.cancel();

    const peak = PAD_LIGHT_REST + (1 - PAD_LIGHT_REST) * strength;
    running.set(element, startPadLight(element, peak));
}

function startPadLight(element: Element, peak: number): Animation {
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        return element.animate([{ opacity: peak }, { opacity: peak }], { duration: UNFADED_HIT_MS });
    }
    return element.animate([{ opacity: peak, offset: 0 }], { duration: FADE_FRAMES * FRAME_MS, easing: FADE_EASING });
}

/** Ends a fade that is still running: an animation overrides the element's own opacity for as long as it lasts. */
export function putOutPadLight(element: Element): void {
    running.get(element)?.cancel();
}

export function findPadLight(root: Element | null, padIndex: number): Element | null | undefined {
    return root?.querySelector(`[data-pad-light="${padIndex}"]`);
}
