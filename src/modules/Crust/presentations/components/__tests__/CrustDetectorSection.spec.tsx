import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { openKnobGestures } from '../../../__tests__/openKnobGestures';
import { type CrustPatch, DEFAULT_CRUST_PATCH } from '../../../models/CrustPatch';
import { CrustDetectorSection } from '../CrustDetectorSection';

function renderDetector(patch: Partial<CrustPatch> = {}) {
    const setParam = vi.fn<(key: keyof CrustPatch, value: unknown, transient?: boolean) => void>();
    const gestures = openKnobGestures();
    const section = (shown: Partial<CrustPatch>) => (
        <CrustDetectorSection patch={{ ...DEFAULT_CRUST_PATCH, ...shown }} setParam={setParam} gestures={gestures} />
    );
    const view = render(section(patch));

    return { setParam, rerender: (next: Partial<CrustPatch>) => view.rerender(section(next)) };
}

const knob = (name: string): HTMLElement => screen.getByRole('slider', { name });

const typeButton = (name: string): HTMLElement => screen.getByRole('button', { name: `Type ${name}` });

function openTypedValue(name: string, typed: string): HTMLElement {
    fireEvent.click(typeButton(name));
    const box = screen.getByRole('textbox');
    fireEvent.change(box, { target: { value: typed } });

    return box;
}

describe('Crust detector', () => {
    it('holds its knobs in a group named Detector', () => {
        renderDetector();
        const detector = within(screen.getByRole('group', { name: 'Detector' }));

        for (const name of ['Link transients', 'Link release', 'Frequency']) {
            expect(detector.getByRole('slider', { name })).toBeInTheDocument();
        }
    });

    it.each([
        ['Link transients', 'channelLinkTransient'],
        ['Link release', 'channelLinkRelease'],
    ] as const)('%s takes a typed whole number on Enter, once, and takes focus back', (name, key) => {
        const { setParam } = renderDetector({ channelLinkTransient: 80, channelLinkRelease: 80 });
        expect(typeButton(name)).toHaveTextContent('80%');
        const box = openTypedValue(name, '42.6');
        expect(box).toHaveValue('42.6');
        expect(box).toHaveAccessibleName(name);

        // False says Enter's default action was prevented, so it cannot press the button that takes focus.
        expect(fireEvent.keyDown(box, { key: 'Enter' })).toBe(false);

        expect(setParam.mock.calls).toEqual([[key, 43]]);
        expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
        expect(typeButton(name)).toHaveFocus();
    });

    it.each([
        ['250', 100],
        ['-5', 0],
    ])('clamps a typed %s to %s', (typed, written) => {
        const { setParam } = renderDetector({ channelLinkTransient: 80 });

        fireEvent.keyDown(openTypedValue('Link transients', typed), { key: 'Enter' });

        expect(setParam.mock.calls).toEqual([['channelLinkTransient', written]]);
    });

    it.each(['', '   ', 'loud'])('writes nothing on Enter when %j is typed', (typed) => {
        const { setParam } = renderDetector({ channelLinkTransient: 80 });

        fireEvent.keyDown(openTypedValue('Link transients', typed), { key: 'Enter' });

        expect(setParam).not.toHaveBeenCalled();
        expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
        expect(typeButton('Link transients')).toHaveFocus();
    });

    it.each([
        ['Enter', (box: HTMLElement) => fireEvent.keyDown(box, { key: 'Enter' })],
        ['leaving', (box: HTMLElement) => act(() => box.blur())],
    ])('writes nothing on %s in an untouched box, so a value changed meanwhile stands', (_ending, end) => {
        const { setParam, rerender } = renderDetector({ channelLinkTransient: 80 });
        // An edit in an earlier opening must not count for the next one.
        fireEvent.keyDown(openTypedValue('Link transients', '20'), { key: 'Escape' });
        fireEvent.click(typeButton('Link transients'));
        rerender({ channelLinkTransient: 30 });

        end(screen.getByRole('textbox'));

        expect(setParam).not.toHaveBeenCalled();
        expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
        expect(typeButton('Link transients')).toHaveTextContent('30%');
    });

    it('writes nothing on Escape and gives focus back', () => {
        const { setParam } = renderDetector({ channelLinkTransient: 80 });

        fireEvent.keyDown(openTypedValue('Link transients', '20'), { key: 'Escape' });

        expect(setParam).not.toHaveBeenCalled();
        expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
        expect(typeButton('Link transients')).toHaveFocus();
    });

    it('writes what was typed once on blur, and gives focus back when no other control took it', () => {
        const { setParam } = renderDetector({ channelLinkTransient: 80 });
        const box = openTypedValue('Link transients', '20');

        act(() => box.blur());

        expect(setParam.mock.calls).toEqual([['channelLinkTransient', 20]]);
        expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
        expect(typeButton('Link transients')).toHaveFocus();
    });

    it('writes what was typed once when focus moves to another control, and leaves it there', () => {
        const { setParam } = renderDetector({ channelLinkTransient: 80 });
        openTypedValue('Link transients', '20');

        act(() => knob('Frequency').focus());

        expect(setParam.mock.calls).toEqual([['channelLinkTransient', 20]]);
        expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
        expect(knob('Frequency')).toHaveFocus();
    });

    it('writes what was typed once on a press elsewhere', () => {
        const { setParam } = renderDetector({ channelLinkTransient: 80 });
        openTypedValue('Link transients', '20');

        fireEvent.pointerDown(screen.getByRole('heading', { name: 'Detector' }));

        expect(setParam.mock.calls).toEqual([['channelLinkTransient', 20]]);
        expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    });

    it('stays open for a press on the box itself', () => {
        const { setParam } = renderDetector({ channelLinkTransient: 80 });
        const box = openTypedValue('Link transients', '20');

        fireEvent.pointerDown(box);

        expect(screen.getByRole('textbox')).toHaveValue('20');
        expect(setParam).not.toHaveBeenCalled();
    });

    it('stays open with its text when the window loses focus', () => {
        const { setParam } = renderDetector({ channelLinkTransient: 80 });
        const box = openTypedValue('Link transients', '20');

        // A blur that leaves the box as the focused element is what a window losing focus sends.
        fireEvent.blur(box);

        expect(screen.getByRole('textbox')).toHaveValue('20');
        expect(box).toHaveFocus();
        expect(setParam).not.toHaveBeenCalled();
    });

    it('offers typing under the two link knobs only', () => {
        renderDetector();

        expect(screen.getAllByRole('button', { name: /^Type / })).toHaveLength(2);
    });

    it.each([
        ['Link transients', 'channelLinkTransient'],
        ['Link release', 'channelLinkRelease'],
    ] as const)('%s moves a whole step with Shift held', (name, key) => {
        const { setParam } = renderDetector({ channelLinkTransient: 50, channelLinkRelease: 50 });

        fireEvent.keyDown(knob(name), { key: 'ArrowUp', shiftKey: true });

        expect(setParam.mock.calls[0]?.slice(0, 2)).toEqual([key, 51]);
    });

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
