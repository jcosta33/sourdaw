import { afterEach, describe, expect, it } from 'vitest';

import { returnFocusToDisplay } from '../returnFocusToDisplay';

describe('returnFocusToDisplay', () => {
    afterEach(() => {
        document.body.replaceChildren();
    });

    it('leaves the focus on a button that is still there after its ref has run again', async () => {
        const display = document.createElement('canvas');
        display.tabIndex = 0;
        const button = document.createElement('button');
        document.body.append(display, button);
        button.focus();

        returnFocusToDisplay(button, { current: display });
        await Promise.resolve();

        expect(document.activeElement).toBe(button);
    });
});
