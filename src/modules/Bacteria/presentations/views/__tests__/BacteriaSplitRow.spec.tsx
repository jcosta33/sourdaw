import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { DEFAULT_PATCH, type BacteriaPatch } from '../../../models/BacteriaPatch';
import { bacteriaStore, DEFAULT_BACTERIA_STATE, type BacteriaState } from '../../../stores/bacteriaStore';
import { BacteriaPanel } from '../BacteriaPanel';

const chooseBacteriaValueWithAudio = vi.fn();

vi.mock('../../../useCases/bacteriaParamBridge/chooseBacteriaValueWithAudio', () => ({
    chooseBacteriaValueWithAudio: (...args: unknown[]) => chooseBacteriaValueWithAudio(...args),
}));

const renderPanel = (patch: Partial<BacteriaPatch> = {}, state: Partial<BacteriaState> = {}) => {
    bacteriaStore.set({
        'dev-1': { ...DEFAULT_BACTERIA_STATE, ...state, patch: { ...DEFAULT_PATCH, ...patch } },
    });
    render(<BacteriaPanel deviceId="dev-1" />);
};

const key = (group: string, name: string): HTMLElement =>
    within(screen.getByRole('group', { name: group })).getByRole('button', { name });

describe('Bacteria split row', () => {
    beforeEach(() => {
        chooseBacteriaValueWithAudio.mockClear();
    });

    it.each([
        ['Routing', 'Mid/side', 'globalRouting', 'mid-side'],
        ['Bands', '6', 'bandCount', 6],
        ['Slope', '48', 'crossoverSlope', 3],
        ['Crossover type', 'Linear', 'crossoverMode', 'linear-phase'],
    ])('writes %s %s', (group, name, parameter, value) => {
        renderPanel({ globalRouting: 'parallel', bandCount: 3 });

        fireEvent.click(key(group, name));

        expect(chooseBacteriaValueWithAudio.mock.calls).toEqual([['dev-1', { key: parameter, value }]]);
    });

    it('chooses the last band when the count drops below the chosen one', () => {
        renderPanel({ bandCount: 4 }, { activeBand: 3 });

        fireEvent.click(key('Bands', '2'));

        expect(bacteriaStore.value?.['dev-1']?.activeBand).toBe(1);
    });

    it.each([
        ['serial', 3, 'Used in Parallel only'],
        ['mid-side', 3, 'Used in Parallel only'],
        ['parallel', 1, 'Needs two bands'],
    ] as const)('says why slope and type do nothing in %s with %i bands, and still writes them', (...args) => {
        const [globalRouting, bandCount, reason] = args;
        renderPanel({ globalRouting, bandCount });

        for (const control of [key('Slope', '36'), key('Crossover type', 'Linear')]) {
            expect(control).toHaveAccessibleDescription(reason);
            fireEvent.click(control);
        }

        expect(chooseBacteriaValueWithAudio).toHaveBeenCalledTimes(2);
    });

    it('gives slope and type no reason while the crossover works', () => {
        renderPanel({ globalRouting: 'parallel', bandCount: 2 });

        expect(key('Slope', '36')).not.toHaveAttribute('aria-describedby');
        expect(key('Crossover type', 'Linear')).not.toHaveAttribute('aria-describedby');
    });

    it('prints what goes in and out, silence as an infinity, and the latency', () => {
        renderPanel({}, { inputDb: -0.9, outputDb: -99.99999, latency: 7 });

        expect(screen.getByText('In −0.9 dB')).toBeInTheDocument();
        expect(screen.getByText('Out −∞ dB')).toBeInTheDocument();
        expect(screen.getByText(/^Latency/)).toHaveTextContent('Latency 7 samples');
    });
});
