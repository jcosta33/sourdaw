/** Lets the notice card and an open dialog reach each other without either knowing what the other is. */
let publishedCard: HTMLElement | null = null;
const listeners = new Set<() => void>();

const tell = (): void => {
    for (const listener of listeners) {
        listener();
    }
};

export function publishNoticeCard(card: HTMLElement): () => void {
    publishedCard = card;
    tell();
    return () => {
        if (publishedCard === card) {
            publishedCard = null;
            tell();
        }
    };
}

export function readNoticeCard(): HTMLElement | null {
    return publishedCard;
}

export function subscribeNoticeCard(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
}

const FOCUSABLE_SELECTOR =
    'a[href], button, input, select, textarea, summary, [tabindex], [contenteditable]:not([contenteditable="false"])';

const isShown = (element: HTMLElement, container: HTMLElement): boolean => {
    if (getComputedStyle(element).visibility === 'hidden') {
        return false;
    }
    for (let node: HTMLElement | null = element; node && node !== container; node = node.parentElement) {
        if (getComputedStyle(node).display === 'none') {
            return false;
        }
    }
    return true;
};

const readTabStops = (container: HTMLElement): HTMLElement[] =>
    Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
        (element) =>
            element.tabIndex >= 0 &&
            !element.matches(':disabled, [type="hidden"]') &&
            !element.closest('[inert]') &&
            isShown(element, container)
    );

const pickEndStop = (stops: HTMLElement[], first: boolean): HTMLElement | undefined => {
    if (first) {
        return stops.at(0);
    }
    return stops.at(-1);
};

/** What a Tab leaves `from` by, which is `from` itself when it holds no stop. */
const findLeavingEdge = (from: HTMLElement, backwards: boolean): HTMLElement =>
    pickEndStop(readTabStops(from), backwards) ?? from;

/** Where a Tab arrives in `to`. A dialog with no control of its own takes the focus back itself. */
const findArrival = (to: HTMLElement, backwards: boolean): HTMLElement | undefined =>
    pickEndStop(readTabStops(to), !backwards) ?? (to.hasAttribute('tabindex') ? to : undefined);

/** Takes a Tab that would leave `from` at its end on to the matching end of `to`. */
export function carryTab(event: KeyboardEvent, from: HTMLElement, to: HTMLElement): void {
    if (event.key !== 'Tab' || event.altKey || event.ctrlKey || event.metaKey || event.defaultPrevented) {
        return;
    }
    if (event.target !== findLeavingEdge(from, event.shiftKey)) {
        return;
    }
    const next = findArrival(to, event.shiftKey);
    if (!next) {
        return;
    }
    event.preventDefault();
    next.focus();
    if (next instanceof HTMLInputElement) {
        next.select();
    }
}
