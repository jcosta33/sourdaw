import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { DEFAULT_PATCH, cloneProofPatch, type ProofPatch, type ProofPatchEdit } from '../../../models/ProofPatch';
import { eqFreqToX, eqGainToY } from '../../helpers/proofEqResponseMath';
import { ProofEqTab, type ProofEqTabProps } from '../ProofEqTab';

function makePatch(overrides: Partial<ProofPatch> = {}): ProofPatch {
    return { ...cloneProofPatch(DEFAULT_PATCH), ...overrides };
}

function renderEqTab(overrides: Partial<ProofEqTabProps> = {}) {
    const onPatchChange = vi.fn<ProofEqTabProps['onPatchChange']>();
    const utils = render(
        <ProofEqTab
            patch={makePatch()}
            hasAlert={false}
            gestureOwner={0}
            onPatchChange={onPatchChange}
            {...overrides}
        />
    );
    return { ...utils, onPatchChange };
}

function installPointerCapture(canvas: HTMLCanvasElement): void {
    Object.defineProperties(canvas, {
        setPointerCapture: { configurable: true, value: vi.fn() },
        releasePointerCapture: { configurable: true, value: vi.fn() },
    });
}

describe('ProofEqTab', () => {
    it('selects 3 Low-Mid by default and switches bands via key values and canvas handle', () => {
        const { container } = renderEqTab();
        const bandsList = screen.getByRole('list', { name: 'Bands' });
        const items = within(bandsList).getAllByRole('listitem');

        expect(items).toHaveLength(8);
        expect(items[2]).toHaveAttribute('aria-current', 'true');
        expect(screen.getByRole('region', { name: 'Low-Mid band' })).toBeInTheDocument();
        expect(screen.getByRole('heading', { name: '3 Low-Mid' })).toBeInTheDocument();
        expect(screen.getByRole('slider', { name: 'EQ Low-Mid frequency' })).toBeInTheDocument();

        fireEvent.click(screen.getByRole('button', { name: 'Select 5 High-Mid band' }));
        expect(items[4]).toHaveAttribute('aria-current', 'true');
        expect(items[2]).not.toHaveAttribute('aria-current');
        expect(screen.getByRole('heading', { name: '5 High-Mid' })).toBeInTheDocument();

        const canvas = container.querySelector('canvas[aria-label="8-band parametric EQ frequency response"]');
        if (!(canvas instanceof HTMLCanvasElement)) {
            throw new TypeError('Expected EQ response canvas');
        }
        installPointerCapture(canvas);
        const band4X = eqFreqToX(800, 880);
        const band4Y = eqGainToY(0, 420, 7);
        fireEvent.pointerDown(canvas, { button: 0, pointerId: 1, clientX: band4X, clientY: band4Y });
        fireEvent.pointerUp(canvas, { pointerId: 1 });

        expect(items[3]).toHaveAttribute('aria-current', 'true');
        expect(screen.getByRole('heading', { name: '4 Mid' })).toBeInTheDocument();
    });

    it('toggles band enable via lamp key without changing other bands', () => {
        const { onPatchChange } = renderEqTab();
        const lowCutToggle = screen.getByRole('button', { name: 'EQ Low cut band' });
        expect(lowCutToggle).toHaveAttribute('aria-pressed', 'false');

        fireEvent.click(lowCutToggle);
        expect(onPatchChange).toHaveBeenCalledOnce();
        const edit = onPatchChange.mock.calls[0]?.[0] as Extract<ProofPatchEdit, { key: 'eqBands' }>;
        expect(edit.key).toBe('eqBands');
        expect(edit.isTransient).toBe(false);
        expect(edit.changedParams).toEqual([{ bandIndex: 0, field: 'enabled' }]);
        expect(edit.value[0]?.enabled).toBe(true);
        expect(edit.value[2]?.enabled).toBe(true);
    });

    it('dims HP/LP Gain knob arc with tooltip and preserves stored gain on vertical drag', () => {
        const patch = makePatch();
        patch.eqBands[0] = { enabled: true, type: 3, channel: 0, freq: 30, gain: 4.5, q: 0.707 };

        const { container, onPatchChange } = renderEqTab({ patch });
        fireEvent.click(screen.getByRole('button', { name: 'Select 1 Low cut band' }));

        const gainSlider = screen.getByRole('slider', { name: 'EQ Low cut gain' });
        expect(gainSlider).toHaveAttribute('title', 'High-pass and low-pass have no gain');
        expect(gainSlider).toHaveAttribute('aria-valuenow', '4.5');
        const well = gainSlider.querySelector('[data-knob-well]');
        expect(well?.getAttribute('style')).toContain('var(--proof-quiet)');

        const selectLowCut = screen.getByRole('button', { name: 'Select 1 Low cut band' });
        expect(within(selectLowCut).queryByText('+4.5')).not.toBeInTheDocument();
        expect(selectLowCut.querySelector('[title="High-pass and low-pass have no gain"]')).toBeInTheDocument();

        const canvas = container.querySelector('canvas[aria-label="8-band parametric EQ frequency response"]');
        if (!(canvas instanceof HTMLCanvasElement)) {
            throw new TypeError('Expected EQ response canvas');
        }
        installPointerCapture(canvas);
        const hpX = eqFreqToX(30, 880);
        const hpY = eqGainToY(-3.01, 420, 7);
        fireEvent.pointerDown(canvas, { button: 0, pointerId: 2, clientX: hpX, clientY: hpY });
        fireEvent.pointerMove(canvas, { pointerId: 2, clientX: hpX, clientY: 350 });
        fireEvent.pointerUp(canvas, { pointerId: 2 });

        expect(onPatchChange).not.toHaveBeenCalled();

        fireEvent.pointerDown(canvas, { button: 0, pointerId: 3, clientX: hpX, clientY: hpY });
        fireEvent.pointerMove(canvas, { pointerId: 3, clientX: eqFreqToX(100, 880), clientY: 350 });
        fireEvent.pointerUp(canvas, { pointerId: 3 });

        const lastEdit = onPatchChange.mock.calls.at(-1)?.[0] as Extract<ProofPatchEdit, { key: 'eqBands' }>;
        expect(lastEdit.value[0]?.freq).toBeGreaterThan(30);
        expect(lastEdit.value[0]?.gain).toBe(4.5);
    });

    it('updates band Type via the 5-row radio group and Channel via the 3-way segment group', () => {
        const { onPatchChange } = renderEqTab();
        const typeGroup = screen.getByRole('radiogroup', { name: 'Type' });
        const typeRadios = within(typeGroup).getAllByRole('radio');
        expect(typeRadios.map((radio) => radio.textContent)).toEqual([
            'Peak',
            'Low shelf',
            'High shelf',
            'High-pass',
            'Low-pass',
        ]);
        expect(typeRadios[0]).toHaveAttribute('aria-checked', 'true');

        fireEvent.click(within(typeGroup).getByRole('radio', { name: 'Low shelf' }));
        const typeEdit = onPatchChange.mock.calls[0]?.[0] as Extract<ProofPatchEdit, { key: 'eqBands' }>;
        expect(typeEdit.changedParams).toEqual([{ bandIndex: 2, field: 'type' }]);
        expect(typeEdit.value[2]?.type).toBe(1);

        const channelGroup = screen.getByRole('radiogroup', { name: 'Channel' });
        const channelRadios = within(channelGroup).getAllByRole('radio');
        expect(channelRadios.map((radio) => radio.textContent)).toEqual(['L/R', 'Mid', 'Side']);
        expect(channelRadios[0]).toHaveAttribute('aria-checked', 'true');

        fireEvent.click(within(channelGroup).getByRole('radio', { name: 'Side' }));
        const channelEdit = onPatchChange.mock.calls[1]?.[0] as Extract<ProofPatchEdit, { key: 'eqBands' }>;
        expect(channelEdit.changedParams).toEqual([{ bandIndex: 2, field: 'channel' }]);
        expect(channelEdit.value[2]?.channel).toBe(2);
    });

    it('dims the tab at 40% when bypassed while keeping controls interactive', () => {
        const patch = makePatch({ eqBypassed: true });
        const { container, onPatchChange } = renderEqTab({ patch });

        expect(container.querySelector('.proof-tab-main')).toHaveClass('proof-tab-off');
        const freqSlider = screen.getByRole('slider', { name: 'EQ Low-Mid frequency' });
        expect(freqSlider.querySelector('[data-knob-well]')?.getAttribute('style')).toContain('var(--proof-quiet)');

        fireEvent.click(
            within(screen.getByRole('radiogroup', { name: 'Channel' })).getByRole('radio', { name: 'Mid' })
        );
        expect(onPatchChange).toHaveBeenCalledOnce();
    });

    it('locks the dB scale during drag and updates it only after release', () => {
        const context = document.createElement('canvas').getContext('2d');
        if (!context) {
            throw new TypeError('Expected 2d canvas context');
        }
        const fillText = vi.spyOn(context, 'fillText');

        try {
            let patch = makePatch();
            const onPatchChange = vi.fn<ProofEqTabProps['onPatchChange']>((edit) => {
                if (edit.key === 'eqBands') {
                    patch = { ...patch, eqBands: edit.value };
                    rerender(
                        <ProofEqTab
                            patch={patch}
                            hasAlert={false}
                            gestureOwner={0}
                            onPatchChange={onPatchChange}
                        />
                    );
                }
            });

            const { container, rerender } = render(
                <ProofEqTab patch={patch} hasAlert={false} gestureOwner={0} onPatchChange={onPatchChange} />
            );
            const canvas = container.querySelector('canvas[aria-label="8-band parametric EQ frequency response"]');
            if (!(canvas instanceof HTMLCanvasElement)) {
                throw new TypeError('Expected EQ response canvas');
            }
            installPointerCapture(canvas);

            const startX = eqFreqToX(250, 880);
            const startY = eqGainToY(0, 420, 7);

            expect(fillText).toHaveBeenCalledWith('+6', expect.any(Number), expect.any(Number));
            expect(fillText).not.toHaveBeenCalledWith('+18', expect.any(Number), expect.any(Number));

            fillText.mockClear();
            fireEvent.pointerDown(canvas, { button: 0, pointerId: 9, clientX: startX, clientY: startY });
            fireEvent.pointerMove(canvas, { pointerId: 9, clientX: startX, clientY: -200 });

            expect(patch.eqBands[2]?.gain).toBeGreaterThan(6);
            expect(fillText).toHaveBeenCalledWith('+6', expect.any(Number), expect.any(Number));
            expect(fillText).not.toHaveBeenCalledWith('+18', expect.any(Number), expect.any(Number));

            fillText.mockClear();
            fireEvent.pointerUp(canvas, { pointerId: 9 });

            expect(fillText).toHaveBeenCalledWith('+18', expect.any(Number), expect.any(Number));
            expect(fillText).toHaveBeenCalledWith('−18', expect.any(Number), expect.any(Number));
        } finally {
            fillText.mockRestore();
        }
    });
});
