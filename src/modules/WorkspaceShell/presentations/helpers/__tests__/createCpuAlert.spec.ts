import { beforeEach, describe, expect, it } from 'vitest';

import { createCpuAlert } from '../createCpuAlert';

describe('createCpuAlert', () => {
    let element: HTMLSpanElement;

    beforeEach(() => {
        element = document.createElement('span');
        element.hidden = true;
    });

    it('stays off the bar below 80%', () => {
        createCpuAlert()(element, 79, 0);

        expect(element.hidden).toBe(true);
        expect(element.textContent).toBe('');
    });

    it('shows from 80%, and leaves its colour to the element', () => {
        createCpuAlert()(element, 80, 0);

        expect(element.hidden).toBe(false);
        expect(element.textContent).toBe('UI CPU 80%');
        expect(element.title).toBe('UI CPU 80%');
        expect(element.className).toBe('');
    });

    it('holds a warning it has shown for as long as the load is 70% or more', () => {
        const write = createCpuAlert();
        write(element, 80, 0);

        write(element, 75, 100);
        write(element, 70, 60_000);
        // More than two seconds on: a limit above 70 would have started the timer above, and would leave here.
        write(element, 70, 62_000);

        expect(element.hidden).toBe(false);
        expect(element.textContent).toBe('UI CPU 70%');
    });

    it('leaves only after two unbroken seconds under 70%', () => {
        const write = createCpuAlert();
        write(element, 80, 0);

        write(element, 69, 100);
        write(element, 69, 2_099);
        expect(element.hidden).toBe(false);
        expect(element.textContent).toBe('UI CPU 69%');

        write(element, 69, 2_100);
        expect(element.hidden).toBe(true);
    });

    it('starts the two seconds over when the load climbs back to 70% or more', () => {
        const write = createCpuAlert();
        write(element, 85, 0);
        write(element, 20, 100);
        write(element, 72, 1_900);

        write(element, 20, 2_000);
        write(element, 20, 3_999);
        expect(element.hidden).toBe(false);

        write(element, 20, 4_000);
        expect(element.hidden).toBe(true);
    });
});
