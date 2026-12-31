import { type SyntheticEvent } from 'react';

/** An open tooltip is named by the control it describes, wherever the tooltip itself is drawn. */
function isFromOwnTooltip(element: Element, target: Node): boolean {
    if (!(target instanceof Element)) {
        return false;
    }
    const tooltip = target.closest('[role="tooltip"]');
    if (tooltip === null) {
        return false;
    }
    return element.querySelector(`[aria-describedby~="${tooltip.id}"]`) !== null;
}

/**
 * React bubbles an event here from a dialog or menu that is rendered from inside the element but drawn
 * outside it. The tooltip of a control in the element is drawn there too, and counts as part of it.
 */
export function isFromOutsideElement(event: SyntheticEvent<HTMLElement>): boolean {
    const { currentTarget, target } = event;
    if (!(target instanceof Node)) {
        return true;
    }
    return !currentTarget.contains(target) && !isFromOwnTooltip(currentTarget, target);
}
