import { type KeyboardEvent } from 'react';

/** For a key that acts once a press, or takes focus after an action: an Enter still held must not press it again. */
export function claimRepeatedEnter(event: KeyboardEvent<HTMLButtonElement>): void {
    if (event.key === 'Enter' && event.repeat) {
        event.preventDefault();
    }
}
