import { updateTextNode } from './updateTextNode';

const WARNING_PCT = 50;
const DANGER_PCT = 80;
/** How long the load has to stay under the warning limit before the alert leaves, so that it does not flicker. */
const CALM_MS = 2_000;

/** Writes the UI CPU warning the status bar shows on its own surface while the main thread is busy. */
export function createCpuAlert(): (element: HTMLElement | null, cpuPct: number, now: number) => void {
    let calmSince: number | null = null;

    return (element, cpuPct, now) => {
        if (!element) {
            return;
        }
        if (cpuPct >= WARNING_PCT) {
            calmSince = null;
            element.hidden = false;
        } else {
            if (element.hidden) {
                return;
            }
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
        element.classList.toggle('text-state-warning', cpuPct < DANGER_PCT);
        element.classList.toggle('text-state-danger', cpuPct >= DANGER_PCT);
    };
}
