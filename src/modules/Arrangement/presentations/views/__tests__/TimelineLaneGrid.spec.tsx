import { act, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { timeSignatureMapStore, transportStore } from '#/modules/Transport/stores';
import { defaultTransportState } from '#/modules/Transport/useCases';

import { TimelineLaneGrid } from '../TimelineLaneGrid';

const previousTransport = transportStore.value;
const previousMeterMap = timeSignatureMapStore.value;

const strongBeats = (container: HTMLElement): number[] =>
    [...container.querySelectorAll('[data-grid-beat]')]
        .filter((line) => line.getAttribute('fill') === 'strong')
        .map((line) => Number(line.getAttribute('data-grid-beat')));

describe('TimelineLaneGrid', () => {
    afterEach(() => {
        transportStore.set(previousTransport);
        timeSignatureMapStore.set(previousMeterMap);
    });

    it('rules bar lines on the project meter and redraws them when the meter changes', () => {
        transportStore.set({ ...defaultTransportState, timeSignatureNumerator: 4, timeSignatureDenominator: 4 });
        timeSignatureMapStore.set({ changes: [] });
        const { container } = render(
            <svg>
                <TimelineLaneGrid
                    viewportStartBeat={0}
                    pixelsPerBeat={20}
                    width={240}
                    height={100}
                    strongInk="strong"
                    quietInk="quiet"
                />
            </svg>
        );
        expect(strongBeats(container)).toEqual([0, 4, 8, 12]);

        act(() => {
            timeSignatureMapStore.set({ changes: [{ id: 'waltz', beat: 0, numerator: 3, denominator: 4 }] });
        });

        expect(strongBeats(container)).toEqual([0, 3, 6, 9, 12]);
    });
});
