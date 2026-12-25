import { updateTextNode } from './updateTextNode';

/** The load the warning appears at. Below it the figure is in the Audio status card alone. */
const SHOW_PCT = 80;
/** A warning on the bar stays while the load is at least this. */
const HOLD_PCT = 70;
/** How long the load has to stay under the holding limit before the alert leaves, so that it does not flicker. */
const CALM_MS = 2_000;

/** Writes the UI CPU warning the status bar shows on its own surface while the main thread is busy. */
export function createCpuAlert(): (element: HTMLElement | null, cpuPct: number, now: number) => void {
    let calmSince: number | null = null;

    return (element, cpuPct, now) => {
        if (!element) {
            return;
        }
        if (cpuPct >= SHOW_PCT) {
            calmSince = null;
            element.hidden = false;
        } else if (element.hidden) {
            return;
        } else if (cpuPct >= HOLD_PCT) {
            calmSince = null;
        } else {
            calmSince ??= now;
            if (now - calmSince >= CALM_MS) {
                calmSince = null;
                element.hidden = true;
                return;
            }
        }
        const text = `UI CPU ${String(cpuPct)}%`;
        updateTextNode(element, text);
        // The title follows the words, so that hovering the warning says what it shows.
        if (element.title !== text) {
            element.title = text;
        }
    };
}
