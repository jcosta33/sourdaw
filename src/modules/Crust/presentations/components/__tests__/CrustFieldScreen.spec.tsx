import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { contrastRatio, mix, readThemeToken, THEMES } from '#/styles/testing/themeTokens';

import { type CrustPatch, type CrustStereoMode, DEFAULT_CRUST_PATCH } from '../../../models/CrustPatch';
import { crustHitRun } from '../../helpers/crustHitRun';
import { CrustFieldScreen } from '../CrustFieldScreen';

function renderField(stereoMode: CrustStereoMode = 'ms', pan = 0) {
    // Punchy with 80% transient link and five bands.
    const settings: CrustPatch = {
        ...DEFAULT_CRUST_PATCH,
        algorithm: 'punchy',
        channelLinkTransient: 80,
        multiBand: '5band',
        stereoMode,
    };
    const onMoveHit = vi.fn<(pan: number) => void>();
    const { container } = render(
        <CrustFieldScreen
            run={crustHitRun(settings, { frequencyHz: 200, pan }, 48_000)}
            pan={pan}
            onMoveHit={onMoveHit}
        />
    );

    return {
        onMoveHit,
        takenFill: () => container.querySelector('[fill-rule="evenodd"]'),
        slot: (name: string) => Array.from(container.querySelectorAll(`[data-slot="${name}"]`)),
        picture: screen.getByRole('group', { name: 'What the hit does to the stereo field' }),
        handle: screen.getByRole('slider', { name: 'Place of the hit in the stereo field' }),
    };
}

describe('Crust field screen', () => {
    it('says what mid and side lose at a centred hit', () => {
        const { slot } = renderField('ms');

        expect(screen.getByText('Mid')).toBeInTheDocument();
        expect(screen.getByText('Side')).toBeInTheDocument();
        expect(slot('channel-take').map((take) => take.textContent)).toEqual(['−6.0 dB', '−3.6 dB']);
    });

    it('names left and right in stereo', () => {
        renderField('stereo');

        expect(screen.getByText('Left')).toBeInTheDocument();
        expect(screen.getByText('Right')).toBeInTheDocument();
        expect(screen.queryByText('Mid')).not.toBeInTheDocument();
    });

    it('draws the field at the hit and four times as it opens again', () => {
        const { slot } = renderField();

        expect(slot('field-pressed')).toHaveLength(1);
        expect(slot('field-later')).toHaveLength(4);
        expect(slot('field-move')).toHaveLength(11);
    });

    it.each(THEMES)('draws each later ring at 3:1 or better, fainter the later it is, in the %s theme', (theme) => {
        const { slot, takenFill } = renderField();
        const rings = slot('field-later');
        const bed = readThemeToken(theme, '--color-screen');
        // The rings lie mostly in what the hit took, which is tinted over the screen's bed.
        const tint = Number(takenFill()?.getAttribute('fill-opacity'));
        const taken = mix(readThemeToken(theme, '--color-screen-reduction'), bed, tint);
        const colour = readThemeToken(theme, '--color-part-indigo');
        const innerTint = Number(slot('field-inner')[0]?.getAttribute('opacity'));
        const inner = mix(colour, bed, innerTint);
        const opacities = rings.map((ring) => Number(ring.getAttribute('stroke-opacity')));

        expect(rings).toHaveLength(4);
        for (const ring of rings) {
            expect(ring).toHaveAttribute('stroke', 'var(--color-part-indigo)');
        }
        for (const opacity of opacities) {
            for (const ground of [bed, taken, inner]) {
                expect(contrastRatio(mix(colour, ground, opacity), ground), `${opacity}`).toBeGreaterThanOrEqual(3);
            }
        }
        expect(opacities).toEqual([...new Set(opacities)].sort((first, second) => second - first));
    });

    it.each(THEMES)('keeps the untouched ring and the focus ring at 3:1 over the fills in the %s theme', (theme) => {
        const { slot, takenFill } = renderField();
        const bed = readThemeToken(theme, '--color-screen');
        const tint = Number(takenFill()?.getAttribute('fill-opacity'));
        const taken = mix(readThemeToken(theme, '--color-screen-reduction'), bed, tint);
        const innerTint = Number(slot('field-inner')[0]?.getAttribute('opacity'));
        const inner = mix(readThemeToken(theme, '--color-part-indigo'), bed, innerTint);

        expect(slot('field-untouched')[0]).toHaveClass('stroke-choice-idle');
        expect(contrastRatio(readThemeToken(theme, '--color-choice-idle'), taken)).toBeGreaterThanOrEqual(3);
        for (const ground of [taken, inner]) {
            expect(contrastRatio(readThemeToken(theme, '--color-border-focus'), ground)).toBeGreaterThanOrEqual(3);
        }
    });

    it.each([
        [0, '0', 'Center'],
        [-45, '-45', '100% left'],
        [22.5, '23', '50% right'],
    ])('says where a hit at %s degrees lies', (pan, now, text) => {
        const { handle } = renderField('ms', pan);

        expect(handle).toHaveAttribute('aria-valuemin', '-45');
        expect(handle).toHaveAttribute('aria-valuemax', '45');
        expect(handle).toHaveAttribute('aria-valuenow', now);
        expect(handle).toHaveAttribute('aria-valuetext', text);
    });

    it.each([
        ['ArrowRight', 4.5],
        ['ArrowLeft', -4.5],
        ['PageUp', 22.5],
        ['Home', -45],
        ['End', 45],
    ])('moves a centred hit with %s', (key, expected) => {
        const { handle, onMoveHit } = renderField();

        fireEvent.keyDown(handle, { key });

        expect(onMoveHit).toHaveBeenCalledExactlyOnceWith(expected);
    });

    it('moves the hit to the side a drag points at, settling in the centre when the drag is near it', () => {
        const { picture, onMoveHit } = renderField();
        // The field's centre stands at 150 across and 134 down.
        fireEvent.pointerDown(picture, { pointerId: 1, button: 0, clientX: 210, clientY: 74 });

        expect(onMoveHit).toHaveBeenLastCalledWith(expect.closeTo(45, 9));

        fireEvent.pointerMove(picture, { pointerId: 1, clientX: 152, clientY: 34 });

        expect(onMoveHit).toHaveBeenLastCalledWith(0);
    });
});
