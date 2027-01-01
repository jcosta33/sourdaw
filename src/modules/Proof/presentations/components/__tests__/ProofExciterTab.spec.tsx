import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { DEFAULT_PATCH, cloneProofPatch, type ProofPatch } from '../../../models/ProofPatch';
import { EXCITER_HIGH_BAND_TOOLTIP } from '../../helpers/proofExciterHarmonicsMath';
import { ProofExciterTab, type ProofExciterTabProps } from '../ProofExciterTab';

function makePatch(overrides: Partial<ProofPatch> = {}): ProofPatch {
    return { ...cloneProofPatch(DEFAULT_PATCH), ...overrides };
}

function renderExciterTab(overrides: Partial<ProofExciterTabProps> = {}) {
    const onPatchChange = vi.fn<ProofExciterTabProps['onPatchChange']>();
    const utils = render(
        <ProofExciterTab
            patch={makePatch({ excBypassed: false })}
            hasAlert={false}
            gestureOwner={0}
            onPatchChange={onPatchChange}
            {...overrides}
        />
    );
    return { ...utils, onPatchChange };
}

describe('ProofExciterTab', () => {
    it('renders 4 band rows, saturation radiogroups, Drive/Blend knobs, and 4-lane harmonic SVG screen', () => {
        const patch = makePatch({
            excBypassed: false,
            excBands: [
                { type: 0, drive: 0.4, blend: 0.5, enabled: true },
                { type: 1, drive: 0.6, blend: 0.45, enabled: true },
                { type: 2, drive: 0.45, blend: 0.3, enabled: false },
                { type: 3, drive: 0.7, blend: 0.6, enabled: true },
            ],
        });
        renderExciterTab({ patch });

        for (const bandName of ['Sub', 'Low-Mid', 'Hi-Mid', 'High']) {
            const bandGroup = screen.getByRole('group', { name: `Exciter ${bandName} band` });
            expect(within(bandGroup).getByRole('button', { name: `${bandName} exciter band` })).toBeInTheDocument();
            const typeGroup = within(bandGroup).getByRole('radiogroup', {
                name: `Exciter ${bandName} saturation type`,
            });
            expect(within(typeGroup).getAllByRole('radio').map((radio) => radio.textContent)).toEqual([
                'Tape',
                'Tube',
                'Transistor',
                'Warm',
            ]);
            expect(within(bandGroup).getByRole('slider', { name: `Exciter ${bandName} drive` })).toBeInTheDocument();
            expect(within(bandGroup).getByRole('slider', { name: `Exciter ${bandName} blend` })).toBeInTheDocument();
        }

        const highBand = screen.getByRole('group', { name: 'Exciter High band' });
        expect(highBand).toHaveAttribute('title', EXCITER_HIGH_BAND_TOOLTIP);

        const screenRegion = screen.getByRole('region', { name: 'What each band adds' });
        const svg = within(screenRegion).getByRole('img', {
            name: 'For each band: the curve, one cycle of a −6 dB tone before and after, and the harmonics added',
        });
        expect(svg).toHaveAttribute('width', '692');
        expect(svg).toHaveAttribute('height', '506');
        expect(svg.querySelectorAll('g[data-exciter-lane]')).toHaveLength(4);
        expect(within(svg).getByText('Curve')).toBeInTheDocument();
        expect(within(svg).getByText('Before')).toBeInTheDocument();
        expect(within(svg).getByText('After')).toBeInTheDocument();
        expect(within(svg).getByText('2nd')).toBeInTheDocument();
        expect(within(svg).getByText('11th')).toBeInTheDocument();
        expect(within(svg).getByText('dB')).toBeInTheDocument();
    });

    it('dims off bands at 0.4 opacity in the SVG lane and turns their knob arcs grey', () => {
        const patch = makePatch({
            excBypassed: false,
            excBands: [
                { type: 0, drive: 0.4, blend: 0.5, enabled: true },
                { type: 1, drive: 0.6, blend: 0.45, enabled: true },
                { type: 2, drive: 0.45, blend: 0.3, enabled: false },
                { type: 3, drive: 0.7, blend: 0.6, enabled: true },
            ],
        });
        renderExciterTab({ patch });

        const svg = within(screen.getByRole('region', { name: 'What each band adds' })).getByRole('img');
        const lane0 = svg.querySelector('g[data-exciter-lane="0"]');
        const lane2 = svg.querySelector('g[data-exciter-lane="2"]');
        expect(lane0).not.toHaveAttribute('opacity');
        expect(lane2).toHaveAttribute('opacity', '0.4');

        const hiMidDrive = screen.getByRole('slider', { name: 'Exciter Hi-Mid drive' });
        expect(hiMidDrive.querySelector('[data-knob-well]')?.getAttribute('style')).toContain('var(--proof-quiet)');

        const subDrive = screen.getByRole('slider', { name: 'Exciter Sub drive' });
        expect(subDrive.querySelector('[data-knob-well]')?.getAttribute('style')).toContain('var(--proof-b0)');
    });

    it('emits excBands edits with changedParams for band toggle, saturation radio, Drive, and Blend', () => {
        const { onPatchChange } = renderExciterTab();

        fireEvent.click(screen.getByRole('button', { name: 'Sub exciter band' }));
        const toggleEdit = onPatchChange.mock.calls.at(-1)?.[0];
        if (!toggleEdit || toggleEdit.key !== 'excBands') {
            throw new TypeError('Expected excBands toggle edit');
        }
        expect(toggleEdit.key).toBe('excBands');
        expect(toggleEdit.changedParams).toEqual([{ bandIndex: 0, field: 'enabled' }]);
        expect(toggleEdit.value[0]?.enabled).toBe(true);

        const subTypeGroup = screen.getByRole('radiogroup', { name: 'Exciter Sub saturation type' });
        fireEvent.click(within(subTypeGroup).getByRole('radio', { name: 'Transistor' }));
        const typeEdit = onPatchChange.mock.calls.at(-1)?.[0];
        if (!typeEdit || typeEdit.key !== 'excBands') {
            throw new TypeError('Expected excBands type edit');
        }
        expect(typeEdit.changedParams).toEqual([{ bandIndex: 0, field: 'type' }]);
        expect(typeEdit.value[0]?.type).toBe(2);

        const subDrive = screen.getByRole('slider', { name: 'Exciter Sub drive' });
        fireEvent.keyDown(subDrive, { key: 'ArrowUp' });
        fireEvent.keyUp(subDrive, { key: 'ArrowUp' });
        const driveEdit = onPatchChange.mock.calls.at(-1)?.[0];
        if (!driveEdit || driveEdit.key !== 'excBands') {
            throw new TypeError('Expected excBands drive edit');
        }
        expect(driveEdit.changedParams).toEqual([{ bandIndex: 0, field: 'drive' }]);
        expect(driveEdit.value[0]?.drive).toBeCloseTo(0.21, 10);

        const subBlend = screen.getByRole('slider', { name: 'Exciter Sub blend' });
        fireEvent.keyDown(subBlend, { key: 'ArrowUp' });
        fireEvent.keyUp(subBlend, { key: 'ArrowUp' });
        const blendEdit = onPatchChange.mock.calls.at(-1)?.[0];
        if (!blendEdit || blendEdit.key !== 'excBands') {
            throw new TypeError('Expected excBands blend edit');
        }
        expect(blendEdit.changedParams).toEqual([{ bandIndex: 0, field: 'blend' }]);
        expect(blendEdit.value[0]?.blend).toBeCloseTo(0.31, 10);
    });

    it('applies .proof-tab-off and grey knob arcs when bypassed and shortens height by 28 px on alert', () => {
        const patch = makePatch({
            excBypassed: true,
            excBands: [
                { type: 0, drive: 0.4, blend: 0.5, enabled: true },
                { type: 1, drive: 0.6, blend: 0.45, enabled: true },
                { type: 2, drive: 0.45, blend: 0.3, enabled: false },
                { type: 3, drive: 0.7, blend: 0.6, enabled: true },
            ],
        });
        const { container } = renderExciterTab({ patch, hasAlert: true });

        expect(container.querySelector('.proof-tab-main')).toHaveClass('proof-tab-off');
        const subDrive = screen.getByRole('slider', { name: 'Exciter Sub drive' });
        expect(subDrive.querySelector('[data-knob-well]')?.getAttribute('style')).toContain('var(--proof-quiet)');

        const svg = within(screen.getByRole('region', { name: 'What each band adds' })).getByRole('img');
        expect(svg).toHaveAttribute('height', '478');
    });
});
