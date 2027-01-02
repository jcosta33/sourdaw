import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { DEFAULT_PATCH, cloneProofPatch, type ProofPatch } from '../../../models/ProofPatch';
import { ProofDynTab, type ProofDynTabProps } from '../ProofDynTab';

function makePatch(overrides: Partial<ProofPatch> = {}): ProofPatch {
    return { ...cloneProofPatch(DEFAULT_PATCH), ...overrides };
}

function renderDynTab(overrides: Partial<ProofDynTabProps> = {}) {
    const onPatchChange = vi.fn<ProofDynTabProps['onPatchChange']>();
    const utils = render(
        <ProofDynTab
            patch={makePatch()}
            dynGr={[-5.2, -3.6, -2.1, -0.9]}
            hasAlert={false}
            gestureOwner={0}
            onPatchChange={onPatchChange}
            {...overrides}
        />
    );
    return { ...utils, onPatchChange };
}

describe('ProofDynTab', () => {
    it('renders the level map with 16 steady input lines, 4 band labels, crossover labels, and tooltips', () => {
        renderDynTab();

        const levelMapSection = screen.getByRole('region', { name: 'Level map' });
        expect(levelMapSection).toHaveAttribute('title', expect.stringContaining('6 dB soft knee'));
        expect(levelMapSection).toHaveAttribute('title', expect.stringContaining('−45 to 0 dB'));

        const svg = within(levelMapSection).getByRole('img', {
            name: 'Output level over frequency for steady input levels from −45 to 0 dB',
        });
        expect(svg).toHaveAttribute('width', '894');
        expect(svg).toHaveAttribute('height', '222');
        expect(svg.querySelectorAll('g[data-level-db]')).toHaveLength(16);

        for (const bandName of ['Sub', 'Low-Mid', 'Hi-Mid', 'High']) {
            expect(within(svg).getByText(bandName)).toBeInTheDocument();
        }
        for (const freqLabel of ['120 Hz', '1 kHz', '8 kHz']) {
            expect(within(svg).getByText(freqLabel)).toBeInTheDocument();
        }
    });

    it('switches Auto makeup / Makeup heading with tooltip and omits unrequested controls', () => {
        const { rerender, onPatchChange } = renderDynTab();

        const sideSection = screen.getByRole('region', { name: 'Makeup and crossovers' });
        const autoHeading = within(sideSection).getByRole('heading', { name: 'Auto makeup' });
        expect(autoHeading).toHaveAttribute('title', 'Each band is lifted by half the reduction it would get at 0 dB');
        expect(within(sideSection).getByText('+5.0 dB')).toBeInTheDocument();

        expect(screen.queryByRole('slider', { name: /knee/i })).not.toBeInTheDocument();
        expect(screen.queryByRole('slider', { name: /makeup/i })).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /auto makeup/i })).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /bypass/i })).not.toBeInTheDocument();

        const savedPatch = makePatch();
        savedPatch.dynBands = savedPatch.dynBands.map((band, index) =>
            index === 0 ? { ...band, autoMakeup: false, makeup: 3.5 } : band
        );
        rerender(
            <ProofDynTab
                patch={savedPatch}
                dynGr={[-5.2, -3.6, -2.1, -0.9]}
                hasAlert={false}
                gestureOwner={0}
                onPatchChange={onPatchChange}
            />
        );

        const makeupHeading = within(sideSection).getByRole('heading', { name: 'Makeup' });
        expect(makeupHeading).toHaveAttribute('title', 'Saved makeup gain per band');
        expect(within(sideSection).getByText('+3.5 dB')).toBeInTheDocument();
    });

    it('dims drawings and clears live reductions and markers when bypassed while keeping controls interactive', () => {
        const patch = makePatch({ dynBypassed: true });
        const { container, onPatchChange } = renderDynTab({ patch, dynGr: [-5.2, -3.6, -2.1, -0.9] });

        expect(container.querySelector('.proof-tab-main')).toHaveClass('proof-tab-off');

        for (const bandName of ['Sub', 'Low-Mid', 'Hi-Mid', 'High']) {
            const bandSection = screen.getByRole('region', { name: `Dynamics ${bandName} band` });
            expect(within(bandSection).getByText('0.0')).toBeInTheDocument();
        }

        const levelMapSvg = within(screen.getByRole('region', { name: 'Level map' })).getByRole('img');
        expect(levelMapSvg.querySelectorAll('circle')).toHaveLength(0);

        const subThreshold = screen.getByRole('slider', { name: 'Dynamics Sub threshold' });
        expect(subThreshold.querySelector('[data-knob-well]')?.getAttribute('style')).toContain('var(--proof-quiet)');
        fireEvent.keyDown(subThreshold, { key: 'ArrowUp' });
        fireEvent.keyUp(subThreshold, { key: 'ArrowUp' });

        expect(onPatchChange).toHaveBeenCalledTimes(2);
    });

    it('clamps crossover knobs to keep frequencies strictly ascending on keyboard and pointer edits', () => {
        const patch = makePatch({ dynCrossoverFreqs: [998, 1000, 8000] });
        const { onPatchChange } = renderDynTab({ patch });

        const lowXover = screen.getByRole('slider', { name: 'Dynamics low crossover frequency' });
        fireEvent.keyDown(lowXover, { key: 'End' });
        fireEvent.keyUp(lowXover, { key: 'End' });

        const keyEdit = onPatchChange.mock.calls.at(-1)?.[0];
        if (!keyEdit || keyEdit.key !== 'dynCrossoverFreqs') {
            throw new TypeError('Expected dynCrossoverFreqs edit');
        }
        expect(keyEdit.key).toBe('dynCrossoverFreqs');
        expect(keyEdit.isTransient).toBe(false);
        expect(keyEdit.value).toEqual([999, 1000, 8000]);

        onPatchChange.mockClear();
        fireEvent.pointerDown(lowXover, { button: 0, pointerId: 11, clientY: 100 });
        fireEvent.pointerMove(lowXover, { pointerId: 11, clientY: -200 });
        fireEvent.pointerUp(lowXover, { pointerId: 11 });

        const dragEdit = onPatchChange.mock.calls.at(-1)?.[0];
        if (!dragEdit || dragEdit.key !== 'dynCrossoverFreqs') {
            throw new TypeError('Expected dynCrossoverFreqs edit');
        }
        expect(dragEdit.value[0]).toBeLessThan(dragEdit.value[1]);
        expect(dragEdit.value[0]).toBe(999);
    });

    it('emits dynBands edits with changedParams when a band knob changes', () => {
        const { onPatchChange } = renderDynTab();

        const ratioKnob = screen.getByRole('slider', { name: 'Dynamics Hi-Mid ratio' });
        fireEvent.keyDown(ratioKnob, { key: 'ArrowUp' });
        fireEvent.keyUp(ratioKnob, { key: 'ArrowUp' });

        expect(onPatchChange).toHaveBeenCalledTimes(2);
        const edit = onPatchChange.mock.calls.at(-1)?.[0];
        if (!edit || edit.key !== 'dynBands') {
            throw new TypeError('Expected dynBands edit');
        }
        expect(edit.key).toBe('dynBands');
        expect(edit.changedParams).toEqual([{ bandIndex: 2, field: 'ratio' }]);
        expect(edit.value[2]?.ratio).toBe(2);
        expect(edit.isTransient).toBe(false);
    });

    it('reduces the level map height by 28 px when a loudness alert is present', () => {
        renderDynTab({ hasAlert: true });

        const svg = within(screen.getByRole('region', { name: 'Level map' })).getByRole('img');
        expect(svg).toHaveAttribute('height', '194');
    });
});
