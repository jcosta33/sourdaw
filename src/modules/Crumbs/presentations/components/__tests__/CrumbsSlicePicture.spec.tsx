import { act, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { CrumbsSlicePicture } from '../CrumbsSlicePicture';

const sample = {
    peaks: [-0.5, 0.5, -0.25, 0.25],
    frameCount: 1600,
    sampleRate: 1000,
    envelope: { attack: 0.001, hold: 0, decay: 0.3, sustain: 0.5, release: 0.1 },
    tune: 0,
};

function renderPicture() {
    let report: (frame: number) => void = () => {
        throw new Error('The picture never subscribed');
    };
    const view = render(
        <CrumbsSlicePicture
            instanceId="slices"
            sample={sample}
            onPositionSubscribe={(_instanceId, callback) => {
                report = callback;
                return () => undefined;
            }}
        />
    );
    const play = (frame: number) => act(() => report(frame));
    const litKeys = () =>
        Array.from(view.container.querySelectorAll('[data-lit]'), (key) => key.getAttribute('data-key'));
    const part = (slot: string) => view.container.querySelector<HTMLElement>(`[data-slot="${slot}"]`);
    return { play, litKeys, part };
}

describe('CrumbsSlicePicture', () => {
    it('is one image that names the slices and their keys', () => {
        renderPicture();

        expect(
            screen.getByRole('img', { name: 'The sample in 16 equal slices, on the keys C2 to D sharp 3' })
        ).toBeInTheDocument();
    });

    it('shows no playing slice at rest', () => {
        const { litKeys, part } = renderPicture();

        expect(litKeys()).toEqual([]);
        expect(part('playing-lane')).toBeNull();
        expect(part('envelope-line')).toBeNull();
        expect(part('playhead')).not.toBeVisible();
    });

    it('lights the key under the slice that is playing, and clears it when the voice ends', () => {
        const { play, litKeys, part } = renderPicture();

        play(650);
        expect(litKeys()).toEqual(['6']);
        expect(part('playing-lane')).toHaveAttribute('x', '438');
        expect(part('envelope-line')).not.toBeNull();
        expect(part('playhead')).toBeVisible();
        expect(Number.parseFloat(part('playhead')?.style.left ?? '')).toBeCloseTo(40.64, 1);

        play(1250);
        expect(litKeys()).toEqual(['12']);

        play(0);
        expect(litKeys()).toEqual([]);
        expect(part('playhead')).not.toBeVisible();
    });
});
