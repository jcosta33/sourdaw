import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { openKnobGestures } from '../../../__tests__/openKnobGestures';
import { type CrustPatch, DEFAULT_CRUST_PATCH } from '../../../models/CrustPatch';
import { CrustDetectorSection } from '../CrustDetectorSection';

function renderDetector(patch: Partial<CrustPatch> = {}) {
    const setParam = vi.fn<(key: keyof CrustPatch, value: unknown, transient?: boolean) => void>();
    render(
        <CrustDetectorSection
            patch={{ ...DEFAULT_CRUST_PATCH, ...patch }}
            setParam={setParam}
            gestures={openKnobGestures()}
        />
    );

    return { setParam };
}

const knob = (name: string): HTMLElement => screen.getByRole('slider', { name });

describe('Crust detector', () => {
    it('names its knobs and says their values with units', () => {
        renderDetector({ channelLinkTransient: 80, channelLinkRelease: 100, scHpfFreq: 60 });

        expect(screen.getByRole('heading', { level: 2, name: 'Detector' })).toBeVisible();
        expect(knob('Link transients')).toHaveAttribute('aria-valuetext', '80%');
        expect(knob('Link release')).toHaveAttribute('aria-valuetext', '100%');
        expect(knob('Frequency')).toHaveAttribute('aria-valuetext', '60 Hz');
    });

    it.each([
        ['Link transients', 'channelLinkTransient', 49],
        ['Link release', 'channelLinkRelease', 49],
        ['Frequency', 'scHpfFreq', 59],
    ] as const)('%s writes its own parameter', (name, key, next) => {
        const { setParam } = renderDetector({
            channelLinkTransient: 50,
            channelLinkRelease: 50,
            scHpfEnabled: true,
        });

        fireEvent.keyDown(knob(name), { key: 'ArrowDown' });

        expect(setParam.mock.calls[0]?.slice(0, 2)).toEqual([key, next]);
    });

    // A release write that is not marked as a preview is recorded at the moment of release, as every knob's is.
    it('previews a link drag and writes once on release', () => {
        const { setParam } = renderDetector();
        const link = knob('Link transients');
        Object.defineProperties(link, {
            setPointerCapture: { configurable: true, value: vi.fn() },
            releasePointerCapture: { configurable: true, value: vi.fn() },
        });

        fireEvent.pointerDown(link, { button: 0, pointerId: 1, clientY: 100 });
        fireEvent.pointerMove(link, { pointerId: 1, clientY: 140 });
        fireEvent.pointerUp(link, { pointerId: 1 });

        expect(setParam.mock.calls.map((call) => call[2])).toEqual([true, false]);
        expect(setParam.mock.calls[1]?.[1]).toBe(setParam.mock.calls[0]?.[1]);
    });

    it.each([
        [false, true],
        [true, false],
    ])('switches the High-pass from %s to %s', (before, after) => {
        const { setParam } = renderDetector({ scHpfEnabled: before });
        const key = screen.getByRole('button', { name: 'High-pass' });
        expect(key).toHaveAttribute('aria-pressed', String(before));

        fireEvent.click(key);

        expect(setParam).toHaveBeenCalledExactlyOnceWith('scHpfEnabled', after);
    });

    it('keeps Frequency on screen but dead while the High-pass is off', () => {
        const { setParam } = renderDetector({ scHpfEnabled: false });

        expect(knob('Frequency')).toHaveAttribute('aria-disabled', 'true');
        expect(knob('Frequency')).toHaveAccessibleDescription('Turn High-pass on first');
        fireEvent.keyDown(knob('Frequency'), { key: 'ArrowUp' });
        expect(setParam).not.toHaveBeenCalled();
    });

    it('lets Frequency be set once the High-pass is on', () => {
        renderDetector({ scHpfEnabled: true });

        expect(knob('Frequency')).not.toHaveAttribute('aria-disabled', 'true');
    });
});
