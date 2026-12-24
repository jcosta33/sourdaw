import { type KeyboardEvent } from 'react';

/** For a key that takes focus after an action: the Enter still held from that action must not press it. */
export function claimRepeatedEnter(event: KeyboardEvent<HTMLButtonElement>): void {
    if (event.key === 'Enter' && event.repeat) {
        event.preventDefault();
    }
}
