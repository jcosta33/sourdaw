import { updateTextNode } from './updateTextNode';

/*
 * DOM writes for the status bar's frame tick. Each writes only on a change, and an element that is not
 * mounted (the Audio status card while it is closed) is skipped.
 */

/** Writes a readout that the bar and the card both show. */
export function writeReadout(elements: (HTMLElement | null)[], text: string, title: string): void {
    for (const element of elements) {
        updateTextNode(element, text);
        if (element && element.title !== title) {
            element.title = title;
        }
    }
}

/** Writes the engine's word, and the card's sentence about it, which shows only when there is one. */
export function writeEngineWords(
    words: (HTMLElement | null)[],
    helpElement: HTMLElement | null,
    { word, help }: { word: string; help: string | null }
): void {
    for (const element of words) {
        updateTextNode(element, word);
    }
    if (!helpElement) {
        return;
    }
    updateTextNode(helpElement, help ?? '');
    const hidden = help === null;
    if (helpElement.hidden !== hidden) {
        helpElement.hidden = hidden;
    }
}

export function writeCpuMeter(bar: HTMLElement | null, text: HTMLElement | null, cpuPct: number): void {
    if (bar) {
        bar.style.width = `${Math.min(100, cpuPct)}%`;
        // Toggle only the color class so we don't clobber the
        // tailwind layout classes each frame.
        const cls = bar.classList;
        cls.toggle('bg-[var(--color-state-success)]', cpuPct < 50);
        cls.toggle('bg-[var(--color-state-warning)]', cpuPct >= 50 && cpuPct < 80);
        cls.toggle('bg-[var(--color-state-danger)]', cpuPct >= 80);
    }
    updateTextNode(text, `${cpuPct}%`);
}

function isHeapReading(value: unknown): value is { usedJSHeapSize: number } {
    return (
        typeof value === 'object' &&
        value !== null &&
        'usedJSHeapSize' in value &&
        typeof value.usedJSHeapSize === 'number'
    );
}

/** Shows the JS heap row only where the browser reports a figure. */
export function writeMemory(container: HTMLElement | null, text: HTMLElement | null): void {
    // performance.memory is a non-standard Chrome extension omitted from
    // TypeScript's DOM types.
    const perfMemory: unknown = 'memory' in performance ? performance.memory : undefined;
    if (!isHeapReading(perfMemory)) {
        if (container) {
            container.style.display = 'none';
        }
        return;
    }
    const memMb = Math.round(perfMemory.usedJSHeapSize / (1024 * 1024));
    if (container) {
        container.style.display = memMb > 0 ? 'flex' : 'none';
    }
    updateTextNode(text, `${memMb} MB`);
}
