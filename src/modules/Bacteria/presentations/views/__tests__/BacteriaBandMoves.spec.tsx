import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';

import { type BacteriaModAssignment, DEFAULT_PATCH } from '../../../models/BacteriaPatch';
import { bacteriaStore, DEFAULT_BACTERIA_STATE } from '../../../stores/bacteriaStore';
import { BacteriaPanel } from '../BacteriaPanel';

const route = (sourceId: string, targetParam: string, amount: number): BacteriaModAssignment => ({
    sourceId,
    targetParam,
    amount,
    bipolar: true,
});

const ROUTES = [
    route('lfo1', 'band0_drive', 0.5),
    route('env', 'band1_filterCutoff', 0.25),
    route('macro6', 'band0_gain', -0.3),
    route('lorenz', 'mix', 1),
];

const renderPanel = (modAssignments: BacteriaModAssignment[], activeModule = DEFAULT_BACTERIA_STATE.activeModule) => {
    const patch = { ...DEFAULT_PATCH, bandCount: 2, modAssignments };
    bacteriaStore.set({ 'dev-1': { ...DEFAULT_BACTERIA_STATE, activeModule, patch } });
    render(<BacteriaPanel deviceId="dev-1" />);
};

const rows = () =>
    within(screen.getByRole('list', { name: 'Moving band 1' }))
        .getAllByRole('listitem')
        .map((row) => row.textContent);

const storedTargets = () => bacteriaStore.value?.['dev-1']?.patch.modAssignments.map((entry) => entry.targetParam);

const removeKey = (name: string) => screen.getByRole('button', { name: `Remove ${name}` });

describe('Bacteria moves of the chosen band', () => {
    beforeEach(() => {
        bacteriaStore.set({});
    });

    it('lists only the routes into the chosen band, with source, target and signed depth', () => {
        renderPanel(ROUTES);

        expect(rows()).toEqual(['LFO 1 to Drive+50%', 'Macro 6 to Gain−30%']);
    });

    it('says so in one line when nothing moves the band', () => {
        renderPanel([route('lorenz', 'mix', 1)]);

        expect(screen.getByText('Nothing yet')).toBeInTheDocument();
        expect(screen.queryByRole('list', { name: 'Moving band 1' })).not.toBeInTheDocument();
    });

    it('removes the row’s own route and moves focus to the next remove key, then to Add', () => {
        renderPanel(ROUTES);

        fireEvent.click(removeKey('LFO 1 from Band 1 Drive'));

        expect(storedTargets()).toEqual(['band1_filterCutoff', 'band0_gain', 'mix']);
        expect(removeKey('Macro 6 from Band 1 Gain')).toHaveFocus();

        fireEvent.click(removeKey('Macro 6 from Band 1 Gain'));

        expect(screen.getByRole('button', { name: 'Add' })).toHaveFocus();
    });

    it.each([
        { module: 'distortion', target: 'band0_drive' },
        { module: 'filter', target: 'band0_filterCutoff' },
        { module: 'chorus', target: 'band0_drive' },
    ])('opens Motion from Add with $target as the target, while $module is chosen', ({ module, target }) => {
        renderPanel([], module);

        fireEvent.click(screen.getByRole('button', { name: 'Add' }));

        expect(screen.getByRole('tab', { name: 'Motion' })).toHaveAttribute('aria-selected', 'true');
        expect(screen.getByRole('combobox', { name: 'Modulation target' })).toHaveValue(target);
        expect(screen.getByRole('combobox', { name: 'Modulation source' })).toHaveFocus();
    });

    it('notes that the band’s routing has no sound yet and stores a choice', () => {
        renderPanel([]);
        const routing = within(screen.getByRole('group', { name: 'Band 1 routing' }));

        fireEvent.click(routing.getByRole('button', { name: 'Mid/side' }));

        expect(screen.getByRole('button', { name: 'About Band 1 routing' })).toBeInTheDocument();
        expect(bacteriaStore.value?.['dev-1']?.patch.bands[0]?.routingMode).toBe('mid-side');
    });
});
