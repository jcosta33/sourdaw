import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { Slider } from '../slider';

/** jsdom lays nothing out, so the root gets a 100px box and the capture a browser would hold. */
const layOut = (container: HTMLElement): HTMLElement => {
    const root = container.querySelector('[data-slot="slider"]');
    if (!(root instanceof HTMLElement)) {
        throw new TypeError('Missing slider');
    }
    let held = false;
    Object.defineProperties(root, {
        setPointerCapture: { configurable: true, value: () => (held = true) },
        releasePointerCapture: { configurable: true, value: () => (held = false) },
        hasPointerCapture: { configurable: true, value: () => held },
    });
    vi.spyOn(root, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 100, 26));
    return root;
};

describe('a bar slider under a menu press or a typed value', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it.each([
        { press: 'a Ctrl press on a Mac', platform: 'MacIntel', init: { button: 0, ctrlKey: true } },
        { press: 'a secondary press with Cmd', platform: 'MacIntel', init: { button: 2, metaKey: true } },
        { press: 'a secondary press with Ctrl', platform: 'Win32', init: { button: 2, ctrlKey: true } },
    ])('neither moves nor resets a bar on $press', ({ platform, init }) => {
        vi.spyOn(window.navigator, 'platform', 'get').mockReturnValue(platform);
        const onValueChange = vi.fn();
        const onValueCommit = vi.fn();
        const { container } = render(
            <Slider
                look="bar"
                value={[30]}
                defaultValue={[25]}
                onValueChange={onValueChange}
                onValueCommit={onValueCommit}
                aria-label="Send"
            />
        );
        const root = layOut(container);

        for (const target of [root, screen.getByRole('slider', { name: 'Send' })]) {
            fireEvent.pointerDown(target, { pointerId: 1, clientX: 80, clientY: 2, ...init });
            fireEvent.pointerMove(target, { pointerId: 1, clientX: 90, clientY: 2 });
            fireEvent.pointerUp(target, { pointerId: 1 });
        }

        expect(onValueChange).not.toHaveBeenCalled();
        expect(onValueCommit).not.toHaveBeenCalled();
    });

    it('hands the typed text to a caller that writes it, and reports no value of its own', () => {
        const write = vi.fn();
        const onValueChange = vi.fn();
        const onValueCommit = vi.fn();
        render(
            <Slider
                look="bar"
                value={[30]}
                typedText={{ print: () => 'thirty', write }}
                onValueChange={onValueChange}
                onValueCommit={onValueCommit}
                aria-label="Send"
            />
        );

        fireEvent.doubleClick(screen.getByRole('slider', { name: 'Send' }));
        fireEvent.change(screen.getByRole('textbox'), { target: { value: 'forty' } });
        fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });

        expect(write).toHaveBeenCalledExactlyOnceWith('forty', 'thirty');
        expect(onValueChange).not.toHaveBeenCalled();
        expect(onValueCommit).not.toHaveBeenCalled();
        expect(screen.queryByRole('textbox')).toBeNull();
    });

    it('hands no typed text to the caller of a bar disabled while its box was open', () => {
        const write = vi.fn();
        const typedText = { print: () => 'thirty', write };
        const view = render(
            <Slider look="bar" value={[30]} typedText={typedText} onValueChange={vi.fn()} aria-label="Send" />
        );
        fireEvent.doubleClick(screen.getByRole('slider', { name: 'Send' }));
        fireEvent.change(screen.getByRole('textbox'), { target: { value: 'forty' } });

        view.rerender(
            <Slider look="bar" disabled value={[30]} typedText={typedText} onValueChange={vi.fn()} aria-label="Send" />
        );
        expect(screen.queryByRole('textbox')).toBeNull();
        expect(write).not.toHaveBeenCalled();
    });

    it('hands no typed text to the caller before a disabled fieldset updates a bar slider', () => {
        const write = vi.fn();
        const typedText = { print: () => 'thirty', write };
        const { container } = render(
            <fieldset>
                <Slider look="bar" value={[30]} typedText={typedText} onValueChange={vi.fn()} aria-label="Send" />
            </fieldset>
        );
        const fieldset = container.querySelector('fieldset');
        if (!(fieldset instanceof HTMLFieldSetElement)) {
            throw new TypeError('Missing fieldset');
        }
        fireEvent.doubleClick(screen.getByRole('slider', { name: 'Send' }));
        const box = screen.getByRole('textbox');
        fireEvent.change(box, { target: { value: 'forty' } });

        fieldset.disabled = true;
        fireEvent.keyDown(box, { key: 'Enter' });

        expect(screen.queryByRole('textbox')).toBeNull();
        expect(write).not.toHaveBeenCalled();
    });
});
