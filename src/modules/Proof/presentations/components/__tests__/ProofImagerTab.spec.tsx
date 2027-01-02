import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { DEFAULT_PATCH, cloneProofPatch, type ProofPatch } from '../../../models/ProofPatch';
import { IMAGER_MONO_BASS_TOOLTIP, IMAGER_MONO_BELOW_OFF_TOOLTIP } from '../../helpers/proofImagerMath';
import { ProofImagerTab, type ProofImagerTabProps } from '../ProofImagerTab';

function makePatch(overrides: Partial<ProofPatch> = {}): ProofPatch {
    return { ...cloneProofPatch(DEFAULT_PATCH), ...overrides };
}

function renderImagerTab(overrides: Partial<ProofImagerTabProps> = {}) {
    const onPatchChange = vi.fn<ProofImagerTabProps['onPatchChange']>();
    const utils = render(
        <ProofImagerTab
            deviceId="proof-imager-test"
            patch={makePatch()}
            correlation={0.86}
            hasAlert={false}
            gestureOwner={0}
            onPatchChange={onPatchChange}
            {...overrides}
        />
    );
    return { ...utils, onPatchChange };
}

describe('ProofImagerTab', () => {
    it('renders 29 pan lines, band labels, crossover ticks, Left/Centre/Right, and correlation meter', () => {
        renderImagerTab();

        const widthScreen = screen.getByRole('region', { name: 'Stereo width' });
        const svg = within(widthScreen).getByRole('img', {
            name: 'Where sounds panned from left to right end up, over frequency',
        });
        expect(svg).toHaveAttribute('width', '1168');
        expect(svg).toHaveAttribute('height', '332');
        expect(svg.querySelectorAll('path[data-imager-line]')).toHaveLength(29);

        for (const label of ['Left', 'Centre', 'Right', 'Sub', 'Low-Mid', 'Hi-Mid', 'High']) {
            expect(within(svg).getByText(label)).toBeInTheDocument();
        }
        for (const xover of ['80 Hz', '1 kHz', '8 kHz']) {
            expect(within(svg).getByText(xover)).toBeInTheDocument();
        }

        const corrSection = screen.getByRole('region', { name: 'Correlation' });
        expect(within(corrSection).getByText('+0.86')).toBeInTheDocument();
        const corrSvg = within(corrSection).getByRole('img', { name: 'Correlation from −1 to +1' });
        expect(corrSvg).toHaveAttribute('width', '330');
        expect(corrSvg).toHaveAttribute('height', '46');
    });

    it('overrides Sub knob to Mono with grey arc and tooltip when Auto mono bass is ON', () => {
        const patch = makePatch({ imgAutoMonoBass: true, imgBandWidth: [1.4, 0.7, 1.1, 1.5] });
        renderImagerTab({ patch });

        const subSlider = screen.getByRole('slider', { name: 'Imager Sub width' });
        expect(subSlider).toHaveAttribute('aria-valuetext', 'Mono');
        expect(subSlider).toHaveAttribute('title', IMAGER_MONO_BASS_TOOLTIP);
        expect(subSlider.querySelector('[data-knob-well]')?.getAttribute('style')).toContain('var(--proof-quiet)');

        const lowMidSlider = screen.getByRole('slider', { name: 'Imager Low-Mid width' });
        expect(lowMidSlider).toHaveAttribute('aria-valuetext', '70%');
        expect(lowMidSlider.querySelector('[data-knob-well]')?.getAttribute('style')).toContain('var(--proof-b1)');
    });

    it('keeps stored Mono below frequency and last active crossover when Auto mono bass turns OFF', () => {
        const initialPatch = makePatch({ imgAutoMonoBass: true, imgMonoBassFreq: 110 });
        const { rerender, unmount, onPatchChange } = renderImagerTab({ patch: initialPatch });

        const toggle = screen.getByRole('button', { name: 'Imager auto mono bass' });
        expect(toggle).toHaveAttribute('aria-pressed', 'true');

        fireEvent.click(toggle);
        expect(onPatchChange).toHaveBeenCalledWith({
            key: 'imgAutoMonoBass',
            value: false,
            isTransient: false,
        });

        rerender(
            <ProofImagerTab
                deviceId="proof-imager-test"
                patch={makePatch({ imgAutoMonoBass: false, imgMonoBassFreq: 110 })}
                correlation={0.86}
                hasAlert={false}
                gestureOwner={0}
                onPatchChange={onPatchChange}
            />
        );

        const monoFreqKnob = screen.getByRole('slider', { name: 'Imager auto mono bass frequency' });
        expect(monoFreqKnob).toHaveAttribute('title', IMAGER_MONO_BELOW_OFF_TOOLTIP);
        expect(monoFreqKnob).toHaveAttribute('aria-valuetext', '110 Hz');
        expect(monoFreqKnob.querySelector('[data-knob-well]')?.getAttribute('style')).toContain('var(--proof-quiet)');

        const widthSvg = within(screen.getByRole('region', { name: 'Stereo width' })).getByRole('img');
        expect(within(widthSvg).getByText('110 Hz')).toBeInTheDocument();
        unmount();

        const freshOff = render(
            <ProofImagerTab
                deviceId="proof-imager-off-init"
                patch={makePatch({ imgAutoMonoBass: false, imgMonoBassFreq: 80 })}
                correlation={-0.25}
                hasAlert={false}
                gestureOwner={0}
                onPatchChange={vi.fn()}
            />
        );
        const freshSvg = within(freshOff.getByRole('region', { name: 'Stereo width' })).getByRole('img');
        expect(within(freshSvg).getByText('120 Hz')).toBeInTheDocument();
        expect(freshOff.getByText('−0.25')).toBeInTheDocument();
    });

    it('emits imgBandWidth edits with changedParams when a Width knob is adjusted', () => {
        const { onPatchChange } = renderImagerTab();

        const hiMidKnob = screen.getByRole('slider', { name: 'Imager Hi-Mid width' });
        fireEvent.keyDown(hiMidKnob, { key: 'ArrowUp' });
        fireEvent.keyUp(hiMidKnob, { key: 'ArrowUp' });

        const edit = onPatchChange.mock.calls.at(-1)?.[0];
        if (!edit || edit.key !== 'imgBandWidth') {
            throw new TypeError('Expected imgBandWidth edit');
        }
        expect(edit.key).toBe('imgBandWidth');
        expect(edit.changedParams).toEqual([{ bandIndex: 2 }]);
        expect(edit.value[2]).toBeCloseTo(1.01, 10);
        expect(edit.isTransient).toBe(false);
    });

    it('dims the tab and turns knob arcs grey when bypassed while keeping controls operable', () => {
        const patch = makePatch({ imgBypassed: true });
        const { container, onPatchChange } = renderImagerTab({ patch });

        expect(container.querySelector('.proof-tab-main')).toHaveClass('proof-tab-off');
        const highKnob = screen.getByRole('slider', { name: 'Imager High width' });
        expect(highKnob.querySelector('[data-knob-well]')?.getAttribute('style')).toContain('var(--proof-quiet)');

        fireEvent.keyDown(highKnob, { key: 'ArrowUp' });
        fireEvent.keyUp(highKnob, { key: 'ArrowUp' });
        expect(onPatchChange).toHaveBeenCalledTimes(2);
    });

    it('reduces the stereo width screen height by 28 px when a loudness alert is present', () => {
        renderImagerTab({ hasAlert: true });

        const svg = within(screen.getByRole('region', { name: 'Stereo width' })).getByRole('img');
        expect(svg).toHaveAttribute('height', '304');
    });
});
