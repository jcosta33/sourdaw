import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { type CrustPatch, DEFAULT_CRUST_PATCH } from '../../../models/CrustPatch';
import { crustCrossoverFrequencies } from '../../helpers/crustCrossoverFrequencies';
import { crustHitRun } from '../../helpers/crustHitRun';
import { CrustLandScreen } from '../CrustLandScreen';

/** Punchy with 80% transient link, five bands, mid/side. */
const PUNCHY_BUS: Partial<CrustPatch> = {
    algorithm: 'punchy',
    channelLinkTransient: 80,
    multiBand: '5band',
    stereoMode: 'ms',
};

function renderLand(patch: Partial<CrustPatch> = PUNCHY_BUS, hitHz = 200) {
    const settings = { ...DEFAULT_CRUST_PATCH, ...patch };
    const onMoveHit = vi.fn<(frequencyHz: number) => void>();
    const { container } = render(
        <CrustLandScreen
            run={crustHitRun(settings, { frequencyHz: hitHz, pan: 0 }, 48_000)}
            multiBand={settings.multiBand}
            splitsHz={crustCrossoverFrequencies(settings, 48_000)}
            hitHz={hitHz}
            onMoveHit={onMoveHit}
        />
    );

    return {
        onMoveHit,
        slot: (name: string) => Array.from(container.querySelectorAll(`[data-slot="${name}"]`)),
        picture: screen.getByRole('group', { name: /^What one hit does to the whole spectrum/u }),
        handle: screen.getByRole('slider', { name: 'Frequency of the hit' }),
    };
}

const textsOf = (elements: readonly Element[]): (string | null)[] => elements.map((element) => element.textContent);

describe('Crust land screen', () => {
    it('says the most each band takes from the hit, and what the final stage takes', () => {
        const { slot } = renderLand();

        expect(textsOf(slot('band-take'))).toEqual(['0 dB', '0 dB', '−5.8 dB', '0 dB', '0 dB']);
        expect(textsOf(slot('final-stage'))).toEqual(['−0.4 dB']);
        expect(slot('band').map((band) => band.getAttribute('data-catching'))).toEqual([
            'false',
            'false',
            'true',
            'false',
            'false',
        ]);
    });

    it('names the bands, draws a line at each split and prints the splits apart from the round frequencies', () => {
        const { slot, picture } = renderLand();

        const name = '5 bands, split at 32 Hz, 80 Hz, 2 kHz and 8 kHz';
        expect(screen.getByRole('img', { name })).toBeInTheDocument();
        expect(slot('split-line')).toHaveLength(4);
        const splits = Array.from(picture.querySelectorAll('[data-split="true"]'));
        expect(textsOf(splits)).toEqual(['32 Hz', '80 Hz', '2 kHz', '8 kHz']);
        expect(textsOf(Array.from(picture.querySelectorAll('[data-split="false"]')))).toContain('20 kHz');
    });

    it('draws one band and no split when wideband', () => {
        const { slot } = renderLand({ multiBand: 'wideband' });

        expect(screen.getByRole('img', { name: 'One band from 20 Hz to 20 kHz' })).toBeInTheDocument();
        expect(slot('band')).toHaveLength(1);
        expect(slot('band-take')).toHaveLength(1);
        expect(slot('split-line')).toHaveLength(0);
    });

    it('draws one line for two splits on one frequency, and gives the bands under the scale no figure', () => {
        // The lowest two splits both fall on 20 Hz, where the scale starts.
        const { slot } = renderLand({ multiBand: '5band', crossover1: 20 });

        expect(slot('split-line')).toHaveLength(3);
        expect(slot('band')).toHaveLength(5);
        expect(slot('band-take')).toHaveLength(3);
    });

    it('draws the gain over time as rows from the back to the front', () => {
        const { slot } = renderLand();

        const starts = slot('land-row').map((row) => Number(row.getAttribute('d')?.slice(1).split(' ')[0]));

        expect(starts).toHaveLength(41);
        // Each row starts further out than the one behind it, so they are drawn back to front.
        expect(starts).toEqual(starts.toSorted((first, second) => second - first));
        expect(starts.at(-1)).toBe(60);
    });

    it('says where the hit lies', () => {
        const { handle } = renderLand(PUNCHY_BUS, 1_500);

        expect(handle).toHaveAttribute('aria-valuemin', '20');
        expect(handle).toHaveAttribute('aria-valuemax', '20000');
        expect(handle).toHaveAttribute('aria-valuenow', '1500');
        expect(handle).toHaveAttribute('aria-valuetext', '1.5 kHz');
    });

    it.each([
        ['ArrowRight', 211.89],
        ['ArrowLeft', 188.77],
        ['PageUp', 400],
        ['PageDown', 100],
        ['Home', 20],
        ['End', 20_000],
    ])('moves a 200 Hz hit with %s', (key, expected) => {
        const { handle, onMoveHit } = renderLand();

        fireEvent.keyDown(handle, { key });

        expect(onMoveHit).toHaveBeenCalledExactlyOnceWith(expect.closeTo(expected, 1));
    });

    it('moves the hit to the frequency a drag points at, and no further than the scale', () => {
        const { picture, onMoveHit } = renderLand();
        // 1 kHz stands 1.699 of the three decades along the 1048 px scale that starts at 60.
        const oneKilohertz = 60 + (1_048 * Math.log10(1_000 / 20)) / 3;

        fireEvent.pointerDown(picture, { pointerId: 1, button: 0, clientX: oneKilohertz, clientY: 100 });

        expect(onMoveHit).toHaveBeenLastCalledWith(expect.closeTo(1_000, 0));

        fireEvent.pointerMove(picture, { pointerId: 1, clientX: 0, clientY: 100 });

        expect(onMoveHit).toHaveBeenLastCalledWith(20);
    });
});
