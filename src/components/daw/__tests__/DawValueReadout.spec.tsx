import { type ComponentProps, createRef } from 'react';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ContextMenu } from 'radix-ui';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import { DawValueReadout } from '../DawValueReadout';

type ReadoutProps = ComponentProps<typeof DawValueReadout>;

const FLOOR = -60;

function formatLevel(value: number): { text: string; unit: string } {
    if (value <= FLOOR) {
        return { text: '-inf', unit: 'dB' };
    }
    return { text: String(Math.round(value * 10) / 10), unit: 'dB' };
}

function parseLevel(text: string): number | null {
    if (text === '-inf') {
        return Number.NEGATIVE_INFINITY;
    }
    const level = Number(text);
    if (text.trim() === '' || Number.isNaN(level)) {
        return null;
    }
    return level;
}

function readoutHarness(overrides: Partial<ReadoutProps> = {}) {
    const onChange = vi.fn();
    const onPreview = vi.fn();
    const onPreviewCancel = vi.fn();
    const element = (changes: Partial<ReadoutProps>) => {
        const props: ReadoutProps = {
            label: 'Level',
            value: 40,
            min: FLOOR,
            max: 100,
            step: 1,
            fineStep: 0.1,
            format: formatLevel,
            parse: parseLevel,
            onChange,
            onPreview,
            onPreviewCancel,
            dragBasis: 'saved',
            resetValue: 0,
            ...overrides,
            ...changes,
        };
        return <DawValueReadout {...props} />;
    };
    const view = render(element({}));
    const control = screen.getByRole('spinbutton');
    return {
        control,
        onChange,
        onPreview,
        onPreviewCancel,
        unmount: view.unmount,
        container: view.container,
        change: (changes: Partial<ReadoutProps>) => view.rerender(element(changes)),
    };
}

function press(control: HTMLElement, init: Parameters<typeof fireEvent.pointerDown>[1] = {}): void {
    fireEvent.pointerDown(control, { button: 0, pointerId: 1, clientY: 100, ...init });
}

function moveTo(control: HTMLElement, clientY: number, init: Parameters<typeof fireEvent.pointerMove>[1] = {}): void {
    fireEvent.pointerMove(control, { pointerId: 1, clientY, ...init });
}

function lift(control: HTMLElement): void {
    fireEvent.pointerUp(control, { pointerId: 1 });
}

function openTyping(control: HTMLElement): HTMLInputElement {
    fireEvent.doubleClick(control);
    return screen.getByRole<HTMLInputElement>('textbox', { name: 'Level' });
}

function typeAndKey(input: HTMLElement, text: string, key: string): void {
    fireEvent.change(input, { target: { value: text } });
    fireEvent.keyDown(input, { key });
}

function onPlatform(platform: string): void {
    const spy = vi.spyOn(navigator, 'platform', 'get').mockReturnValue(platform);
    onTestFinished(() => {
        spy.mockRestore();
    });
}

describe('DawValueReadout', () => {
    describe('name and print', () => {
        it('is one spinbutton named by its caption, heard as it is printed', () => {
            const { control, container } = readoutHarness();

            expect(screen.getByRole('spinbutton', { name: 'Level' })).toBe(control);
            expect(control).toHaveAttribute('aria-valuetext', '40 dB');
            expect(control).toHaveAttribute('aria-valuenow', '40');
            expect(control).toHaveAttribute('aria-valuemin', '-60');
            expect(control).toHaveAttribute('aria-valuemax', '100');
            expect(control).toHaveTextContent('Level40dB');
            expect(container.querySelectorAll('[tabindex], input, button')).toHaveLength(1);
        });

        it('hands the control to an object ref', () => {
            const ref = createRef<HTMLDivElement>();
            const { control } = readoutHarness({ ref });

            expect(ref.current).toBe(control);
        });

        it('takes a name of its own over the caption, for the control and its typing input', () => {
            readoutHarness({ ariaLabel: 'Track level' });
            const control = screen.getByRole('spinbutton', { name: 'Track level' });

            fireEvent.doubleClick(control);

            expect(screen.getByRole('textbox')).toHaveAccessibleName('Track level');
        });

        it('sets caption and value in their sizes, with tabular figures', () => {
            readoutHarness();

            expect(screen.getByText('Level')).toHaveClass('text-caption');
            expect(screen.getByText('dB')).toHaveClass('text-caption', 'leading-none');
            expect(screen.getByText('40').parentElement).toHaveClass('text-[19px]', 'leading-6', 'tabular-nums');
        });

        it.each<['left' | 'right', string]>([
            ['left', 'items-start'],
            ['right', 'items-end'],
        ])('aligns %s', (align, alignment) => {
            const { control } = readoutHarness({ align });

            expect(control).toHaveClass(alignment);
        });
    });

    describe('drag', () => {
        it('previews each new value and writes once on release', () => {
            const { control, onChange, onPreview, onPreviewCancel } = readoutHarness();

            press(control);
            moveTo(control, 90);
            moveTo(control, 80);
            expect(onChange).not.toHaveBeenCalled();
            expect(control).toHaveAttribute('aria-valuetext', '50 dB');
            lift(control);
            fireEvent.lostPointerCapture(control, { pointerId: 1 });

            expect(onPreview.mock.calls).toEqual([[45], [50]]);
            expect(onChange.mock.calls).toEqual([[50]]);
            expect(onPreviewCancel).not.toHaveBeenCalled();
        });

        it('takes fine steps with Shift', () => {
            const { control, onChange } = readoutHarness();

            press(control);
            moveTo(control, 80, { shiftKey: true });
            lift(control);

            expect(onChange.mock.calls).toEqual([[40.1]]);
        });

        it.each<[string, (harness: ReturnType<typeof readoutHarness>) => void]>([
            ['the pointer is cancelled', ({ control }) => fireEvent.pointerCancel(control, { pointerId: 1 })],
            ['capture is lost', ({ control }) => fireEvent.lostPointerCapture(control, { pointerId: 1 })],
            ['the window loses focus', () => fireEvent.blur(window)],
            ['the saved value changes under it', ({ change }) => change({ dragBasis: 'undone', value: 10 })],
            ['it turns read-only', ({ change }) => change({ readOnly: true })],
            ['it is taken off the page', ({ unmount }) => unmount()],
            [
                'it is released where it started',
                ({ control }) => {
                    moveTo(control, 100);
                    lift(control);
                },
            ],
        ])('writes nothing and cancels the preview when %s', (_case, end) => {
            const harness = readoutHarness();
            press(harness.control);
            moveTo(harness.control, 90);

            end(harness);
            moveTo(harness.control, 70);
            lift(harness.control);

            expect(harness.onPreviewCancel.mock.calls).toEqual([[]]);
            expect(harness.onChange).not.toHaveBeenCalled();
        });

        it.each([
            ['without moving', 100],
            ['with the jitter of a click', 98],
        ])('writes nothing for a press %s', (_case, clientY) => {
            const { control, onChange, onPreview } = readoutHarness();

            press(control);
            moveTo(control, clientY);
            lift(control);

            expect(onPreview).not.toHaveBeenCalled();
            expect(onChange).not.toHaveBeenCalled();
        });

        it('starts no drag from the presses of a double click, and opens typing', () => {
            const { control, onChange, onPreview } = readoutHarness();

            for (const clientY of [99, 101]) {
                press(control);
                moveTo(control, clientY);
                lift(control);
            }
            openTyping(control);

            expect(onPreview).not.toHaveBeenCalled();
            expect(onChange).not.toHaveBeenCalled();
        });

        it('does not open typing from a double click whose second press dragged', () => {
            const { control, onChange } = readoutHarness();

            press(control);
            lift(control);
            press(control);
            moveTo(control, 80);
            lift(control);
            fireEvent.doubleClick(control);

            expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
            expect(onChange.mock.calls).toEqual([[50]]);
        });

        it('measures the travel of the pointer that pressed, not of another', () => {
            const { control, onChange, onPreview } = readoutHarness();

            press(control);
            moveTo(control, 60, { pointerId: 2 });
            moveTo(control, 98);
            lift(control);

            expect(onPreview).not.toHaveBeenCalled();
            expect(onChange).not.toHaveBeenCalled();
        });

        it.each([
            ['the secondary button', { button: 2 }],
            ['Cmd held', { metaKey: true }],
            ['Ctrl held', { ctrlKey: true }],
        ])('does not start with %s', (_case, init) => {
            const { control, onChange, onPreview } = readoutHarness();

            press(control, init);
            moveTo(control, 60);
            lift(control);

            expect(onPreview).not.toHaveBeenCalled();
            expect(onChange).not.toHaveBeenCalled();
        });
    });

    describe('keys', () => {
        it.each([
            ['ArrowUp', false, 41],
            ['ArrowRight', false, 41],
            ['ArrowDown', false, 39],
            ['ArrowLeft', false, 39],
            ['ArrowUp', true, 40.1],
            ['Home', false, -60],
            ['End', false, 100],
        ])('writes once for %s (Shift %s)', (key, shiftKey, next) => {
            const { control, onChange } = readoutHarness();

            const passedOn = fireEvent.keyDown(control, { key, shiftKey });

            expect(passedOn).toBe(false);
            expect(onChange.mock.calls).toEqual([[next]]);
        });

        it('leaves a key it does not own to the page', () => {
            const { control } = readoutHarness();

            expect(fireEvent.keyDown(control, { key: 'a' })).toBe(true);
        });

        it.each(['metaKey', 'ctrlKey', 'altKey'])('leaves its keys to the app while %s is held', (modifier) => {
            const { control, onChange } = readoutHarness();

            for (const key of ['Delete', 'Backspace', 'Enter', 'ArrowUp', 'ArrowDown', 'Home', 'End']) {
                const passedOn = fireEvent.keyDown(control, { key, [modifier]: true });

                expect(passedOn, key).toBe(true);
            }
            expect(onChange).not.toHaveBeenCalled();
            expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
        });

        it('names the interface font on the typing input, as on the value it replaces', () => {
            const { control } = readoutHarness();

            expect(control).toHaveClass('font-sans');
            expect(openTyping(control)).toHaveClass('font-sans');
        });
    });

    describe('typing', () => {
        it.each<[string, (control: HTMLElement) => void]>([
            ['double click', (control) => fireEvent.doubleClick(control)],
            ['Enter', (control) => fireEvent.keyDown(control, { key: 'Enter' })],
        ])('opens on %s with the printed text selected', (_case, openWith) => {
            const { control } = readoutHarness();

            openWith(control);
            const input = screen.getByRole<HTMLInputElement>('textbox', { name: 'Level' });

            expect(input).toHaveFocus();
            expect(input).toHaveValue('40');
            expect([input.selectionStart, input.selectionEnd]).toEqual([0, 2]);
            expect(input).toHaveClass('absolute', 'h-6', 'text-[19px]');
            expect(screen.getByText('40').parentElement).toHaveClass('invisible');
            expect(control).toHaveAttribute('tabindex', '-1');
        });

        it('accepts on Enter once, and returns focus to the control', () => {
            const { control, onChange } = readoutHarness();

            typeAndKey(openTyping(control), '12', 'Enter');

            expect(onChange.mock.calls).toEqual([[12]]);
            expect(control).toHaveFocus();
            expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
        });

        it('accepts when the field is left, without taking focus back', () => {
            const { control, onChange } = readoutHarness();
            render(<button type="button">Elsewhere</button>);
            const elsewhere = screen.getByRole('button', { name: 'Elsewhere' });
            fireEvent.change(openTyping(control), { target: { value: '12' } });

            act(() => elsewhere.focus());

            expect(onChange.mock.calls).toEqual([[12]]);
            expect(elsewhere).toHaveFocus();
            expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
        });

        it('cancels on Escape, restores the print and returns focus', () => {
            const { control, onChange } = readoutHarness();

            typeAndKey(openTyping(control), '12', 'Escape');

            expect(onChange).not.toHaveBeenCalled();
            expect(control).toHaveFocus();
            expect(control).toHaveTextContent('Level40dB');
            expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
        });

        it.each([
            ['-inf, through the owner parser', '-inf', -60],
            ['a value above the top', '500', 100],
            ['Infinity', 'Infinity', 100],
        ])('writes %s held within the ends', (_case, text, written) => {
            const { control, onChange } = readoutHarness();

            typeAndKey(openTyping(control), text, 'Enter');

            expect(onChange.mock.calls).toEqual([[written]]);
        });

        it.each([
            ['refused text', 'loud'],
            ['the same value written differently', '40.0'],
        ])('writes nothing for %s', (_case, text) => {
            const { control, onChange } = readoutHarness();

            typeAndKey(openTyping(control), text, 'Enter');

            expect(onChange).not.toHaveBeenCalled();
        });

        it('writes nothing when a rounded print is accepted untouched', () => {
            const { control, onChange } = readoutHarness({ value: 40.04 });

            fireEvent.keyDown(openTyping(control), { key: 'Enter' });

            expect(onChange).not.toHaveBeenCalled();
        });

        it('leaves Enter to an input method that is still composing', () => {
            const { control, onChange } = readoutHarness();
            const input = openTyping(control);
            fireEvent.change(input, { target: { value: '12' } });

            fireEvent.keyDown(input, { key: 'Enter', isComposing: true });

            expect(onChange).not.toHaveBeenCalled();
            expect(input).toBeInTheDocument();
        });

        it('keeps its keys off the page', () => {
            const { control } = readoutHarness();
            const pageKeyDown = vi.fn();
            document.addEventListener('keydown', pageKeyDown);
            onTestFinished(() => {
                document.removeEventListener('keydown', pageKeyDown);
            });

            fireEvent.keyDown(openTyping(control), { key: 'a' });

            expect(pageKeyDown).not.toHaveBeenCalled();
        });

        it('closes without writing, and keeps focus, when the control turns read-only', () => {
            const { control, change, onChange } = readoutHarness();
            fireEvent.change(openTyping(control), { target: { value: '12' } });

            change({ readOnly: true });

            expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
            expect(control).toHaveFocus();
            expect(onChange).not.toHaveBeenCalled();
        });

        it('stays open when the window takes focus away from the field', () => {
            const { control, onChange } = readoutHarness();
            const input = openTyping(control);
            fireEvent.change(input, { target: { value: '12' } });

            // The field loses focus while staying the active element, as when the window is left.
            fireEvent.focusOut(input);

            expect(input).toBeInTheDocument();
            expect(input).toHaveFocus();
            expect(onChange).not.toHaveBeenCalled();
        });

        it('writes nothing when the parser answers NaN', () => {
            const { control, onChange } = readoutHarness({ parse: () => Number.NaN });

            typeAndKey(openTyping(control), 'loud', 'Enter');

            expect(onChange).not.toHaveBeenCalled();
        });

        it('only settles the entry on a press on the control', () => {
            const { control, onChange, onPreview } = readoutHarness();
            fireEvent.change(openTyping(control), { target: { value: '12' } });

            press(control);
            // The browser moves focus after the pointer handlers have run.
            act(() => control.focus());
            moveTo(control, 60);
            lift(control);

            expect(onPreview).not.toHaveBeenCalled();
            expect(onChange.mock.calls).toEqual([[12]]);
        });

        it('does not also reset on a reset click that settles the entry', () => {
            onPlatform('MacIntel');
            const { control, onChange } = readoutHarness();
            fireEvent.change(openTyping(control), { target: { value: '12' } });

            press(control, { metaKey: true });
            act(() => control.focus());
            lift(control);
            fireEvent.click(control, { metaKey: true });

            expect(onChange.mock.calls).toEqual([[12]]);
        });
    });

    describe('reset', () => {
        it.each([
            ['Cmd click on a Mac', 'MacIntel', { metaKey: true }],
            ['Ctrl click elsewhere', 'Win32', { ctrlKey: true }],
        ])('resets on %s without opening typing', (_case, platform, modifier) => {
            onPlatform(platform);
            const { control, onChange } = readoutHarness();

            press(control, modifier);
            lift(control);
            fireEvent.click(control, modifier);
            fireEvent.doubleClick(control, modifier);

            expect(onChange.mock.calls).toEqual([[0]]);
            expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
        });

        it('changes nothing on Ctrl click on a Mac, which opens the context menu', () => {
            onPlatform('MacIntel');
            const { control, onChange, onPreview } = readoutHarness();

            press(control, { ctrlKey: true });
            moveTo(control, 60, { ctrlKey: true });
            lift(control);
            fireEvent.click(control, { ctrlKey: true });
            fireEvent.doubleClick(control, { ctrlKey: true });

            expect(onPreview).not.toHaveBeenCalled();
            expect(onChange).not.toHaveBeenCalled();
            expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
        });

        it('does not reset at the end of a drag that picked up the modifier', () => {
            onPlatform('MacIntel');
            const { control, onChange } = readoutHarness();

            press(control);
            moveTo(control, 90);
            lift(control);
            fireEvent.click(control, { metaKey: true });

            expect(onChange.mock.calls).toEqual([[45]]);
        });

        it.each(['Delete', 'Backspace'])('resets on %s', (key) => {
            const { control, onChange } = readoutHarness();

            const passedOn = fireEvent.keyDown(control, { key });

            expect(passedOn).toBe(false);
            expect(onChange.mock.calls).toEqual([[0]]);
        });

        it('writes nothing when already at the reset value', () => {
            const { control, onChange } = readoutHarness({ value: 0 });

            fireEvent.keyDown(control, { key: 'Delete' });

            expect(onChange).not.toHaveBeenCalled();
        });
    });

    describe('read only', () => {
        it('is focusable, described, and quieter by colour with no resize cursor', () => {
            render(<span id="lock-reason">The track is frozen.</span>);
            const { control } = readoutHarness({ readOnly: true, ariaDescribedBy: 'lock-reason' });

            expect(control).toHaveAttribute('tabindex', '0');
            expect(control).toHaveAttribute('aria-readonly', 'true');
            expect(control).toHaveAccessibleDescription('The track is frozen.');
            expect(control).toHaveClass('cursor-default', 'text-text-secondary');
            expect(control).not.toHaveClass('cursor-ns-resize');
        });

        it('refuses drag, reset and typing by pointer', () => {
            onPlatform('MacIntel');
            const { control, onChange, onPreview } = readoutHarness({ readOnly: true });

            press(control);
            moveTo(control, 60);
            lift(control);
            fireEvent.click(control, { metaKey: true });
            fireEvent.doubleClick(control);

            expect(onPreview).not.toHaveBeenCalled();
            expect(onChange).not.toHaveBeenCalled();
            expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
        });

        it.each(['ArrowUp', 'ArrowDown', 'Home', 'End', 'Delete', 'Backspace', 'Enter'])(
            'owns %s and changes nothing',
            (key) => {
                const { control, onChange } = readoutHarness({ readOnly: true });

                const passedOn = fireEvent.keyDown(control, { key });

                expect(passedOn).toBe(false);
                expect(onChange).not.toHaveBeenCalled();
                expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
            }
        );
    });

    it('draws its focus as a real outline, which forced colours keep', () => {
        const { control } = readoutHarness();

        expect(control).toHaveClass(
            'focus-visible:outline-solid',
            'focus-visible:outline-1',
            'focus-visible:outline-offset-1',
            'focus-visible:outline-ring',
            'rounded-sm'
        );
        expect(control).not.toHaveClass('outline-none');
    });

    describe('as the element an owner builds on', () => {
        it('passes other props and the ref to the spinbutton', () => {
            const ref = vi.fn();
            const { control } = readoutHarness({ ref, title: 'Track level', 'aria-describedby': 'hint' });

            expect(ref).toHaveBeenLastCalledWith(control);
            expect(control).toHaveAttribute('title', 'Track level');
            expect(control).toHaveAttribute('aria-describedby', 'hint');
        });

        it('runs the handler passed in and then its own', () => {
            const onKeyDown = vi.fn();
            const { control, onChange } = readoutHarness({ onKeyDown });

            fireEvent.keyDown(control, { key: 'ArrowUp' });

            expect(onKeyDown).toHaveBeenCalledTimes(1);
            expect(onChange.mock.calls).toEqual([[41]]);
        });

        it('leaves an event the passed handler claimed', () => {
            const { control, onChange } = readoutHarness({ onKeyDown: (event) => event.preventDefault() });

            fireEvent.keyDown(control, { key: 'ArrowUp' });

            expect(onChange).not.toHaveBeenCalled();
        });

        it.each<[string, (handler: (event: { preventDefault: () => void }) => void) => Partial<ReadoutProps>]>([
            ['onPointerDown', (handler) => ({ onPointerDown: handler })],
            ['onPointerMove', (handler) => ({ onPointerMove: handler })],
            ['onPointerUp', (handler) => ({ onPointerUp: handler })],
        ])('runs a passed %s first, and leaves the drag it claimed unwritten', (_name, passedAs) => {
            const passed = vi.fn((event: { preventDefault: () => void }) => event.preventDefault());
            const { control, onChange } = readoutHarness(passedAs(passed));

            press(control);
            moveTo(control, 60);
            lift(control);

            expect(passed).toHaveBeenCalled();
            expect(onChange).not.toHaveBeenCalled();
        });

        it('runs passed pointer interrupt handlers and still cancels the drag', () => {
            const onPointerCancel = vi.fn();
            const onLostPointerCapture = vi.fn();
            const { control, onChange, onPreviewCancel } = readoutHarness({ onPointerCancel, onLostPointerCapture });

            press(control);
            moveTo(control, 90);
            fireEvent.pointerCancel(control, { pointerId: 1 });
            lift(control);

            expect(onPointerCancel).toHaveBeenCalledTimes(1);
            expect(onPreviewCancel).toHaveBeenCalledTimes(1);

            press(control);
            moveTo(control, 90);
            fireEvent.lostPointerCapture(control, { pointerId: 1 });
            lift(control);

            expect(onLostPointerCapture).toHaveBeenCalledTimes(1);
            expect(onPreviewCancel).toHaveBeenCalledTimes(2);
            expect(onChange).not.toHaveBeenCalled();
        });

        it('runs a passed click handler first, and leaves a reset it claimed', () => {
            onPlatform('MacIntel');
            const onClick = vi.fn((event: { preventDefault: () => void }) => event.preventDefault());
            const { control, onChange } = readoutHarness({ onClick });

            fireEvent.click(control, { metaKey: true });

            expect(onClick).toHaveBeenCalledTimes(1);
            expect(onChange).not.toHaveBeenCalled();
        });

        it('runs a passed double-click handler first, and opens nothing it claimed', () => {
            const onDoubleClick = vi.fn((event: { preventDefault: () => void }) => event.preventDefault());
            const { control } = readoutHarness({ onDoubleClick });

            fireEvent.doubleClick(control);

            expect(onDoubleClick).toHaveBeenCalledTimes(1);
            expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
        });

        it('takes a context menu as its trigger and still drags', async () => {
            const onChange = vi.fn();
            render(
                <ContextMenu.Root>
                    <ContextMenu.Trigger asChild>
                        <DawValueReadout
                            label="Level"
                            value={40}
                            min={FLOOR}
                            max={100}
                            step={1}
                            format={formatLevel}
                            parse={parseLevel}
                            onChange={onChange}
                            resetValue={0}
                        />
                    </ContextMenu.Trigger>
                    <ContextMenu.Portal>
                        <ContextMenu.Content>
                            <ContextMenu.Item>Copy value</ContextMenu.Item>
                        </ContextMenu.Content>
                    </ContextMenu.Portal>
                </ContextMenu.Root>
            );
            const control = screen.getByRole('spinbutton', { name: 'Level' });

            fireEvent.contextMenu(control);
            fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
            await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument());
            press(control);
            moveTo(control, 90);
            lift(control);

            expect(control).toHaveAttribute('data-state', 'closed');
            expect(onChange.mock.calls).toEqual([[45]]);
        });
    });
});
