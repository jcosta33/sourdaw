import { type ComponentProps, type ReactNode, useState } from 'react';

import { act, fireEvent, render, screen, type RenderResult } from '@testing-library/react';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { utilityBody } from '#/styles/testing/controlSurfaces';

import { Dialog, DialogContent, DialogTitle } from '../dialog';
import { Popover, PopoverContent, PopoverTrigger } from '../popover';
import { Slider } from '../slider';

type SliderHandler = (value: number[]) => void;

type SurfaceProps = { children: ReactNode; onEscapeKeyDown: () => void };

const PopoverSurface = ({ children, onEscapeKeyDown }: SurfaceProps) => (
    <Popover defaultOpen>
        <PopoverTrigger>Open</PopoverTrigger>
        <PopoverContent onEscapeKeyDown={onEscapeKeyDown}>{children}</PopoverContent>
    </Popover>
);

const DialogSurface = ({ children, onEscapeKeyDown }: SurfaceProps) => (
    <Dialog defaultOpen>
        <DialogContent aria-describedby={undefined} onEscapeKeyDown={onEscapeKeyDown}>
            <DialogTitle>Surface</DialogTitle>
            {children}
        </DialogContent>
    </Dialog>
);

/** The fill of a level that applies: the colour its group sets, else the patina. */
const PART_FILL_CLASS_NAME = 'bg-(--part-color,var(--color-control-fill-patina))';

describe('Slider', () => {
    it.each(['cap', 'bar'] as const)('fills a %s slider in the part colour, else the patina', (look) => {
        const { container } = render(<Slider look={look} value={[30]} aria-label="Level" />);

        expect(container.querySelector('[data-slot="slider-range"]')).toHaveClass(PART_FILL_CLASS_NAME);
    });

    it('should render a slider with one thumb by default', () => {
        render(<Slider min={0} max={100} aria-label="Level" />);
        expect(screen.getByRole('slider', { name: 'Level' })).toBeInTheDocument();
    });

    it('reads the value text on the element that has the slider role', () => {
        render(<Slider min={0} max={100} value={[0]} aria-label="Level" aria-valuetext="Silent" />);

        expect(screen.getByRole('slider', { name: 'Level' })).toHaveAttribute('aria-valuetext', 'Silent');
    });

    it('rings the cap under the pointer, and outlines it 1px off the cap under keyboard focus', () => {
        render(<Slider min={0} max={100} aria-label="Level" />);
        const cap = screen.getByRole('slider', { name: 'Level' }).querySelector('span');

        expect(cap).toHaveClass(
            'group-hover/thumb:ring-2',
            'group-hover/thumb:ring-accent-cyan/25',
            'group-focus-visible/thumb:outline-1',
            'group-focus-visible/thumb:outline-offset-1',
            'group-focus-visible/thumb:outline-ring'
        );
    });

    it('draws a 12 by 14 cap, and turns it and its line when the slider stands', () => {
        render(<Slider min={0} max={100} aria-label="Level" />);
        render(<Slider min={0} max={100} orientation="vertical" aria-label="Drawbar" />);
        const lying = screen.getByRole('slider', { name: 'Level' }).querySelector('span');
        const standing = screen.getByRole('slider', { name: 'Drawbar' }).querySelector('span');

        expect(lying).toHaveClass('h-3.5', 'w-3');
        expect(lying).not.toHaveClass('daw-cap-line-lying');
        expect(standing).toHaveClass('h-3', 'w-3.5', 'daw-cap-line-lying');
        expect(utilityBody('daw-cap-line-lying')).toContain('--cap-line-turn: 180deg;');
    });

    it('answers a click on a 16px thumb box, and across a strip at least 6px wide in both directions', () => {
        const { container } = render(<Slider min={0} max={100} aria-label="Level" />);

        expect(screen.getByRole('slider', { name: 'Level' })).toHaveClass('size-4');
        expect(container.querySelector('[data-slot="slider"]')).toHaveClass(
            'data-[orientation=horizontal]:min-h-1.5',
            'data-[orientation=vertical]:min-w-1.5'
        );
    });

    it('stops the drawn track 2px short of each end, where the cap stops', () => {
        const { container } = render(<Slider min={0} max={100} aria-label="Level" />);

        expect(container.querySelector('[data-slot="slider-track"]')).toHaveClass(
            'data-[orientation=horizontal]:mx-0.5',
            'data-[orientation=vertical]:my-0.5'
        );
    });

    it('takes the value under the pointer from the whole slider, not from the shorter track', () => {
        const onValueChange = vi.fn();
        const { container } = render(
            <Slider min={0} max={100} defaultValue={[0]} onValueChange={onValueChange} aria-label="Level" />
        );
        const boxes = { slider: { left: 0, width: 200 }, 'slider-track': { left: 2, width: 196 } };
        for (const [slot, { left, width }] of Object.entries(boxes)) {
            const element = container.querySelector(`[data-slot="${slot}"]`);
            if (!(element instanceof HTMLElement)) {
                throw new TypeError(`Missing ${slot}`);
            }
            vi.spyOn(element, 'getBoundingClientRect').mockReturnValue(new DOMRect(left, 0, width, 20));
            Object.assign(element, { setPointerCapture: () => undefined, hasPointerCapture: () => false });
        }

        // Pressing the thumb only picks it up; a press anywhere else moves it there.
        const track = container.querySelector('[data-slot="slider-track"]');
        if (track === null) {
            throw new TypeError('Missing track');
        }
        fireEvent.pointerDown(track, { pointerId: 1, clientX: 50 });

        // 50 of 200 is 25. Read from the track it would be 48 of 196, which steps to 24.
        expect(onValueChange).toHaveBeenLastCalledWith([25]);
    });

    it("draws the cap's line as a fill in forced colours, which drop gradients", () => {
        render(<Slider min={0} max={100} aria-label="Level" />);
        render(<Slider min={0} max={100} orientation="vertical" aria-label="Drawbar" />);
        const line = [
            'forced-colors:bg-[Canvas]',
            'forced-colors:after:absolute',
            'forced-colors:after:bg-[CanvasText]',
        ];

        expect(screen.getByRole('slider', { name: 'Level' }).querySelector('span')).toHaveClass(
            ...line,
            'forced-colors:after:w-px'
        );
        expect(screen.getByRole('slider', { name: 'Drawbar' }).querySelector('span')).toHaveClass(
            ...line,
            'forced-colors:after:h-px'
        );
    });

    it('keeps the filled part and the slot line apart in forced colours', () => {
        const { container } = render(<Slider min={0} max={100} aria-label="Level" />);

        expect(container.querySelector('[data-slot="slider-range"]')).toHaveClass('forced-colors:bg-[Highlight]');
        expect(container.querySelector('[data-slot="slider-track"]')).toHaveClass(
            'forced-colors:before:bg-[CanvasText]'
        );
    });

    it('should call onValueChange when value updates from controlled props', () => {
        const onValueChange = vi.fn();
        const { rerender } = render(
            <Slider value={[10]} min={0} max={100} onValueChange={onValueChange} aria-label="Gain" />
        );
        rerender(<Slider value={[20]} min={0} max={100} onValueChange={onValueChange} aria-label="Gain" />);
        expect(screen.getByRole('slider', { name: 'Gain' })).toHaveAttribute('aria-valuenow', '20');
    });

    it('puts a description on the thumb, which takes focus', () => {
        render(
            <>
                <span id="gain-fact">Applies at once.</span>
                <Slider value={[10]} aria-label="Gain" aria-describedby="gain-fact" />
            </>
        );

        expect(screen.getByRole('slider', { name: 'Gain' })).toHaveAccessibleDescription('Applies at once.');
    });

    it('should reset to default when meta+pointer down on thumb with handlers', () => {
        const onValueChange = vi.fn();
        render(
            <Slider value={[50]} defaultValue={[25]} min={0} max={100} onValueChange={onValueChange} aria-label="Pan" />
        );
        const thumb = screen.getByRole('slider', { name: 'Pan' });
        fireEvent.pointerDown(thumb, { pointerId: 1, metaKey: true });
        expect(onValueChange).toHaveBeenCalledWith([25]);
    });

    it.each([
        { press: 'Cmd on a Mac', platform: 'MacIntel', init: { button: 0, metaKey: true } },
        { press: 'Ctrl off a Mac', platform: 'Win32', init: { button: 0, ctrlKey: true } },
    ])('resets on a thumb press with $press', ({ platform, init }) => {
        const platformSpy = vi.spyOn(window.navigator, 'platform', 'get').mockReturnValue(platform);
        onTestFinished(() => platformSpy.mockRestore());
        const onValueChange = vi.fn();
        render(
            <Slider value={[50]} defaultValue={[25]} min={0} max={100} onValueChange={onValueChange} aria-label="Pan" />
        );

        fireEvent.pointerDown(screen.getByRole('slider', { name: 'Pan' }), { pointerId: 1, ...init });

        expect(onValueChange).toHaveBeenCalledExactlyOnceWith([25]);
    });

    it.each([
        { press: 'a Ctrl press on a Mac', platform: 'MacIntel', init: { button: 0, ctrlKey: true } },
        { press: 'a secondary press with Cmd', platform: 'MacIntel', init: { button: 2, metaKey: true } },
        { press: 'a secondary press with Ctrl', platform: 'Win32', init: { button: 2, ctrlKey: true } },
    ])('leaves the level alone on $press on the thumb', ({ platform, init }) => {
        const platformSpy = vi.spyOn(window.navigator, 'platform', 'get').mockReturnValue(platform);
        onTestFinished(() => platformSpy.mockRestore());
        const onValueChange = vi.fn();
        const onValueCommit = vi.fn();
        render(
            <Slider
                value={[50]}
                defaultValue={[25]}
                min={0}
                max={100}
                onValueChange={onValueChange}
                onValueCommit={onValueCommit}
                aria-label="Pan"
            />
        );
        const thumb = screen.getByRole('slider', { name: 'Pan' });

        expect(fireEvent.pointerDown(thumb, { pointerId: 1, ...init })).toBe(false);
        fireEvent.pointerUp(thumb, { pointerId: 1 });

        expect(onValueChange).not.toHaveBeenCalled();
        expect(onValueCommit).not.toHaveBeenCalled();
    });

    it('neither moves nor commits a level on a Ctrl press on its track on a Mac', () => {
        const platformSpy = vi.spyOn(window.navigator, 'platform', 'get').mockReturnValue('MacIntel');
        onTestFinished(() => platformSpy.mockRestore());
        const onValueChange = vi.fn();
        const onValueCommit = vi.fn();
        const { container } = render(
            <Slider value={[50]} onValueChange={onValueChange} onValueCommit={onValueCommit} aria-label="Level" />
        );
        const root = container.querySelector('[data-slot="slider"]');
        const track = container.querySelector('[data-slot="slider-track"]');
        if (!(root instanceof HTMLElement) || track === null) {
            throw new TypeError('Missing slider');
        }
        vi.spyOn(root, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 100, 20));
        Object.assign(root, {
            setPointerCapture: () => undefined,
            releasePointerCapture: () => undefined,
            hasPointerCapture: () => true,
        });

        fireEvent.pointerDown(track, { pointerId: 1, button: 0, ctrlKey: true, clientX: 80, clientY: 10 });
        fireEvent.pointerUp(track, { pointerId: 1, clientX: 80, clientY: 10 });

        expect(onValueChange).not.toHaveBeenCalled();
        expect(onValueCommit).not.toHaveBeenCalled();
    });

    it('commits a typed value when numeric editing accepts it', () => {
        const onValueChange = vi.fn();
        const onValueCommit = vi.fn();
        render(
            <Slider
                value={[100]}
                onValueChange={onValueChange}
                onValueCommit={onValueCommit}
                min={50}
                max={200}
                aria-label="UI Scale"
            />
        );

        fireEvent.doubleClick(screen.getByRole('slider', { name: 'UI Scale' }));
        fireEvent.change(screen.getByRole('textbox'), { target: { value: '150' } });
        fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });

        expect(onValueChange).toHaveBeenCalledWith([150]);
        expect(onValueCommit).toHaveBeenCalledWith([150]);
    });

    it('opens the value field with its text selected, so typing replaces it', () => {
        render(<Slider value={[40]} onValueChange={vi.fn()} aria-label="Level" />);

        fireEvent.doubleClick(screen.getByRole('slider', { name: 'Level' }));

        const field = screen.getByRole<HTMLInputElement>('textbox');
        expect([field.selectionStart, field.selectionEnd]).toEqual([0, field.value.length]);
    });

    it('commits a true minus sign in a typed value as the minus', () => {
        const onValueChange = vi.fn();
        const onValueCommit = vi.fn();
        render(
            <Slider
                value={[0]}
                onValueChange={onValueChange}
                onValueCommit={onValueCommit}
                min={-200}
                max={200}
                aria-label="Balance"
            />
        );

        fireEvent.doubleClick(screen.getByRole('slider', { name: 'Balance' }));
        fireEvent.change(screen.getByRole('textbox'), { target: { value: '−150' } });
        fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });

        expect(onValueChange).toHaveBeenCalledWith([-150]);
        expect(onValueCommit).toHaveBeenCalledWith([-150]);
    });

    it.each(['', '   ', 'loud'])('writes nothing when %j is typed for a plain number', (text) => {
        const onValueChange = vi.fn();
        const onValueCommit = vi.fn();
        render(<Slider value={[40]} onValueChange={onValueChange} onValueCommit={onValueCommit} aria-label="Level" />);
        fireEvent.doubleClick(screen.getByRole('slider', { name: 'Level' }));

        fireEvent.change(screen.getByRole('textbox'), { target: { value: text } });
        fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });

        expect(onValueChange).not.toHaveBeenCalled();
        expect(onValueCommit).not.toHaveBeenCalled();
    });

    const partOf = (container: HTMLElement, slot: string): HTMLElement => {
        const part = container.querySelector(`[data-slot="${slot}"]`);
        if (!(part instanceof HTMLElement)) {
            throw new TypeError(`Missing ${slot}`);
        }
        return part;
    };

    /** jsdom lays nothing out and holds no pointer, so the element gets the capture a browser would hold. */
    const holdPointer = (element: HTMLElement): void => {
        let held = false;
        Object.defineProperties(element, {
            setPointerCapture: { configurable: true, value: () => (held = true) },
            releasePointerCapture: { configurable: true, value: () => (held = false) },
            hasPointerCapture: { configurable: true, value: () => held },
        });
    };

    /** The root gets a box, 100px wide unless a test needs another, and holds the pointer. */
    const layOut = (container: HTMLElement, width = 100): HTMLElement => {
        const root = partOf(container, 'slider');
        holdPointer(root);
        vi.spyOn(root, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, width, 26));
        return root;
    };

    it('refuses a press, keys, a double click and a modified click when disabled', () => {
        const onValueChange = vi.fn();
        const onValueCommit = vi.fn();
        const { container } = render(
            <Slider
                disabled
                value={[30]}
                defaultValue={[25]}
                onValueChange={onValueChange}
                onValueCommit={onValueCommit}
                aria-label="Level"
            />
        );
        const root = layOut(container);
        const thumb = screen.getByRole('slider', { name: 'Level' });

        fireEvent.pointerDown(root, { pointerId: 1, button: 0, clientX: 80, clientY: 2 });
        fireEvent.pointerMove(root, { pointerId: 1, clientX: 90, clientY: 2 });
        fireEvent.pointerUp(root, { pointerId: 1 });
        fireEvent.keyDown(thumb, { key: 'ArrowRight' });
        fireEvent.keyDown(thumb, { key: 'End' });
        fireEvent.doubleClick(thumb);
        expect(screen.queryByRole('textbox')).toBeNull();
        fireEvent.pointerDown(thumb, { pointerId: 2, metaKey: true });
        fireEvent.pointerDown(thumb, { pointerId: 3, ctrlKey: true });

        expect(onValueChange).not.toHaveBeenCalled();
        expect(onValueCommit).not.toHaveBeenCalled();
    });

    it('refuses a double click and a modified press inside a disabled fieldset', () => {
        const onValueChange = vi.fn();
        const onValueCommit = vi.fn();
        render(
            <fieldset disabled>
                <Slider
                    value={[30]}
                    defaultValue={[25]}
                    onValueChange={onValueChange}
                    onValueCommit={onValueCommit}
                    aria-label="Level"
                />
            </fieldset>
        );
        const thumb = screen.getByRole('slider', { name: 'Level' });

        fireEvent.doubleClick(thumb);
        expect(screen.queryByRole('textbox')).toBeNull();
        fireEvent.pointerDown(thumb, { pointerId: 1, metaKey: true });
        fireEvent.pointerDown(thumb, { pointerId: 2, ctrlKey: true });

        expect(thumb).toHaveAttribute('data-disabled');
        expect(onValueChange).not.toHaveBeenCalled();
        expect(onValueCommit).not.toHaveBeenCalled();
    });

    describe('the bar form', () => {
        it('is a named slider with no cap, on a thumb 24px high and 16px wide', () => {
            render(<Slider look="bar" defaultValue={[50]} aria-label="Send" />);
            const thumb = screen.getByRole('slider', { name: 'Send' });

            expect(thumb).toHaveAttribute('aria-valuenow', '50');
            expect(thumb).toHaveClass('h-6', 'w-4');
            expect(thumb.querySelector('span')).toBeNull();
        });

        it('lays a 3px slot across the whole row, with a line in it only in forced colours', () => {
            const { container } = render(<Slider look="bar" defaultValue={[50]} aria-label="Send" />);
            const track = partOf(container, 'slider-track');

            expect(track).toHaveClass(
                'h-[3px]',
                'w-full',
                'bg-slider-slot',
                'forced-colors:before:absolute',
                'forced-colors:before:bg-[CanvasText]'
            );
            expect(track).not.toHaveClass('data-[orientation=horizontal]:mx-0.5');
            expect(track).not.toHaveClass('before:absolute');
            expect(track).not.toHaveClass('before:bg-slider-line');
        });

        it.each([
            { value: 0, right: '100%' },
            { value: 25, right: '75%' },
            { value: 100, right: '0%' },
        ])('ends the fill at $value of the full width', ({ value, right }) => {
            const { container } = render(<Slider look="bar" value={[value]} aria-label="Send" />);
            const fill = partOf(container, 'slider-range');

            expect(fill.style.left).toBe('0%');
            expect(fill.style.right).toBe(right);
        });

        it('takes 26px of height, or the height its caller gives', () => {
            const plain = render(<Slider look="bar" aria-label="Send" />);
            const sized = render(<Slider look="bar" className="h-8" aria-label="Tall send" />);

            expect(partOf(plain.container, 'slider')).toHaveClass('h-[26px]');
            expect(partOf(sized.container, 'slider')).toHaveClass('h-8');
            expect(partOf(sized.container, 'slider')).not.toHaveClass('h-[26px]');
        });

        it('takes a press, a drag and an arrow key through one commit each', () => {
            const calls: [string, number[]][] = [];
            const { container } = render(
                <Slider
                    look="bar"
                    defaultValue={[20]}
                    onValueChange={(next) => calls.push(['change', next])}
                    onValueCommit={(next) => calls.push(['commit', next])}
                    aria-label="Send"
                />
            );
            const root = layOut(container);

            fireEvent.pointerDown(root, { pointerId: 1, button: 0, clientX: 40, clientY: 2 });
            fireEvent.pointerMove(root, { pointerId: 1, clientX: 65, clientY: 2 });
            fireEvent.pointerUp(root, { pointerId: 1 });
            fireEvent.lostPointerCapture(root, { pointerId: 1 });
            fireEvent.keyDown(screen.getByRole('slider', { name: 'Send' }), { key: 'ArrowRight' });

            expect(calls).toEqual([
                ['change', [40]],
                ['change', [65]],
                ['commit', [65]],
                ['change', [66]],
                ['commit', [66]],
            ]);
        });

        it('refuses a press, keys, a double click and a modified click when disabled', () => {
            const onValueChange = vi.fn();
            const onValueCommit = vi.fn();
            const { container } = render(
                <Slider
                    look="bar"
                    disabled
                    value={[30]}
                    defaultValue={[25]}
                    onValueChange={onValueChange}
                    onValueCommit={onValueCommit}
                    aria-label="Send"
                />
            );
            const root = layOut(container);
            const thumb = screen.getByRole('slider', { name: 'Send' });

            fireEvent.pointerDown(root, { pointerId: 1, button: 0, clientX: 80, clientY: 2 });
            fireEvent.pointerMove(root, { pointerId: 1, clientX: 90, clientY: 2 });
            fireEvent.pointerUp(root, { pointerId: 1 });
            fireEvent.keyDown(thumb, { key: 'ArrowRight' });
            fireEvent.keyDown(thumb, { key: 'End' });
            fireEvent.doubleClick(thumb);
            expect(screen.queryByRole('textbox')).toBeNull();
            fireEvent.pointerDown(thumb, { pointerId: 2, metaKey: true });

            expect(onValueChange).not.toHaveBeenCalled();
            expect(onValueCommit).not.toHaveBeenCalled();
            expect(root).not.toHaveClass('data-[disabled]:opacity-50');
            expect(partOf(container, 'slider-range')).toHaveAttribute('data-disabled');
            expect(partOf(container, 'slider-range')).toHaveClass(
                PART_FILL_CLASS_NAME,
                'data-[disabled]:bg-choice-idle',
                'forced-colors:data-[disabled]:bg-[GrayText]'
            );
        });

        it('refuses a double click and a modified press inside a disabled fieldset', () => {
            const onValueChange = vi.fn();
            const onValueCommit = vi.fn();
            const { container } = render(
                <fieldset disabled>
                    <Slider
                        look="bar"
                        value={[30]}
                        defaultValue={[25]}
                        onValueChange={onValueChange}
                        onValueCommit={onValueCommit}
                        aria-label="Send"
                    />
                </fieldset>
            );
            const thumb = screen.getByRole('slider', { name: 'Send' });

            fireEvent.doubleClick(thumb);
            expect(screen.queryByRole('textbox')).toBeNull();
            fireEvent.pointerDown(thumb, { pointerId: 1, metaKey: true });
            fireEvent.pointerDown(partOf(container, 'slider'), { pointerId: 2, ctrlKey: true });

            expect(thumb).toHaveAttribute('data-disabled');
            expect(partOf(container, 'slider-range')).toHaveAttribute('data-disabled');
            expect(onValueChange).not.toHaveBeenCalled();
            expect(onValueCommit).not.toHaveBeenCalled();
        });

        it.each(['metaKey', 'ctrlKey'])('resets on a %s press anywhere across the row, in one edit', (modifier) => {
            const calls: [string, number[]][] = [];
            const { container } = render(
                <Slider
                    look="bar"
                    value={[30]}
                    defaultValue={[25]}
                    onValueChange={(next) => calls.push(['change', next])}
                    onValueCommit={(next) => calls.push(['commit', next])}
                    aria-label="Send"
                />
            );
            const root = layOut(container);

            fireEvent.pointerDown(root, { pointerId: 1, button: 0, clientX: 80, clientY: 2, [modifier]: true });
            fireEvent.pointerMove(root, { pointerId: 1, clientX: 90, clientY: 2 });
            fireEvent.pointerUp(root, { pointerId: 1 });

            expect(calls).toEqual([
                ['change', [25]],
                ['commit', [25]],
            ]);
        });

        it('writes nothing on a modified press across a bar with no default', () => {
            const onValueChange = vi.fn();
            const onValueCommit = vi.fn();
            const { container } = render(
                <Slider
                    look="bar"
                    value={[30]}
                    onValueChange={onValueChange}
                    onValueCommit={onValueCommit}
                    aria-label="Send"
                />
            );
            const root = layOut(container);

            fireEvent.pointerDown(root, { pointerId: 1, button: 0, clientX: 80, clientY: 2, metaKey: true });
            fireEvent.pointerUp(root, { pointerId: 1 });

            expect(onValueChange).not.toHaveBeenCalled();
            expect(onValueCommit).not.toHaveBeenCalled();
        });

        it('leaves a modified press inside its typed-value box to the box', () => {
            const onValueChange = vi.fn();
            render(
                <Slider look="bar" value={[30]} defaultValue={[25]} onValueChange={onValueChange} aria-label="Send" />
            );
            fireEvent.doubleClick(screen.getByRole('slider', { name: 'Send' }));
            const box = screen.getByRole('textbox');

            fireEvent.pointerDown(box, { pointerId: 1, metaKey: true });

            expect(onValueChange).not.toHaveBeenCalled();
            expect(screen.getByRole('textbox')).toBe(box);
        });

        it('keeps the level of an off bar readable and editable', () => {
            const onValueCommit = vi.fn();
            const { container } = render(
                <Slider
                    look="bar"
                    off
                    value={[30]}
                    defaultValue={[25]}
                    onValueChange={vi.fn()}
                    onValueCommit={onValueCommit}
                    aria-label="Send"
                />
            );
            const thumb = screen.getByRole('slider', { name: 'Send' });

            expect(thumb).toHaveAttribute('aria-valuenow', '30');
            expect(partOf(container, 'slider-range')).toHaveClass('bg-choice-idle', 'forced-colors:bg-[GrayText]');
            expect(partOf(container, 'slider-range')).not.toHaveClass(PART_FILL_CLASS_NAME);

            fireEvent.keyDown(thumb, { key: 'ArrowRight' });
            fireEvent.doubleClick(thumb);
            fireEvent.change(screen.getByRole('textbox'), { target: { value: '80' } });
            fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
            fireEvent.pointerDown(thumb, { pointerId: 1, metaKey: true });

            expect(onValueCommit.mock.calls).toEqual([[[31]], [[80]], [[25]]]);
        });

        it('fills a bar that is on with the patina, and Highlight in forced colours', () => {
            const { container } = render(<Slider look="bar" value={[30]} aria-label="Send" />);
            const fill = partOf(container, 'slider-range');

            expect(fill).toHaveClass(PART_FILL_CLASS_NAME, 'forced-colors:bg-[Highlight]');
            expect(fill).not.toHaveClass('bg-choice-idle');
        });

        it('draws the focus line inside the row while the thumb has keyboard focus', () => {
            const { container } = render(<Slider look="bar" aria-label="Send" />);

            expect(partOf(container, 'slider')).toHaveClass(
                'outline-ring',
                'has-[[data-slot=slider-thumb]:focus-visible]:outline-1',
                'has-[[data-slot=slider-thumb]:focus-visible]:-outline-offset-1'
            );
        });

        it.each([
            { value: 0, min: 0, max: 100, left: '0px' },
            { value: 100, min: 0, max: 100, left: '-32px' },
            { value: 150, min: 0, max: 100, left: '-32px' },
            { value: -20, min: 0, max: 100, left: '0px' },
            { value: 5, min: 5, max: 5, left: '0px' },
        ])('keeps the typed-value box inside the row at $value of $min to $max', ({ value, min, max, left }) => {
            render(<Slider look="bar" value={[value]} min={min} max={max} aria-label="Send" />);
            fireEvent.doubleClick(screen.getByRole('slider', { name: 'Send' }));
            const box = screen.getByRole('textbox');

            expect(box.style.left).toBe(left);
            expect(box).toHaveClass('top-1/2', '-translate-y-1/2');
            expect(box).not.toHaveClass('-top-6');
        });

        it('opens typing on the value an uncontrolled bar was last dragged to', () => {
            const { container } = render(<Slider look="bar" defaultValue={[20]} aria-label="Send" />);
            const root = layOut(container);

            fireEvent.pointerDown(root, { pointerId: 1, button: 0, clientX: 75, clientY: 2 });
            fireEvent.pointerUp(root, { pointerId: 1 });
            fireEvent.doubleClick(screen.getByRole('slider', { name: 'Send' }));
            const box = screen.getByRole('textbox');

            expect(box).toHaveValue('75');
            expect(box.style.left).toBe('-24px');
        });

        it('refuses an inverted bar in its types', () => {
            // @ts-expect-error a bar is filled and its box placed from the left end alone
            const inverted: ComponentProps<typeof Slider> = { look: 'bar', inverted: true };

            expect(inverted.look).toBe('bar');
        });
    });

    describe('the lying fader', () => {
        const capOf = (name: string): HTMLElement => {
            const cap = screen.getByRole('slider', { name }).querySelector('span');
            if (!(cap instanceof HTMLElement)) {
                throw new TypeError(`${name} draws no cap`);
            }
            return cap;
        };

        it('is a named slider on a thumb 28px wide and 22px high, filled by the lying cap', () => {
            render(<Slider look="fader" defaultValue={[50]} aria-label="Level" />);
            const thumb = screen.getByRole('slider', { name: 'Level' });

            expect(thumb).toHaveAttribute('aria-valuenow', '50');
            expect(thumb).toHaveClass('h-[22px]', 'w-7');
            expect(capOf('Level')).toHaveClass('daw-fader-cap-lying', 'size-full', 'rounded-micro');
        });

        it("stands the cap's line from 13.5px to 14.5px across it", () => {
            expect(utilityBody('daw-fader-cap-lying')).toMatch(
                /linear-gradient\(\s*90deg,\s*transparent 13\.5px,\s*var\(--fader-line, var\(--color-fader-cap-line\)\) 0 14\.5px,/u
            );
        });

        it('lays the 4px fader slot across the whole row, with no line along it and no fill', () => {
            const { container } = render(<Slider look="fader" defaultValue={[50]} aria-label="Level" />);
            const track = partOf(container, 'slider-track');

            expect(track).toHaveClass('daw-fader-slot', 'h-1', 'w-full', 'rounded-micro');
            expect(track).not.toHaveClass('bg-slider-slot');
            expect(track).not.toHaveClass('before:absolute');
            expect(track).not.toHaveClass('data-[orientation=horizontal]:mx-0.5');
            expect(container.querySelector('[data-slot="slider-range"]')).toBeNull();
        });

        it('takes a 28px row, or the height its caller gives', () => {
            const plain = render(<Slider look="fader" aria-label="Level" />);
            const sized = render(<Slider look="fader" className="h-9" aria-label="Tall level" />);

            expect(partOf(plain.container, 'slider')).toHaveClass('h-7');
            expect(partOf(sized.container, 'slider')).toHaveClass('h-9');
            expect(partOf(sized.container, 'slider')).not.toHaveClass('h-7');
        });

        it('keeps its row wider than its cap, whatever the room it is given', () => {
            const { container } = render(<Slider look="fader" aria-label="Level" />);
            const root = partOf(container, 'slider');

            expect(root).toHaveClass('min-w-14');
            expect(root).not.toHaveClass('min-w-0');
        });

        it('takes a press, a drag and the keys through one commit each', () => {
            const calls: [string, number[]][] = [];
            const { container } = render(
                <Slider
                    look="fader"
                    defaultValue={[20]}
                    onValueChange={(next) => calls.push(['change', next])}
                    onValueCommit={(next) => calls.push(['commit', next])}
                    aria-label="Level"
                />
            );
            const root = layOut(container);
            const thumb = screen.getByRole('slider', { name: 'Level' });

            fireEvent.pointerDown(root, { pointerId: 1, button: 0, clientX: 40, clientY: 2 });
            fireEvent.pointerMove(root, { pointerId: 1, clientX: 65, clientY: 2 });
            fireEvent.pointerUp(root, { pointerId: 1 });
            fireEvent.lostPointerCapture(root, { pointerId: 1 });
            fireEvent.keyDown(thumb, { key: 'ArrowRight' });
            fireEvent.keyDown(thumb, { key: 'End' });

            expect(calls).toEqual([
                ['change', [40]],
                ['change', [65]],
                ['commit', [65]],
                ['change', [66]],
                ['commit', [66]],
                ['change', [100]],
                ['commit', [100]],
            ]);
        });

        it('keeps the cap under the pointer that holds it, without a jump when the drag begins', () => {
            const onValueChange = vi.fn();
            const { container } = render(
                <Slider look="fader" defaultValue={[50]} onValueChange={onValueChange} aria-label="Level" />
            );
            layOut(container, 128);
            const thumb = screen.getByRole('slider', { name: 'Level' });
            holdPointer(thumb);
            Object.defineProperty(thumb, 'offsetWidth', { configurable: true, value: 28 });

            // At 50 the cap's centre is at 64, so this grabs it 6px to the right of its line.
            fireEvent.pointerDown(thumb, { pointerId: 1, button: 0, clientX: 70, clientY: 2 });
            fireEvent.pointerMove(thumb, { pointerId: 1, clientX: 71, clientY: 2 });

            // The centre travels 100px between the ends, so 1px is one step.
            expect(onValueChange.mock.calls).toEqual([[[51]]]);
        });

        it('centres the cap under a press on the row', () => {
            const onValueChange = vi.fn();
            const { container } = render(
                <Slider look="fader" defaultValue={[50]} onValueChange={onValueChange} aria-label="Level" />
            );
            const root = layOut(container, 128);
            const thumb = screen.getByRole('slider', { name: 'Level' });
            Object.defineProperty(thumb, 'offsetWidth', { configurable: true, value: 28 });

            fireEvent.pointerDown(root, { pointerId: 1, button: 0, clientX: 39, clientY: 2 });

            expect(onValueChange.mock.calls).toEqual([[[25]]]);
        });

        it('commits a typed value once', () => {
            const onValueChange = vi.fn();
            const onValueCommit = vi.fn();
            render(
                <Slider
                    look="fader"
                    value={[30]}
                    onValueChange={onValueChange}
                    onValueCommit={onValueCommit}
                    aria-label="Level"
                />
            );

            fireEvent.doubleClick(screen.getByRole('slider', { name: 'Level' }));
            fireEvent.change(screen.getByRole('textbox'), { target: { value: '80' } });
            fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });

            expect(onValueChange.mock.calls).toEqual([[[80]]]);
            expect(onValueCommit.mock.calls).toEqual([[[80]]]);
        });

        it.each(['metaKey', 'ctrlKey'])('resets on a %s press anywhere across the row, in one edit', (modifier) => {
            const calls: [string, number[]][] = [];
            const { container } = render(
                <Slider
                    look="fader"
                    value={[30]}
                    defaultValue={[25]}
                    onValueChange={(next) => calls.push(['change', next])}
                    onValueCommit={(next) => calls.push(['commit', next])}
                    aria-label="Level"
                />
            );
            const root = layOut(container);

            fireEvent.pointerDown(root, { pointerId: 1, button: 0, clientX: 80, clientY: 2, [modifier]: true });
            fireEvent.pointerMove(root, { pointerId: 1, clientX: 90, clientY: 2 });
            fireEvent.pointerUp(root, { pointerId: 1 });

            expect(calls).toEqual([
                ['change', [25]],
                ['commit', [25]],
            ]);
        });

        it('leaves a modified press inside its typed-value box to the box', () => {
            const onValueChange = vi.fn();
            render(
                <Slider
                    look="fader"
                    value={[30]}
                    defaultValue={[25]}
                    onValueChange={onValueChange}
                    aria-label="Level"
                />
            );
            fireEvent.doubleClick(screen.getByRole('slider', { name: 'Level' }));
            const box = screen.getByRole('textbox');

            fireEvent.pointerDown(box, { pointerId: 1, metaKey: true });

            expect(onValueChange).not.toHaveBeenCalled();
            expect(screen.getByRole('textbox')).toBe(box);
        });

        it('refuses a press, keys, a double click and a modified click when disabled', () => {
            const onValueChange = vi.fn();
            const onValueCommit = vi.fn();
            const { container } = render(
                <Slider
                    look="fader"
                    disabled
                    value={[30]}
                    defaultValue={[25]}
                    onValueChange={onValueChange}
                    onValueCommit={onValueCommit}
                    aria-label="Level"
                />
            );
            const root = layOut(container);
            const thumb = screen.getByRole('slider', { name: 'Level' });

            fireEvent.pointerDown(root, { pointerId: 1, button: 0, clientX: 80, clientY: 2 });
            fireEvent.pointerMove(root, { pointerId: 1, clientX: 90, clientY: 2 });
            fireEvent.pointerUp(root, { pointerId: 1 });
            fireEvent.keyDown(thumb, { key: 'ArrowRight' });
            fireEvent.keyDown(thumb, { key: 'End' });
            fireEvent.doubleClick(thumb);
            expect(screen.queryByRole('textbox')).toBeNull();
            fireEvent.pointerDown(thumb, { pointerId: 2, metaKey: true });

            expect(onValueChange).not.toHaveBeenCalled();
            expect(onValueCommit).not.toHaveBeenCalled();
        });

        it('refuses a double click and a modified press inside a disabled fieldset', () => {
            const onValueChange = vi.fn();
            const onValueCommit = vi.fn();
            const { container } = render(
                <fieldset disabled>
                    <Slider
                        look="fader"
                        value={[30]}
                        defaultValue={[25]}
                        onValueChange={onValueChange}
                        onValueCommit={onValueCommit}
                        aria-label="Level"
                    />
                </fieldset>
            );
            const thumb = screen.getByRole('slider', { name: 'Level' });

            fireEvent.doubleClick(thumb);
            expect(screen.queryByRole('textbox')).toBeNull();
            fireEvent.pointerDown(thumb, { pointerId: 1, metaKey: true });
            fireEvent.pointerDown(partOf(container, 'slider'), { pointerId: 2, ctrlKey: true });

            expect(thumb).toHaveAttribute('data-disabled');
            expect(onValueChange).not.toHaveBeenCalled();
            expect(onValueCommit).not.toHaveBeenCalled();
        });

        it('takes no value from a box left open when the fader is disabled', () => {
            const onValueChange = vi.fn();
            const onValueCommit = vi.fn();
            const fader = (disabled: boolean) => (
                <Slider
                    look="fader"
                    disabled={disabled}
                    value={[30]}
                    onValueChange={onValueChange}
                    onValueCommit={onValueCommit}
                    aria-label="Level"
                />
            );
            const view = render(fader(false));
            fireEvent.doubleClick(screen.getByRole('slider', { name: 'Level' }));
            fireEvent.change(screen.getByRole('textbox'), { target: { value: '80' } });

            view.rerender(fader(true));
            expect(screen.queryByRole('textbox')).toBeNull();
            expect(onValueChange).not.toHaveBeenCalled();
            expect(onValueCommit).not.toHaveBeenCalled();
        });

        it("tells a disabled fader by the line's colour, which follows the thumb's state, not by opacity", () => {
            const { container } = render(<Slider look="fader" disabled value={[30]} aria-label="Level" />);
            const thumb = screen.getByRole('slider', { name: 'Level' });

            expect(thumb).toHaveAttribute('data-disabled');
            expect(thumb).toHaveClass('group/thumb');
            expect(capOf('Level')).toHaveClass('group-data-[disabled]/thumb:[--fader-line:var(--color-fader-mark)]');
            expect(partOf(container, 'slider')).not.toHaveClass('data-[disabled]:opacity-50');
        });

        it('keeps the groove, the cap and its line in forced colours, in GrayText when disabled', () => {
            const { container } = render(<Slider look="fader" disabled value={[30]} aria-label="Level" />);
            const track = partOf(container, 'slider-track');

            expect(track).toHaveAttribute('data-disabled');
            expect(track).toHaveClass('daw-fader-slot', 'forced-colors:data-[disabled]:border-[GrayText]');
            expect(utilityBody('daw-fader-slot')).toContain('border: 1px solid CanvasText;');
            expect(utilityBody('daw-fader-cap-lying')).toContain('border: 1px solid CanvasText;');
            expect(capOf('Level')).toHaveClass(
                'forced-colors:bg-[Canvas]',
                'forced-colors:after:absolute',
                'forced-colors:after:inset-y-0',
                'forced-colors:after:left-[12.5px]',
                'forced-colors:after:w-px',
                'forced-colors:after:bg-[CanvasText]',
                'forced-colors:group-data-[disabled]/thumb:border-[GrayText]',
                'forced-colors:group-data-[disabled]/thumb:after:bg-[GrayText]'
            );
        });

        it('draws the focus line 2px outside the row while the thumb has keyboard focus', () => {
            const { container } = render(<Slider look="fader" aria-label="Level" />);

            expect(partOf(container, 'slider')).toHaveClass(
                'outline-ring',
                'has-[[data-slot=slider-thumb]:focus-visible]:outline-1',
                'has-[[data-slot=slider-thumb]:focus-visible]:outline-offset-2'
            );
        });

        it.each([
            { value: 0, min: 0, max: 100, left: '0px' },
            { value: 50, min: 0, max: 100, left: '-10px' },
            { value: 100, min: 0, max: 100, left: '-20px' },
            { value: 150, min: 0, max: 100, left: '-20px' },
            { value: -20, min: 0, max: 100, left: '0px' },
            { value: 5, min: 5, max: 5, left: '0px' },
        ])('keeps the typed-value box inside the row at $value of $min to $max', ({ value, min, max, left }) => {
            render(<Slider look="fader" value={[value]} min={min} max={max} aria-label="Level" />);
            fireEvent.doubleClick(screen.getByRole('slider', { name: 'Level' }));
            const box = screen.getByRole('textbox');

            expect(box.style.left).toBe(left);
            expect(box).toHaveClass('w-12', 'top-1/2', '-translate-y-1/2');
        });

        // A typed value moves only a slider whose caller holds the value.
        const HeldFader = ({ onCommit }: { onCommit: SliderHandler }) => {
            const [value, setValue] = useState([20]);
            return (
                <Slider
                    look="fader"
                    value={value}
                    onValueChange={setValue}
                    onValueCommit={onCommit}
                    aria-label="Level"
                />
            );
        };

        it.each([
            { key: 'Enter', commits: [[[60]]], value: '60' },
            { key: 'Escape', commits: [], value: '20' },
        ])('hands focus back to the cap when $key ends typing', ({ key, commits, value }) => {
            const onValueCommit = vi.fn();
            render(<HeldFader onCommit={onValueCommit} />);
            const thumb = screen.getByRole('slider', { name: 'Level' });
            fireEvent.doubleClick(thumb);
            fireEvent.change(screen.getByRole('textbox'), { target: { value: '60' } });

            fireEvent.keyDown(screen.getByRole('textbox'), { key });

            expect(screen.queryByRole('textbox')).toBeNull();
            expect(thumb).toHaveFocus();
            expect(thumb).toHaveAttribute('aria-valuenow', value);
            expect(onValueCommit.mock.calls).toEqual(commits);
        });

        it('refuses a standing, inverted or off fader in its types', () => {
            // @ts-expect-error a fader's cap, slot and box are drawn for travel from side to side
            const standing: ComponentProps<typeof Slider> = { look: 'fader', orientation: 'vertical' };
            // @ts-expect-error a fader's box is placed from the left end
            const inverted: ComponentProps<typeof Slider> = { look: 'fader', inverted: true };
            // @ts-expect-error a fader draws no fill to quiet
            const off: ComponentProps<typeof Slider> = { look: 'fader', off: true };

            expect([standing.look, inverted.look, off.look]).toEqual(['fader', 'fader', 'fader']);
        });
    });

    const EVERY_LOOK = ['cap', 'bar', 'fader'] as const;

    it.each(EVERY_LOOK)('keeps a press in the typed-value box of a %s slider to itself', (look) => {
        render(<Slider look={look} defaultValue={[20]} aria-label="Send" />);
        fireEvent.doubleClick(screen.getByRole('slider', { name: 'Send' }));
        const box = screen.getByRole('textbox');
        // The slider captures the pointer of any press that reaches it, then follows that pointer.
        const capture = vi.fn();
        Object.defineProperty(box, 'setPointerCapture', { configurable: true, value: capture });

        fireEvent.pointerDown(box, { pointerId: 1, button: 0 });

        expect(capture).not.toHaveBeenCalled();
        expect(screen.getByRole('textbox')).toBe(box);
    });

    it.each(EVERY_LOOK)('keeps the typed text on a double click in the box of a %s slider', (look) => {
        render(<Slider look={look} defaultValue={[20]} aria-label="Send" />);
        fireEvent.doubleClick(screen.getByRole('slider', { name: 'Send' }));
        fireEvent.change(screen.getByRole('textbox'), { target: { value: '75' } });

        fireEvent.doubleClick(screen.getByRole('textbox'));

        expect(screen.getByRole('textbox')).toHaveValue('75');
    });

    it('moves the open box of a controlled bar with its value, and keeps the text it opened with', () => {
        const view = render(<Slider look="bar" value={[0]} aria-label="Send" />);
        fireEvent.doubleClick(screen.getByRole('slider', { name: 'Send' }));

        view.rerender(<Slider look="bar" value={[100]} aria-label="Send" />);
        const box = screen.getByRole('textbox');

        expect(box.style.left).toBe('-32px');
        expect(box).toHaveValue('0');
    });

    it.each(EVERY_LOOK)('sets nothing from an emptied box of a %s slider, on Enter or on blur', (look) => {
        const onValueChange = vi.fn();
        const onValueCommit = vi.fn();
        render(
            <Slider
                look={look}
                value={[30]}
                onValueChange={onValueChange}
                onValueCommit={onValueCommit}
                aria-label="Send"
            />
        );
        const accepts = [
            (box: HTMLElement) => fireEvent.keyDown(box, { key: 'Enter' }),
            (box: HTMLElement) => act(() => box.blur()),
        ];

        for (const text of ['', '   ']) {
            for (const accept of accepts) {
                fireEvent.doubleClick(screen.getByRole('slider', { name: 'Send' }));
                const box = screen.getByRole('textbox');
                fireEvent.change(box, { target: { value: text } });
                accept(box);

                expect(screen.queryByRole('textbox')).toBeNull();
            }
        }
        expect(onValueChange).not.toHaveBeenCalled();
        expect(onValueCommit).not.toHaveBeenCalled();
    });

    it.each(EVERY_LOOK)('keeps a drag in the typed-value box of a %s slider to itself', (look) => {
        const moved = vi.fn();
        const released = vi.fn();
        render(
            <Slider look={look} defaultValue={[20]} onPointerMove={moved} onPointerUp={released} aria-label="Send" />
        );
        fireEvent.doubleClick(screen.getByRole('slider', { name: 'Send' }));
        const box = screen.getByRole('textbox');
        // A touch is captured by the element it began on, which the slider asks about on each move and release.
        Object.defineProperty(box, 'hasPointerCapture', { configurable: true, value: () => false });

        fireEvent.pointerMove(box, { pointerId: 1 });
        fireEvent.pointerUp(box, { pointerId: 1 });

        expect(moved).not.toHaveBeenCalled();
        expect(released).not.toHaveBeenCalled();
    });

    it('opens typing on the text its caller prints and commits the value its caller reads', () => {
        const onValueCommit = vi.fn();
        render(
            <Slider
                value={[40]}
                onValueChange={vi.fn()}
                onValueCommit={onValueCommit}
                typedText={{ print: (value) => `${value / 10} st`, read: (text) => Number.parseFloat(text) * 10 }}
                aria-label="Tune"
            />
        );
        fireEvent.doubleClick(screen.getByRole('slider', { name: 'Tune' }));
        expect(screen.getByRole('textbox')).toHaveValue('4 st');

        fireEvent.change(screen.getByRole('textbox'), { target: { value: '7 st' } });
        fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });

        expect(onValueCommit.mock.calls).toEqual([[[70]]]);
    });

    it.each(['Enter', 'Escape'])('hands focus back to the thumb when %s ends typing', (key) => {
        render(<Slider defaultValue={[20]} onValueChange={vi.fn()} aria-label="Level" />);
        const thumb = screen.getByRole('slider', { name: 'Level' });
        fireEvent.doubleClick(thumb);
        expect(screen.getByRole('textbox')).toHaveFocus();

        fireEvent.keyDown(screen.getByRole('textbox'), { key });

        expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
        expect(thumb).toHaveFocus();
    });

    it.each([
        ['popover', PopoverSurface],
        ['dialog', DialogSurface],
    ])('keeps a %s open when Escape ends typing in it, and closes it on the next press', (_, Surface) => {
        const surfaceEscape = vi.fn();
        render(
            <Surface onEscapeKeyDown={surfaceEscape}>
                <Slider defaultValue={[20]} onValueChange={vi.fn()} aria-label="Level" />
            </Surface>
        );
        const thumb = screen.getByRole('slider', { name: 'Level' });
        fireEvent.doubleClick(thumb);

        fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' });

        expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
        expect(screen.getByRole('dialog')).toBeInTheDocument();
        expect(thumb).toHaveFocus();
        expect(surfaceEscape).not.toHaveBeenCalled();

        fireEvent.keyDown(thumb, { key: 'Escape' });

        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
        expect(surfaceEscape).toHaveBeenCalledTimes(1);
    });

    it('leaves focus where it went when typing is left for another control', () => {
        render(
            <>
                <button type="button">Elsewhere</button>
                <Slider defaultValue={[20]} onValueChange={vi.fn()} aria-label="Level" />
            </>
        );
        fireEvent.doubleClick(screen.getByRole('slider', { name: 'Level' }));

        act(() => screen.getByRole('button', { name: 'Elsewhere' }).focus());

        expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Elsewhere' })).toHaveFocus();
    });

    describe('gesture completion', () => {
        type Harness = {
            view: RenderResult;
            root: HTMLElement;
            thumb: HTMLElement;
            commits: number[][];
            changes: number[][];
            /** Whether the slider still holds pointer capture, as a browser tracks it. */
            capture: { held: boolean };
        };

        // A consumer that previews into its own state and writes once on commit,
        // as every product surface does.
        const LevelSlider = ({ onChange, onCommit }: { onChange: SliderHandler; onCommit: SliderHandler }) => {
            const [value, setValue] = useState([20]);
            return (
                <Slider
                    value={value}
                    onValueChange={(next) => {
                        setValue(next);
                        onChange(next);
                    }}
                    onValueCommit={onCommit}
                    min={0}
                    max={100}
                    aria-label="Level"
                />
            );
        };

        // A caller that holds a -60..0 domain value and renders it on 0..100, as
        // BipolarSlider does; the round trip is exact at the ends and at 40, and
        // renders 71 as 70.99999999999999.
        const RangeMappedSlider = ({ onChange, onCommit }: { onChange: SliderHandler; onCommit: SliderHandler }) => {
            const [domain, setDomain] = useState(0);
            return (
                <Slider
                    value={[((domain + 60) / 60) * 100]}
                    onValueChange={(next) => {
                        setDomain(-60 + ((next[0] ?? 0) / 100) * 60);
                        onChange(next);
                    }}
                    onValueCommit={onCommit}
                    aria-label="Level"
                />
            );
        };

        // A caller that renders its preview through a transform, as BipolarSlider does
        // between its own range and 0..100, so the rendered value carries float noise.
        const NoisyLevelSlider = ({ onChange, onCommit }: { onChange: SliderHandler; onCommit: SliderHandler }) => {
            const [value, setValue] = useState([20]);
            return (
                <Slider
                    value={value.map((position) => position + 1e-9)}
                    onValueChange={(next) => {
                        setValue(next);
                        onChange(next);
                    }}
                    onValueCommit={onCommit}
                    aria-label="Level"
                />
            );
        };

        const renderLevelSlider = (): Harness => {
            const commits: number[][] = [];
            const changes: number[][] = [];
            const view = render(
                <>
                    <LevelSlider onChange={(next) => changes.push(next)} onCommit={(next) => commits.push(next)} />
                    <button type="button">Elsewhere</button>
                </>
            );
            const thumb = screen.getByRole('slider', { name: 'Level' });
            const root = thumb.closest('[data-slot="slider"]');
            if (!(root instanceof HTMLElement)) {
                throw new TypeError('Missing Slider root');
            }
            // jsdom has no pointer capture; hold it as a browser does, so Radix
            // commits a pointerup only while capture is still held.
            const capture = { held: false };
            Object.defineProperties(root, {
                setPointerCapture: { configurable: true, value: () => (capture.held = true) },
                releasePointerCapture: { configurable: true, value: () => (capture.held = false) },
                hasPointerCapture: { configurable: true, value: () => capture.held },
            });
            vi.spyOn(root, 'getBoundingClientRect').mockReturnValue({
                x: 0,
                y: 0,
                top: 0,
                bottom: 20,
                left: 0,
                right: 100,
                width: 100,
                height: 20,
                toJSON: () => ({}),
            });
            return { view, root, thumb, commits, changes, capture };
        };

        const drag = ({ root }: Harness): void => {
            fireEvent.pointerDown(root, { pointerId: 1, button: 0, clientX: 40, clientY: 10 });
            fireEvent.pointerMove(root, { pointerId: 1, clientX: 65, clientY: 10 });
        };

        const setVisibility = (state: DocumentVisibilityState): void => {
            Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
            fireEvent(document, new Event('visibilitychange'));
        };

        afterEach(() => {
            setVisibility('visible');
        });

        it('previews a drag without committing it', () => {
            const harness = renderLevelSlider();
            drag(harness);
            expect(harness.changes).toEqual([[40], [65]]);
            expect(harness.commits).toEqual([]);
        });

        it.each([
            [
                'pointercancel',
                ({ root, capture }: Harness) => {
                    fireEvent.pointerCancel(root, { pointerId: 1 });
                    capture.held = false;
                    fireEvent.lostPointerCapture(root, { pointerId: 1 });
                },
            ],
            [
                'lost pointer capture without a pointerup',
                ({ root, capture }: Harness) => {
                    capture.held = false;
                    fireEvent.lostPointerCapture(root, { pointerId: 1 });
                },
            ],
            ['the window losing focus', () => fireEvent.blur(window)],
            ['the document hiding', () => setVisibility('hidden')],
            [
                'focus leaving the slider',
                ({ thumb }: Harness) => {
                    fireEvent.focusOut(thumb, { relatedTarget: screen.getByRole('button', { name: 'Elsewhere' }) });
                },
            ],
        ])('commits the last previewed value once when %s ends the drag', (_route, end) => {
            const harness = renderLevelSlider();
            drag(harness);
            end(harness);
            expect(harness.commits).toEqual([[65]]);
            // A pointerup the slider still sees afterwards (capture may still be
            // held) must not commit the gesture a second time.
            fireEvent.pointerUp(harness.root, { pointerId: 1 });
            fireEvent.blur(window);
            harness.view.unmount();
            expect(harness.commits).toEqual([[65]]);
        });

        it('commits the last previewed value once when the slider unmounts mid-drag', () => {
            const harness = renderLevelSlider();
            drag(harness);
            harness.view.unmount();
            expect(harness.commits).toEqual([[65]]);
        });

        it('settles an abandoned drag through the commit of the render that previewed it', () => {
            const first: number[][] = [];
            const second: number[][] = [];
            const renderTarget = (commits: number[][]) => (
                <Slider value={[20]} onValueChange={vi.fn()} onValueCommit={(next) => commits.push(next)} />
            );
            const view = render(renderTarget(first));
            const root = screen.getByRole('slider').closest('[data-slot="slider"]');
            if (!(root instanceof HTMLElement)) {
                throw new TypeError('Missing Slider root');
            }
            Object.defineProperties(root, {
                setPointerCapture: { configurable: true, value: vi.fn() },
                hasPointerCapture: { configurable: true, value: () => true },
            });
            vi.spyOn(root, 'getBoundingClientRect').mockReturnValue({
                x: 0,
                y: 0,
                top: 0,
                bottom: 20,
                left: 0,
                right: 100,
                width: 100,
                height: 20,
                toJSON: () => ({}),
            });
            fireEvent.pointerDown(root, { pointerId: 1, button: 0, clientX: 40, clientY: 10 });
            view.rerender(renderTarget(second));
            fireEvent.blur(window);
            expect(first).toEqual([[40]]);
            expect(second).toEqual([]);
        });

        it('settles an abandoned drag through the commit of the render that reported its last change', () => {
            const first: number[][] = [];
            const second: number[][] = [];
            const renderTarget = (commits: number[][]) => (
                <Slider value={[20]} onValueChange={vi.fn()} onValueCommit={(next) => commits.push(next)} />
            );
            const view = render(renderTarget(first));
            const root = screen.getByRole('slider').closest('[data-slot="slider"]');
            if (!(root instanceof HTMLElement)) {
                throw new TypeError('Missing Slider root');
            }
            Object.defineProperties(root, {
                setPointerCapture: { configurable: true, value: vi.fn() },
                hasPointerCapture: { configurable: true, value: () => true },
            });
            vi.spyOn(root, 'getBoundingClientRect').mockReturnValue({
                x: 0,
                y: 0,
                top: 0,
                bottom: 20,
                left: 0,
                right: 100,
                width: 100,
                height: 20,
                toJSON: () => ({}),
            });
            fireEvent.pointerDown(root, { pointerId: 1, button: 0, clientX: 40, clientY: 10 });
            view.rerender(renderTarget(second));
            fireEvent.pointerMove(root, { pointerId: 1, clientX: 65, clientY: 10 });
            fireEvent.blur(window);
            expect(second).toEqual([[65]]);
            expect(first).toEqual([]);
        });

        it('commits a normal pointer release once and adds nothing for the capture loss after it', () => {
            const harness = renderLevelSlider();
            drag(harness);
            fireEvent.pointerUp(harness.root, { pointerId: 1 });
            fireEvent.lostPointerCapture(harness.root, { pointerId: 1 });
            fireEvent.blur(window);
            harness.view.unmount();
            expect(harness.commits).toEqual([[65]]);
        });

        it('commits a pointer release without reporting the value the caller rendered as a new change', () => {
            const calls: [string, number[]][] = [];
            render(
                <NoisyLevelSlider
                    onChange={(next) => calls.push(['change', next])}
                    onCommit={(next) => calls.push(['commit', next])}
                />
            );
            const root = screen.getByRole('slider', { name: 'Level' }).closest('[data-slot="slider"]');
            if (!(root instanceof HTMLElement)) {
                throw new TypeError('Missing Slider root');
            }
            let held = false;
            Object.defineProperties(root, {
                setPointerCapture: { configurable: true, value: () => (held = true) },
                releasePointerCapture: { configurable: true, value: () => (held = false) },
                hasPointerCapture: { configurable: true, value: () => held },
            });
            vi.spyOn(root, 'getBoundingClientRect').mockReturnValue({
                x: 0,
                y: 0,
                top: 0,
                bottom: 20,
                left: 0,
                right: 100,
                width: 100,
                height: 20,
                toJSON: () => ({}),
            });
            fireEvent.pointerDown(root, { pointerId: 1, button: 0, clientX: 40, clientY: 10 });
            fireEvent.pointerMove(root, { pointerId: 1, clientX: 65, clientY: 10 });
            fireEvent.pointerUp(root, { pointerId: 1 });
            fireEvent.lostPointerCapture(root, { pointerId: 1 });
            expect(calls).toEqual([
                ['change', [40]],
                ['change', [65]],
                ['commit', [65 + 1e-9]],
            ]);
        });

        it('reports a drag during a held step key at the bound that changed nothing only through its own changes', () => {
            const calls: [string, number[]][] = [];
            render(
                <RangeMappedSlider
                    onChange={(next) => calls.push(['change', next])}
                    onCommit={(next) => calls.push(['commit', next])}
                />
            );
            const thumb = screen.getByRole('slider', { name: 'Level' });
            const root = thumb.closest('[data-slot="slider"]');
            if (!(root instanceof HTMLElement)) {
                throw new TypeError('Missing Slider root');
            }
            let held = false;
            Object.defineProperties(root, {
                setPointerCapture: { configurable: true, value: () => (held = true) },
                releasePointerCapture: { configurable: true, value: () => (held = false) },
                hasPointerCapture: { configurable: true, value: () => held },
            });
            vi.spyOn(root, 'getBoundingClientRect').mockReturnValue({
                x: 0,
                y: 0,
                top: 0,
                bottom: 20,
                left: 0,
                right: 100,
                width: 100,
                height: 20,
                toJSON: () => ({}),
            });

            // At the top of its travel, a step up moves nothing, so Radix commits nothing.
            // The key stays held: only the drag's own pointerdown can clear the step.
            fireEvent.keyDown(thumb, { key: 'ArrowRight' });
            expect(calls).toEqual([]);

            fireEvent.pointerDown(root, { pointerId: 1, button: 0, clientX: 40, clientY: 10 });
            fireEvent.pointerMove(root, { pointerId: 1, clientX: 71, clientY: 10 });
            fireEvent.pointerUp(root, { pointerId: 1 });
            fireEvent.lostPointerCapture(root, { pointerId: 1 });
            expect(calls).toEqual([
                ['change', [40]],
                ['change', [71]],
                ['commit', [70.99999999999999]],
            ]);
        });

        it('commits a keyboard step once, previewed before it commits, and adds nothing on a later blur or unmount', () => {
            const calls: [string, number[]][] = [];
            const view = render(
                <Slider
                    value={[20]}
                    onValueChange={(next) => calls.push(['change', next])}
                    onValueCommit={(next) => calls.push(['commit', next])}
                    min={0}
                    max={100}
                    aria-label="Level"
                />
            );
            const thumb = screen.getByRole('slider', { name: 'Level' });
            fireEvent.keyDown(thumb, { key: 'ArrowRight' });
            expect(calls).toEqual([
                ['change', [21]],
                ['commit', [21]],
            ]);
            fireEvent.focusOut(thumb, { relatedTarget: null });
            fireEvent.blur(window);
            setVisibility('hidden');
            view.unmount();
            expect(calls).toEqual([
                ['change', [21]],
                ['commit', [21]],
            ]);
        });

        it.each([
            [
                'a release',
                ({ root, capture }: Harness) => {
                    fireEvent.pointerUp(root, { pointerId: 1 });
                    capture.held = false;
                    fireEvent.lostPointerCapture(root, { pointerId: 1 });
                },
            ],
            [
                'a pointercancel',
                ({ root, capture }: Harness) => {
                    fireEvent.pointerCancel(root, { pointerId: 1 });
                    capture.held = false;
                    fireEvent.lostPointerCapture(root, { pointerId: 1 });
                },
            ],
        ])('commits the start value once for a drag that comes back to it before %s', (_route, end) => {
            const harness = renderLevelSlider();
            fireEvent.pointerDown(harness.root, { pointerId: 1, button: 0, clientX: 40, clientY: 10 });
            fireEvent.pointerMove(harness.root, { pointerId: 1, clientX: 20, clientY: 10 });
            expect(harness.changes).toEqual([[40], [20]]);
            // Radix stays silent on a release at the start value; the gesture still
            // previewed, so its caller must still see it end.
            end(harness);
            expect(harness.commits).toEqual([[20]]);
            fireEvent.blur(window);
            harness.view.unmount();
            expect(harness.commits).toEqual([[20]]);
            expect(harness.changes).toEqual([[40], [20]]);
        });

        it('ends a drag only on its own pointer', () => {
            const harness = renderLevelSlider();
            drag(harness);
            fireEvent.pointerCancel(harness.root, { pointerId: 2 });
            fireEvent.lostPointerCapture(harness.root, { pointerId: 2 });
            expect(harness.commits).toEqual([]);
            fireEvent.pointerCancel(harness.root, { pointerId: 1 });
            expect(harness.commits).toEqual([[65]]);
        });

        it('commits nothing for a gesture that changed nothing', () => {
            const harness = renderLevelSlider();
            // Pressing where the thumb already sits reports no change.
            fireEvent.pointerDown(harness.root, { pointerId: 1, button: 0, clientX: 20, clientY: 10 });
            fireEvent.pointerCancel(harness.root, { pointerId: 1 });
            fireEvent.blur(window);
            harness.view.unmount();
            expect(harness.changes).toEqual([]);
            expect(harness.commits).toEqual([]);
        });

        it("keeps a caller's pointer and focus handlers", () => {
            const onPointerDown = vi.fn();
            const onPointerCancel = vi.fn();
            const onLostPointerCapture = vi.fn();
            const onBlur = vi.fn();
            const onKeyDownCapture = vi.fn();
            render(
                <Slider
                    value={[20]}
                    onValueChange={vi.fn()}
                    onValueCommit={vi.fn()}
                    onPointerDown={onPointerDown}
                    onPointerCancel={onPointerCancel}
                    onLostPointerCapture={onLostPointerCapture}
                    onBlur={onBlur}
                    onKeyDownCapture={onKeyDownCapture}
                    aria-label="Level"
                />
            );
            const thumb = screen.getByRole('slider', { name: 'Level' });
            Object.defineProperty(thumb, 'setPointerCapture', { configurable: true, value: vi.fn() });
            fireEvent.pointerDown(thumb, { pointerId: 1 });
            fireEvent.pointerCancel(thumb, { pointerId: 1 });
            fireEvent.lostPointerCapture(thumb, { pointerId: 1 });
            fireEvent.focusOut(thumb, { relatedTarget: null });
            fireEvent.keyDown(thumb, { key: 'Shift' });
            expect(onPointerDown).toHaveBeenCalledOnce();
            expect(onPointerCancel).toHaveBeenCalledOnce();
            expect(onLostPointerCapture).toHaveBeenCalledOnce();
            expect(onBlur).toHaveBeenCalledOnce();
            expect(onKeyDownCapture).toHaveBeenCalledOnce();
        });
    });
});
