import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { openKnobGestures } from '../../../__tests__/openKnobGestures';
import { type CrustPatch, DEFAULT_CRUST_PATCH } from '../../../models/CrustPatch';
import { CrustTimingSection } from '../CrustTimingSection';

const SET_BY_ALGORITHM = 'Set by the algorithm. Turn Auto off to use it';

function renderTiming(patch: Partial<CrustPatch> = {}) {
    const setParam = vi.fn<(key: keyof CrustPatch, value: unknown, transient?: boolean) => void>();
    const gestures = openKnobGestures();
    const section = (next: Partial<CrustPatch>) => (
        <CrustTimingSection patch={{ ...DEFAULT_CRUST_PATCH, ...next }} setParam={setParam} gestures={gestures} />
    );
    const rendered = render(section(patch));

    return { setParam, rerenderPatch: (next: Partial<CrustPatch>) => rendered.rerender(section(next)) };
}

const knob = (name: string): HTMLElement => screen.getByRole('slider', { name });
const autoKey = (name: string): HTMLElement => screen.getByRole('button', { name });

describe('Crust timing', () => {
    it('reports the capped attack while retaining the requested value', () => {
        const setParam = vi.fn();
        render(
            <CrustTimingSection
                patch={{ ...DEFAULT_CRUST_PATCH, attack: 50, attackAuto: false, lookahead: 2, truePeak: true }}
                setParam={setParam}
                gestures={openKnobGestures()}
                sampleRate={48000}
            />
        );

        expect(knob('Attack')).toHaveAttribute('aria-valuenow', '50');
        expect(knob('Attack')).toHaveAttribute('aria-valuetext', '50 ms · Effective 1.88 ms');
        expect(setParam).not.toHaveBeenCalled();
    });

    it('prints literal Lookahead values at zero and at fractions of a millisecond', () => {
        const { rerenderPatch } = renderTiming({ lookahead: 0 });
        expect(knob('Lookahead')).toHaveAttribute('aria-valuetext', '0 ms');
        expect(screen.getByText('0 ms')).toBeVisible();

        rerenderPatch({ lookahead: 0.1 });
        expect(screen.getByText('0.1 ms')).toBeVisible();

        rerenderPatch({ lookahead: 2 });
        expect(screen.getByText('2 ms')).toBeVisible();
    });

    it('prints manual Attack and Release times, and Auto while the algorithm sets them', () => {
        const manual = { attack: 2.5, attackAuto: false, release: 100, releaseAuto: false };
        const { rerenderPatch } = renderTiming(manual);
        expect(knob('Attack')).toHaveAttribute('aria-valuenow', '2.5');
        expect(knob('Attack')).toHaveAttribute('aria-valuetext', '2.5 ms');
        expect(knob('Release')).toHaveAttribute('aria-valuetext', '100 ms');

        rerenderPatch({ ...manual, attack: 0 });
        expect(knob('Attack')).toHaveAttribute('aria-valuetext', '0 ms');

        rerenderPatch({ ...manual, attackAuto: true, releaseAuto: true });
        expect(knob('Attack')).toHaveAttribute('aria-valuetext', 'Auto');
        expect(knob('Release')).toHaveAttribute('aria-valuetext', 'Auto');
    });

    it('says a zero Release is automatic while its Auto is off, and writes nothing', () => {
        const zero = { release: 0, releaseAuto: false };
        const { setParam, rerenderPatch } = renderTiming(zero);
        expect(knob('Release')).toHaveAttribute('aria-valuenow', '0');
        expect(knob('Release')).toHaveAttribute('aria-valuetext', 'Auto (0 ms)');
        expect(screen.getByText('Auto (0 ms)')).toBeVisible();
        expect(autoKey('Release auto')).toHaveAttribute('aria-pressed', 'false');

        rerenderPatch({ ...zero, release: 100 });
        expect(knob('Release')).toHaveAttribute('aria-valuetext', '100 ms');
        expect(screen.getByText('100 ms')).toBeVisible();

        rerenderPatch({ ...zero, releaseAuto: true });
        expect(knob('Release')).toHaveAttribute('aria-valuetext', 'Auto');
        expect(setParam).not.toHaveBeenCalled();
    });

    it.each([
        ['Attack', { attackAuto: true, releaseAuto: false }, 'Release'],
        ['Release', { attackAuto: false, releaseAuto: true }, 'Attack'],
    ] as const)('holds %s dead while its Auto is on and leaves the other live', (dead, patch, live) => {
        const { setParam } = renderTiming(patch);

        expect(knob(dead)).toHaveAttribute('aria-disabled', 'true');
        expect(knob(dead)).toHaveAccessibleDescription(SET_BY_ALGORITHM);
        fireEvent.keyDown(knob(dead), { key: 'ArrowUp' });
        expect(setParam).not.toHaveBeenCalled();

        expect(knob(live)).not.toHaveAttribute('aria-disabled', 'true');
        expect(knob(live)).not.toHaveAccessibleDescription(SET_BY_ALGORITHM);
    });

    it.each([
        ['Attack auto', 'attackAuto'],
        ['Release auto', 'releaseAuto'],
    ] as const)('%s writes only its own switch, both ways', (name, key) => {
        const { setParam, rerenderPatch } = renderTiming();
        expect(autoKey(name)).toHaveAttribute('aria-pressed', 'true');

        fireEvent.click(autoKey(name));
        expect(setParam).toHaveBeenCalledExactlyOnceWith(key, false);

        rerenderPatch({ [key]: false });
        expect(autoKey(name)).toHaveAttribute('aria-pressed', 'false');
        fireEvent.click(autoKey(name));
        expect(setParam).toHaveBeenLastCalledWith(key, true);
    });

    it.each([
        ['Lookahead', 'lookahead', 2.1],
        ['Attack', 'attack', 0.5],
        ['Release', 'release', 5],
    ] as const)('steps %s by its own step', (name, key, next) => {
        const { setParam } = renderTiming({ attackAuto: false, releaseAuto: false });

        fireEvent.keyDown(knob(name), { key: 'ArrowUp' });

        expect(setParam.mock.calls[0]?.[0]).toBe(key);
        expect(setParam.mock.calls[0]?.[1]).toBeCloseTo(next, 6);
    });
});
