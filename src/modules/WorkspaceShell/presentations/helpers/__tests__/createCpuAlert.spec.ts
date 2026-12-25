import { beforeEach, describe, expect, it } from 'vitest';

import { createCpuAlert } from '../createCpuAlert';

describe('createCpuAlert', () => {
    let element: HTMLSpanElement;

    beforeEach(() => {
        element = document.createElement('span');
        element.hidden = true;
    });

    it('stays off the bar below 50%', () => {
        createCpuAlert()(element, 49, 0);

        expect(element.hidden).toBe(true);
        expect(element.textContent).toBe('');
    });

    it.each([
        { load: 50, colour: 'text-state-warning' },
        { load: 79, colour: 'text-state-warning' },
        { load: 80, colour: 'text-state-danger' },
    ])('shows $load% in $colour alone', ({ load, colour }) => {
        createCpuAlert()(element, load, 0);

        expect(element.hidden).toBe(false);
        expect(element.textContent).toBe(`UI CPU ${String(load)}%`);
        expect(element.title).toBe(`UI CPU ${String(load)}%`);
        expect(Array.from(element.classList)).toEqual([colour]);
    });

    it('leaves only after two unbroken seconds under 50%', () => {
        const write = createCpuAlert();
        write(element, 80, 0);

        write(element, 30, 100);
        write(element, 30, 2_099);
        expect(element.hidden).toBe(false);
        expect(element.textContent).toBe('UI CPU 30%');

        write(element, 30, 2_100);
        expect(element.hidden).toBe(true);
    });

    it('starts the two seconds over when the load climbs back', () => {
        const write = createCpuAlert();
        write(element, 60, 0);
        write(element, 20, 100);
        write(element, 60, 1_900);

        write(element, 20, 2_000);
        write(element, 20, 3_999);
        expect(element.hidden).toBe(false);

        write(element, 20, 4_000);
        expect(element.hidden).toBe(true);
    });
});
