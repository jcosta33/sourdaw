import { type KeyboardEvent } from 'react';

/** Enter and Space press the button; they must not also reach the window shortcuts, where they run the transport. */
export const claimPressKeys = (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (event.key === 'Enter' || event.key === ' ') {
        event.stopPropagation();
    }
};
