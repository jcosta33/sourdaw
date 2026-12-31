import { act, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { timeSignatureMapStore, transportStore } from '#/modules/Transport/stores';
import { defaultTransportState } from '#/modules/Transport/useCases';

import { TimelineLaneGrid } from '../TimelineLaneGrid';

const previousTransport = transportStore.value;
const previousMeterMap = timeSignatureMapStore.value;

const strongBeats = (container: HTMLElement): number[] =>
    Array.from(container.querySelectorAll('[data-grid-beat]'))
        .filter((line) => line.getAttribute('fill') === 'strong')
        .map((line) => Number(line.getAttribute('data-grid-beat')));

const useFourFour = (): void => {
    transportStore.set({ ...defaultTransportState, timeSignatureNumerator: 4, timeSignatureDenominator: 4 });
    timeSignatureMapStore.set({ changes: [] });
};

const renderGrid = ({ viewportStartBeat, pixelsPerBeat }: { viewportStartBeat: number; pixelsPerBeat: number }) =>
    render(
        <svg>
            <TimelineLaneGrid
                viewportStartBeat={viewportStartBeat}
                pixelsPerBeat={pixelsPerBeat}
                width={240}
                height={100}
                strongInk="strong"
                quietInk="quiet"
            />
        </svg>
    );

describe('TimelineLaneGrid', () => {
    afterEach(() => {
        transportStore.set(previousTransport);
        timeSignatureMapStore.set(previousMeterMap);
        vi.unstubAllGlobals();
    });

    it('rules bar lines on the project meter and redraws them when the meter changes', () => {
        useFourFour();
        const { container } = renderGrid({ viewportStartBeat: 0, pixelsPerBeat: 20 });
        expect(strongBeats(container)).toEqual([0, 4, 8, 12]);

        act(() => {
            timeSignatureMapStore.set({ changes: [{ id: 'waltz', beat: 0, numerator: 3, denominator: 4 }] });
        });

        expect(strongBeats(container)).toEqual([0, 3, 6, 9, 12]);
    });

    it('places lines from the first beat in view', () => {
        useFourFour();
        const { container } = renderGrid({ viewportStartBeat: 6, pixelsPerBeat: 20 });

        expect(container.querySelector('[data-grid-beat="8"]')).toHaveAttribute('x', '40');
        expect(container.querySelector('[data-grid-beat="12"]')).toHaveAttribute('x', '120');
    });

    it('snaps lines to device pixels on a dense screen', () => {
        vi.stubGlobal('devicePixelRatio', 2);
        useFourFour();
        const { container } = renderGrid({ viewportStartBeat: 0, pixelsPerBeat: 20.3 });

        const line = container.querySelector('[data-grid-beat="1"]');
        expect(line).toHaveAttribute('x', '20.5');
        expect(line).toHaveAttribute('width', '1');
    });
});
