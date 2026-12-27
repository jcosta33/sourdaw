import { createEvent, fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { bacteriaStore, DEFAULT_BACTERIA_STATE } from '../../../stores/bacteriaStore';
import { BacteriaPanel } from '../BacteriaPanel';

describe('BacteriaPanel', () => {
    beforeEach(() => {
        bacteriaStore.set({});
    });

    it('renders all three gain staging knobs and one set of band meters', () => {
        render(<BacteriaPanel deviceId="dev-1" />);

        for (const name of ['Input', 'Output', 'Mix']) {
            expect(screen.getByRole('slider', { name })).toBeInTheDocument();
        }
        expect(screen.getByText('Band energy')).toBeInTheDocument();
    });

    it.each([1, 2, 3, 4, 5] as const)('keeps task navigation local for legacy level %s', (uiLevel) => {
        bacteriaStore.set({ 'dev-1': { ...DEFAULT_BACTERIA_STATE, uiLevel } });
        render(<BacteriaPanel deviceId="dev-1" />);

        expect(screen.getByRole('button', { name: 'Morph', pressed: true })).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Route' }));
        expect(screen.getByRole('button', { name: 'Route', pressed: true })).toBeInTheDocument();
        expect(screen.getByRole('searchbox', { name: 'Search Bacteria presets' })).toBeVisible();
        expect(bacteriaStore.value?.['dev-1']?.uiLevel).toBe(uiLevel);
    });

    it('opens and dismisses the preset picker while keeping search available', () => {
        const ancestorKeyDown = vi.fn();
        render(
            <div onKeyDown={ancestorKeyDown}>
                <BacteriaPanel deviceId="dev-1" />
            </div>
        );
        const search = screen.getByRole('searchbox', { name: 'Search Bacteria presets' });
        fireEvent.focus(search);
        expect(screen.getByRole('complementary', { name: 'Bacteria presets' })).toBeVisible();
        fireEvent.keyDown(search, { key: 'Escape' });
        expect(screen.queryByRole('complementary', { name: 'Bacteria presets' })).not.toBeInTheDocument();
        fireEvent.change(search, { target: { value: 'Tube' } });
        expect(screen.getByRole('complementary', { name: 'Bacteria presets' })).toBeVisible();
        expect(screen.getByRole('button', { name: /Tube Crunch/ })).toBeVisible();
        fireEvent.keyDown(search, { key: 'Escape' });
        expect(search).toHaveValue('');
        expect(ancestorKeyDown).not.toHaveBeenCalled();
        fireEvent.keyDown(search, { key: 'Escape' });
        expect(ancestorKeyDown).toHaveBeenCalledTimes(1);
        expect(ancestorKeyDown.mock.calls[0]?.[0].key).toBe('Escape');
        expect(screen.queryByRole('complementary', { name: 'Bacteria presets' })).not.toBeInTheDocument();
    });

    it('keeps search text and preset picker open when Escape cancels an IME composition', () => {
        const ancestorKeyDown = vi.fn();
        render(
            <div onKeyDown={ancestorKeyDown}>
                <BacteriaPanel deviceId="dev-1" />
            </div>
        );

        const search = screen.getByRole('searchbox', { name: 'Search Bacteria presets' });
        fireEvent.focus(search);
        fireEvent.change(search, { target: { value: 'Tube' } });
        expect(screen.getByRole('complementary', { name: 'Bacteria presets' })).toBeVisible();

        const composingEscape = createEvent.keyDown(search, {
            key: 'Escape',
            isComposing: true,
            bubbles: true,
            cancelable: true,
        });
        fireEvent(search, composingEscape);

        expect(search).toHaveValue('Tube');
        expect(screen.getByRole('complementary', { name: 'Bacteria presets' })).toBeVisible();
        expect(composingEscape.defaultPrevented).toBe(false);
        expect(ancestorKeyDown).not.toHaveBeenCalled();

        fireEvent.keyDown(search, { key: 'Escape' });

        expect(search).toHaveValue('');
        expect(screen.queryByRole('complementary', { name: 'Bacteria presets' })).not.toBeInTheDocument();
    });

    it('returns focus to search when Escape is pressed on a preset result', () => {
        const ancestorKeyDown = vi.fn();
        render(
            <div onKeyDown={ancestorKeyDown}>
                <BacteriaPanel deviceId="dev-1" />
            </div>
        );
        const search = screen.getByRole('searchbox', { name: 'Search Bacteria presets' });
        fireEvent.focus(search);
        const preset = screen.getByRole('button', { name: /Tube Crunch/ });
        preset.focus();
        fireEvent.keyDown(preset, { key: 'Escape' });
        expect(screen.queryByRole('complementary', { name: 'Bacteria presets' })).not.toBeInTheDocument();
        expect(search).toHaveFocus();
        expect(ancestorKeyDown).not.toHaveBeenCalled();
    });

    it('associates each open preset picker with its own search field', () => {
        render(
            <>
                <BacteriaPanel deviceId="one" />
                <BacteriaPanel deviceId="two" />
            </>
        );
        const searches = screen.getAllByRole('searchbox', { name: 'Search Bacteria presets' });
        fireEvent.focus(searches[0]!);
        fireEvent.focus(searches[1]!);
        const pickerIds = searches.map((search) => search.getAttribute('aria-controls'));
        expect(pickerIds[0]).toBeTruthy();
        expect(pickerIds[1]).toBeTruthy();
        expect(pickerIds[0]).not.toBe(pickerIds[1]);
        for (const id of pickerIds) {
            expect(document.getElementById(id!)).toHaveAttribute('aria-label', 'Bacteria presets');
        }
    });

    it('preserves Band 6 and Body when returning from Lab to Shape', () => {
        bacteriaStore.set({
            'dev-1': {
                ...DEFAULT_BACTERIA_STATE,
                patch: { ...DEFAULT_BACTERIA_STATE.patch, bandCount: 6 },
            },
        });
        render(<BacteriaPanel deviceId="dev-1" />);

        fireEvent.click(screen.getByRole('button', { name: 'Bands' }));
        fireEvent.click(screen.getByRole('button', { name: 'Band 6' }));
        fireEvent.click(screen.getByRole('button', { name: 'Body' }));
        expect(screen.getByRole('group', { name: 'Body' })).toBeInTheDocument();
        expect(
            within(screen.getByRole('grid', { name: 'Bands' })).getByRole('row', { name: 'Band 6' })
        ).toHaveAttribute('aria-selected', 'true');

        fireEvent.click(screen.getByRole('button', { name: 'Mod' }));
        expect(screen.getByRole('slider', { name: 'Speed' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Band 6' })).toHaveAttribute('aria-pressed', 'true');

        fireEvent.click(screen.getByRole('button', { name: 'Bands' }));
        expect(
            within(screen.getByRole('grid', { name: 'Bands' })).getByRole('row', { name: 'Band 6' })
        ).toHaveAttribute('aria-selected', 'true');
        expect(screen.getByRole('button', { name: 'Body' })).toHaveAttribute('aria-pressed', 'true');
    });
});
