import { type SyntheticEvent } from 'react';

/** React bubbles an event here from a dialog or menu that is rendered from inside the element but drawn outside it. */
export function isFromOutsideElement(event: SyntheticEvent<HTMLElement>): boolean {
    return !(event.target instanceof Node && event.currentTarget.contains(event.target));
}
