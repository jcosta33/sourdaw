import { createRef, type MouseEvent as ReactMouseEvent, type ReactElement, useState } from 'react';

import { fireEvent, render, screen } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import { beginDragGesture, isDragGestureActive } from '#/utils/UI/activeDragGesture';

import { type DrivenValueHandle } from '../drivenValueHandle';
import { RotaryKnob, type GestureAuthority } from '../RotaryKnob';

type PointerCaptureSpy = {
    capturedPointerId: number | null;
    events: string[];
};

const installPointerCaptureSpy = (element: HTMLElement): PointerCaptureSpy => {
    const state: PointerCaptureSpy = { capturedPointerId: null, events: [] };
    Object.defineProperty(element, 'setPointerCapture', {
        configurable: true,
        value: vi.fn((pointerId: number) => {
            state.capturedPointerId = pointerId;
            state.events.push(`set:${pointerId}`);
        }),
    });
    Object.defineProperty(element, 'releasePointerCapture', {
        configurable: true,
        value: vi.fn((pointerId: number) => {
            if (state.capturedPointerId === pointerId) {
                state.capturedPointerId = null;
            }
            state.events.push(`release:${pointerId}`);
        }),
    });
    return state;
};

const getRoot = (container: HTMLElement): HTMLElement => {
    const root = container.firstElementChild;
    if (!(root instanceof HTMLElement)) {
        throw new TypeError('Expected a RotaryKnob root');
    }
    installPointerCaptureSpy(root);
    return root;
};

const setDocumentVisibility = (state: DocumentVisibilityState): void => {
    Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        value: state,
    });
};

const createProtocolAuthority = (): GestureAuthority => {
    let currentToken = 0;
    let currentFinalizer: (() => void) | null = null;

    return {
        acquire: (finalize: () => void) => {
            currentFinalizer?.();
            currentToken += 1;
            currentFinalizer = finalize;
            return currentToken;
        },
        isCurrent: (token) => token === currentToken,
    };
};

describe('RotaryKnob', () => {
    it('should render label', () => {
        render(<RotaryKnob value={50} onChange={vi.fn()} label="Gain" />);
        expect(screen.getByText('Gain')).toBeInTheDocument();
    });

    it('accepts an explicit accessible name while preserving the visible label and parameter identity', () => {
        const { container } = render(
            <RotaryKnob
                value={50}
                onChange={vi.fn()}
                label="Visible gain"
                aria-label="Input gain"
                paramId="input-gain"
            />
        );

        expect(getRoot(container)).toHaveAttribute('aria-label', 'Input gain');
        expect(screen.getByText('Visible gain')).toBeInTheDocument();
    });

    it('should reset to default on double click', () => {
        const onChange = vi.fn();
        const { container } = render(<RotaryKnob value={10} onChange={onChange} defaultValue={50} min={0} max={100} />);
        fireEvent.doubleClick(getRoot(container));
        // Reset to default is a committed change, not a transient drag — isTransient is false.
        expect(onChange).toHaveBeenCalledWith(50, false);
    });

    it('does not emit a reset when the value is already the default', () => {
        const onChange = vi.fn();
        const { container } = render(<RotaryKnob value={50} onChange={onChange} defaultValue={50} />);
        const root = getRoot(container);

        fireEvent.doubleClick(root);
        fireEvent.pointerDown(root, { button: 0, pointerId: 9, altKey: true });

        expect(onChange).not.toHaveBeenCalled();
    });

    it('should drag and quantize value', () => {
        const onChange = vi.fn();
        const { container } = render(<RotaryKnob value={50} onChange={onChange} min={0} max={100} />);
        const root = getRoot(container);
        fireEvent.pointerDown(root, { button: 0, pointerId: 1, clientY: 100 });
        fireEvent.pointerMove(root, { pointerId: 1, clientY: 80 });
        fireEvent.pointerUp(root, { pointerId: 1 });
        expect(onChange).toHaveBeenCalled();
    });

    it('drops an in-flight drag when the control becomes disabled mid-gesture', () => {
        // The entry guards in `handlePointerDown` and `handleKeyDown` only stop
        // a gesture from *starting*. A knob that goes inert while the pointer
        // is already down — which is exactly what the Dutch Oven panel does
        // when automation moves the algorithm under a user's hand — kept
        // emitting transient writes and still committed on pointer-up.
        const onChange = vi.fn();
        const { container, rerender } = render(
            <RotaryKnob value={50} onChange={onChange} min={0} max={100} disabled={false} />
        );
        const root = getRoot(container);

        fireEvent.pointerDown(root, { button: 0, pointerId: 11, clientY: 100 });
        fireEvent.pointerMove(root, { pointerId: 11, clientY: 80 });
        expect(onChange).toHaveBeenCalled();

        onChange.mockClear();
        rerender(<RotaryKnob value={50} onChange={onChange} min={0} max={100} disabled />);

        fireEvent.pointerMove(root, { pointerId: 11, clientY: 40 });
        fireEvent.pointerUp(root, { pointerId: 11 });

        // Neither a transient nor a commit: the in-flight value is discarded,
        // the same treatment a gesture-owner change already gets.
        expect(onChange).not.toHaveBeenCalled();
    });

    it('does not commit a press and release with no value change', () => {
        const onChange = vi.fn();
        const { container } = render(<RotaryKnob value={50} onChange={onChange} min={0} max={100} />);
        const root = getRoot(container);

        fireEvent.pointerDown(root, { button: 0, pointerId: 8, clientY: 100 });
        fireEvent.pointerUp(root, { pointerId: 8 });

        expect(onChange).not.toHaveBeenCalled();
    });

    it('emits a settled sample when a drag moves away and returns to its start value', () => {
        const onChange = vi.fn();
        const { container } = render(<RotaryKnob value={50} onChange={onChange} min={0} max={100} />);
        const root = getRoot(container);

        fireEvent.pointerDown(root, { button: 0, pointerId: 8, clientY: 100 });
        // Move away
        fireEvent.pointerMove(root, { pointerId: 8, clientY: 80 });
        expect(onChange).toHaveBeenCalledWith(expect.any(Number), true);
        const awayValue = onChange.mock.calls.at(-1)?.[0];
        expect(awayValue).not.toBe(50);

        // Move back to start value
        fireEvent.pointerMove(root, { pointerId: 8, clientY: 100 });
        expect(onChange).toHaveBeenLastCalledWith(50, true);

        // Release pointer
        fireEvent.pointerUp(root, { pointerId: 8 });

        // Must emit settled sample with isTransient = false
        expect(onChange).toHaveBeenLastCalledWith(50, false);
    });

    it('does not commit a subsequent bare click following a completed drag', () => {
        const onChange = vi.fn();
        const { container } = render(<RotaryKnob value={50} onChange={onChange} min={0} max={100} />);
        const root = getRoot(container);

        // First gesture: drag away and release
        fireEvent.pointerDown(root, { button: 0, pointerId: 1, clientY: 100 });
        fireEvent.pointerMove(root, { pointerId: 1, clientY: 80 });
        fireEvent.pointerUp(root, { pointerId: 1 });
        expect(onChange).toHaveBeenCalledWith(expect.any(Number), false);

        onChange.mockClear();

        // Second gesture: bare click (press and release with no movement)
        fireEvent.pointerDown(root, { button: 0, pointerId: 2, clientY: 100 });
        fireEvent.pointerUp(root, { pointerId: 2 });

        // Must remain completely silent
        expect(onChange).not.toHaveBeenCalled();
    });

    it.each([
        [
            'pointer cancellation',
            (root: HTMLElement, _unmount: () => void) => fireEvent.pointerCancel(root, { pointerId: 4 }),
        ],
        [
            'lost capture',
            (root: HTMLElement, _unmount: () => void) => fireEvent.lostPointerCapture(root, { pointerId: 4 }),
        ],
        ['unmount', (_root: HTMLElement, unmount: () => void) => unmount()],
    ])('uses the opt-in cancellation callback on %s', (_name, end) => {
        const onChange = vi.fn();
        const onGestureCancel = vi.fn();
        const { container, unmount } = render(
            <RotaryKnob value={50} onChange={onChange} onGestureCancel={onGestureCancel} />
        );
        const root = getRoot(container);
        fireEvent.pointerDown(root, { button: 0, pointerId: 4, clientY: 100 });
        fireEvent.pointerMove(root, { pointerId: 4, clientY: 80 });
        end(root, unmount);
        expect(onChange).toHaveBeenCalledExactlyOnceWith(expect.any(Number), true);
        expect(onGestureCancel).toHaveBeenCalledOnce();
    });

    it.each(['window blur', 'hidden document', 'unmount'])('uses the latest cancellation policy on %s', (source) => {
        for (const enabled of [true, false]) {
            const onChange = vi.fn();
            const onGestureCancel = vi.fn();
            const { container, rerender, unmount } = render(
                <RotaryKnob value={50} onChange={onChange} onGestureCancel={enabled ? undefined : onGestureCancel} />
            );
            rerender(
                <RotaryKnob value={50} onChange={onChange} onGestureCancel={enabled ? onGestureCancel : undefined} />
            );
            const root = getRoot(container);
            fireEvent.pointerDown(root, { button: 0, pointerId: 4, clientY: 100 });
            fireEvent.pointerMove(root, { pointerId: 4, clientY: 80 });
            const transientValue = onChange.mock.calls.at(-1)?.[0] as number;
            const previousVisibility = document.visibilityState;
            if (source === 'window blur') {
                fireEvent.blur(window);
            } else if (source === 'hidden document') {
                setDocumentVisibility('hidden');
                document.dispatchEvent(new Event('visibilitychange'));
                setDocumentVisibility(previousVisibility);
            } else {
                unmount();
            }
            expect(onGestureCancel).toHaveBeenCalledTimes(enabled ? 1 : 0);
            expect(onChange).toHaveBeenCalledTimes(2 - Number(enabled));
            expect(onChange).toHaveBeenNthCalledWith(1, transientValue, true);
            expect(onChange.mock.calls.slice(1)).toEqual([[transientValue, false]].slice(Number(enabled)));
            unmount();
        }
    });

    it('uses the latest cancellation callback when a rerender disables an active drag', () => {
        const first = vi.fn();
        const latest = vi.fn();
        const onChange = vi.fn();
        const { container, rerender } = render(<RotaryKnob value={50} onChange={onChange} onGestureCancel={first} />);
        const root = getRoot(container);
        fireEvent.pointerDown(root, { button: 0, pointerId: 4, clientY: 100 });
        fireEvent.pointerMove(root, { pointerId: 4, clientY: 80 });
        rerender(<RotaryKnob value={50} onChange={onChange} onGestureCancel={latest} disabled />);
        expect(first).not.toHaveBeenCalled();
        expect(latest).toHaveBeenCalledOnce();
    });

    it('commits the latest transient value when a drag is cancelled', () => {
        const onChange = vi.fn();
        const { container } = render(<RotaryKnob value={50} onChange={onChange} min={0} max={100} />);
        const root = getRoot(container);
        fireEvent.pointerDown(root, { button: 0, pointerId: 4, clientY: 100 });
        fireEvent.pointerMove(root, { pointerId: 4, clientY: 80 });
        const transientValue = onChange.mock.calls.at(-1)?.[0] as number;

        fireEvent.pointerCancel(root, { pointerId: 4 });

        expect(onChange.mock.calls.at(-1)).toEqual([transientValue, false]);
    });

    it('commits the latest transient value when unmounted during a drag', () => {
        const onChange = vi.fn();
        const { container, unmount } = render(<RotaryKnob value={50} onChange={onChange} min={0} max={100} />);
        const root = getRoot(container);

        fireEvent.pointerDown(root, { button: 0, pointerId: 6, clientY: 100 });
        fireEvent.pointerMove(root, { pointerId: 6, clientY: 80 });
        const transientValue = onChange.mock.calls.at(-1)?.[0] as number;

        unmount();

        expect(onChange.mock.calls).toEqual([
            [transientValue, true],
            [transientValue, false],
        ]);
    });

    it('uses the latest owner callback when teardown finalizes the drag', () => {
        const initialOnChange = vi.fn();
        const latestOnChange = vi.fn();
        const { container, rerender, unmount } = render(
            <RotaryKnob value={50} onChange={initialOnChange} min={0} max={100} gestureOwner="stable" />
        );
        const root = getRoot(container);

        fireEvent.pointerDown(root, { button: 0, pointerId: 9, clientY: 100 });
        fireEvent.pointerMove(root, { pointerId: 9, clientY: 80 });
        const transientValue = initialOnChange.mock.calls.at(-1)?.[0] as number;

        rerender(
            <RotaryKnob value={transientValue} onChange={latestOnChange} min={0} max={100} gestureOwner="stable" />
        );
        unmount();

        expect(initialOnChange).toHaveBeenCalledTimes(1);
        expect(latestOnChange).toHaveBeenCalledWith(transientValue, false);
    });

    it('finalizes the previous scalar gesture before takeover and ignores its late release', () => {
        const authority = createProtocolAuthority();
        const firstOnChange = vi.fn();
        const secondOnChange = vi.fn();
        const { container } = render(
            <>
                <RotaryKnob value={50} onChange={firstOnChange} min={0} max={100} gestureAuthority={authority} />
                <RotaryKnob value={50} onChange={secondOnChange} min={0} max={100} gestureAuthority={authority} />
            </>
        );
        const [firstRoot, secondRoot] = Array.from(container.querySelectorAll<HTMLElement>('.cursor-ns-resize'));
        if (!firstRoot || !secondRoot) {
            throw new Error('Expected both rotary controls');
        }
        installPointerCaptureSpy(firstRoot);
        installPointerCaptureSpy(secondRoot);

        fireEvent.pointerDown(firstRoot, { button: 0, pointerId: 10, clientY: 100 });
        fireEvent.pointerMove(firstRoot, { pointerId: 10, clientY: 80 });
        const firstTransientCount = firstOnChange.mock.calls.length;

        fireEvent.pointerDown(secondRoot, { button: 0, pointerId: 11, clientY: 100 });
        const firstTransientValue = firstOnChange.mock.calls[0]?.[0];
        expect(firstOnChange).toHaveBeenLastCalledWith(firstTransientValue, false);
        fireEvent.pointerMove(secondRoot, { pointerId: 11, clientY: 70 });
        fireEvent.pointerMove(firstRoot, { pointerId: 10, clientY: 40 });
        fireEvent.pointerUp(firstRoot, { pointerId: 10 });
        fireEvent.pointerMove(secondRoot, { pointerId: 11, clientY: 55 });
        fireEvent.pointerUp(secondRoot, { pointerId: 11 });

        expect(firstOnChange).toHaveBeenCalledTimes(firstTransientCount + 1);
        expect(firstOnChange).toHaveBeenLastCalledWith(firstTransientValue, false);
        expect(secondOnChange.mock.calls.filter(([, isTransient]) => isTransient === false)).toHaveLength(1);
        expect(secondOnChange).toHaveBeenLastCalledWith(expect.any(Number), false);
    });

    it('does not commit again after lost pointer capture has finalized the drag', () => {
        const onChange = vi.fn();
        const { container, unmount } = render(<RotaryKnob value={50} onChange={onChange} min={0} max={100} />);
        const root = getRoot(container);
        const capture = installPointerCaptureSpy(root);

        fireEvent.pointerDown(root, { button: 0, pointerId: 7, clientY: 100 });
        fireEvent.pointerMove(root, { pointerId: 7, clientY: 80 });
        const transientValue = onChange.mock.calls.at(-1)?.[0] as number;

        capture.events.push('lost');
        fireEvent.lostPointerCapture(root, { pointerId: 7 });
        capture.events.push('pointerup');
        fireEvent.pointerUp(root, { pointerId: 7 });
        unmount();

        expect(onChange.mock.calls).toEqual([
            [transientValue, true],
            [transientValue, false],
        ]);
        expect(capture.events).toEqual(['set:7', 'lost', 'release:7', 'pointerup']);
    });

    it.each(['window blur', 'control blur', 'hidden document'])(
        'finalizes a drag on %s and allows a new gesture',
        (source) => {
            const onChange = vi.fn();
            const { container, unmount } = render(<RotaryKnob value={50} onChange={onChange} min={0} max={100} />);
            const root = getRoot(container);
            const capture = installPointerCaptureSpy(root);

            fireEvent.pointerDown(root, { button: 0, pointerId: 17, clientY: 100 });
            fireEvent.pointerMove(root, { pointerId: 17, clientY: 80 });
            const firstTransientValue = onChange.mock.calls.at(-1)?.[0] as number;

            const previousVisibility = document.visibilityState;
            if (source === 'window blur') {
                fireEvent.blur(window);
            } else if (source === 'control blur') {
                fireEvent.blur(root);
            } else {
                setDocumentVisibility('hidden');
                document.dispatchEvent(new Event('visibilitychange'));
            }
            setDocumentVisibility(previousVisibility);

            expect(onChange.mock.calls).toEqual([
                [firstTransientValue, true],
                [firstTransientValue, false],
            ]);
            expect(capture.events).toEqual(['set:17', 'release:17']);

            fireEvent.lostPointerCapture(root, { pointerId: 17 });
            fireEvent.pointerUp(root, { pointerId: 17 });

            fireEvent.pointerDown(root, { button: 0, pointerId: 18, clientY: 100 });
            fireEvent.pointerMove(root, { pointerId: 18, clientY: 70 });
            const secondTransientValue = onChange.mock.calls.at(-1)?.[0] as number;
            fireEvent.pointerUp(root, { pointerId: 18 });
            unmount();

            expect(onChange.mock.calls).toEqual([
                [firstTransientValue, true],
                [firstTransientValue, false],
                [secondTransientValue, true],
                [secondTransientValue, false],
            ]);
            expect(capture.events).toEqual(['set:17', 'release:17', 'set:18', 'release:18']);
        }
    );

    it.each([
        ['pointerup', (root: HTMLElement, _unmount: () => void) => fireEvent.pointerUp(root, { pointerId: 16 })],
        [
            'pointercancel',
            (root: HTMLElement, _unmount: () => void) => fireEvent.pointerCancel(root, { pointerId: 16 }),
        ],
        [
            'lost pointer capture',
            (root: HTMLElement, _unmount: () => void) => fireEvent.lostPointerCapture(root, { pointerId: 16 }),
        ],
        ['unmount', (_root: HTMLElement, unmount: () => void) => unmount()],
    ])('does not finalize a stale drag after an authoritative replacement via %s', (_end, endGesture) => {
        const onChange = vi.fn();
        const { container, rerender, unmount } = render(
            <RotaryKnob value={50} onChange={onChange} min={0} max={100} gestureOwner="initial" />
        );
        const root = getRoot(container);

        fireEvent.pointerDown(root, { button: 0, pointerId: 16, clientY: 100 });
        fireEvent.pointerMove(root, { pointerId: 16, clientY: 80 });
        const transientValue = onChange.mock.calls.at(-1)?.[0] as number;

        rerender(<RotaryKnob value={20} onChange={onChange} min={0} max={100} gestureOwner="replacement" />);
        endGesture(root, unmount);

        expect(onChange.mock.calls).toEqual([[transientValue, true]]);
    });

    it('keeps the first pointer as drag owner when another pointer cancels', () => {
        const authority = createProtocolAuthority();
        const onChange = vi.fn();
        const { container } = render(
            <RotaryKnob value={50} onChange={onChange} min={0} max={100} gestureAuthority={authority} />
        );
        const root = getRoot(container);

        fireEvent.pointerDown(root, { button: 0, pointerId: 4, clientY: 100 });
        fireEvent.pointerMove(root, { pointerId: 4, clientY: 90 });
        fireEvent.pointerDown(root, { button: 0, pointerId: 5, clientY: 50 });
        fireEvent.pointerCancel(root, { pointerId: 5 });
        fireEvent.pointerMove(root, { pointerId: 4, clientY: 70 });
        fireEvent.pointerUp(root, { pointerId: 4 });

        expect(onChange.mock.calls).toEqual([
            [56.5, true],
            [70, true],
            [70, false],
        ]);
    });

    it('should apply shift fine mode during drag', () => {
        const onChange = vi.fn();
        const { container } = render(<RotaryKnob value={50} onChange={onChange} min={0} max={100} step={1} />);
        const root = getRoot(container);
        fireEvent.pointerDown(root, { button: 0, pointerId: 2, clientY: 100 });
        fireEvent.pointerMove(root, { pointerId: 2, clientY: 90, shiftKey: true });
        expect(onChange).toHaveBeenCalled();
    });

    it('exposes slider semantics and supports quantized keyboard edits', () => {
        const onChange = vi.fn();
        const { container, rerender } = render(
            <RotaryKnob value={2} onChange={onChange} min={1} max={5} step={1} fineStep={0.1} label="Gain" />
        );
        const root = getRoot(container);

        expect(root).toHaveAttribute('role', 'slider');
        expect(root).toHaveAttribute('tabindex', '0');
        expect(root).toHaveAttribute('aria-label', 'Gain');
        expect(root).toHaveAttribute('aria-valuemin', '1');
        expect(root).toHaveAttribute('aria-valuemax', '5');
        expect(root).toHaveAttribute('aria-valuenow', '2');

        fireEvent.keyDown(root, { key: 'ArrowUp' });
        fireEvent.keyUp(root, { key: 'ArrowUp' });
        expect(onChange).toHaveBeenLastCalledWith(3, false);
        expect(onChange).toHaveBeenCalledTimes(2);

        rerender(<RotaryKnob value={3} onChange={onChange} min={1} max={5} step={1} fineStep={0.1} label="Gain" />);
        fireEvent.keyDown(getRoot(container), { key: 'ArrowDown', shiftKey: true });
        fireEvent.keyUp(getRoot(container), { key: 'ArrowDown', shiftKey: true });
        expect(onChange).toHaveBeenLastCalledWith(2.9, false);

        rerender(<RotaryKnob value={2.9} onChange={onChange} min={1} max={5} step={1} fineStep={0.1} label="Gain" />);
        fireEvent.keyDown(getRoot(container), { key: 'Home' });
        fireEvent.keyUp(getRoot(container), { key: 'Home' });
        expect(onChange).toHaveBeenLastCalledWith(1, false);

        rerender(<RotaryKnob value={1} onChange={onChange} min={1} max={5} step={1} fineStep={0.1} label="Gain" />);
        fireEvent.keyDown(getRoot(container), { key: 'End' });
        fireEvent.keyUp(getRoot(container), { key: 'End' });
        expect(onChange).toHaveBeenLastCalledWith(5, false);
        expect(onChange.mock.calls).toEqual([
            [3, true],
            [3, false],
            [2.9, true],
            [2.9, false],
            [1, true],
            [1, false],
            [5, true],
            [5, false],
        ]);
    });

    it('accumulates repeated keyboard edits before the controlled value rerenders', () => {
        const onChange = vi.fn();
        const { container } = render(<RotaryKnob value={2} onChange={onChange} min={1} max={5} step={1} />);
        const root = getRoot(container);

        fireEvent.keyDown(root, { key: 'ArrowUp' });
        fireEvent.keyUp(root, { key: 'ArrowUp' });
        fireEvent.keyDown(root, { key: 'ArrowUp' });
        fireEvent.keyUp(root, { key: 'ArrowUp' });
        fireEvent.keyDown(root, { key: 'ArrowDown' });
        fireEvent.keyUp(root, { key: 'ArrowDown' });
        fireEvent.keyDown(root, { key: 'ArrowDown' });
        fireEvent.keyUp(root, { key: 'ArrowDown' });

        expect(onChange.mock.calls).toEqual([
            [3, true],
            [3, false],
            [4, true],
            [4, false],
            [3, true],
            [3, false],
            [2, true],
            [2, false],
        ]);
    });

    it('resynchronizes keyboard edits from an externally controlled value', () => {
        const onChange = vi.fn();
        const { container, rerender } = render(<RotaryKnob value={2} onChange={onChange} min={1} max={5} step={1} />);
        rerender(<RotaryKnob value={4} onChange={onChange} min={1} max={5} step={1} />);

        const root = getRoot(container);
        fireEvent.keyDown(root, { key: 'ArrowUp' });
        fireEvent.keyUp(root, { key: 'ArrowUp' });

        expect(onChange).toHaveBeenCalledWith(5, false);
    });

    it('steps down from the value a clamping owner committed, not from the refused gesture value', () => {
        // Linked band macros group-clamp: past the group rail the owner keeps
        // committing the same number however much further the gesture asks for.
        // The knob's live value used to keep climbing anyway, because the only
        // resync fired on a *change* of the value prop and the clamp holds it
        // still. The first arrow keystroke after such a drag then stepped from
        // the stranded value, so it asked for something the owner had already
        // refused and the control read as dead until the keystrokes had walked
        // all the way back down to the rail.
        const CLAMP_CEILING = -6;
        const onChange = vi.fn();
        const ClampingOwner = (): ReactElement => {
            const [value, setValue] = useState(-20);
            return (
                <RotaryKnob
                    value={value}
                    min={-60}
                    max={0}
                    step={0.1}
                    onChange={(next, isTransient) => {
                        onChange(next, isTransient);
                        setValue(Math.min(CLAMP_CEILING, next));
                    }}
                />
            );
        };

        const { container } = render(<ClampingOwner />);
        const root = getRoot(container);

        fireEvent.pointerDown(root, { button: 0, pointerId: 21, clientY: 300 });
        fireEvent.pointerMove(root, { pointerId: 21, clientY: 0 });
        fireEvent.pointerUp(root, { pointerId: 21 });

        // The gesture asked for the top of the range and the owner held it at
        // the rail, so the committed value — the one the user can see — is -6.
        expect(root).toHaveAttribute('aria-valuenow', String(CLAMP_CEILING));

        onChange.mockClear();
        fireEvent.keyDown(root, { key: 'ArrowDown' });
        fireEvent.keyUp(root, { key: 'ArrowDown' });

        const [requested] = onChange.mock.calls.at(-1) ?? [];
        expect(onChange).toHaveBeenCalledTimes(2);
        expect(requested).toBeLessThan(CLAMP_CEILING);
        expect(requested).toBeCloseTo(-6.1, 5);
    });

    it('re-seeds from the prop on a render that kept the value, after an owner refused a keyboard edit', () => {
        // The owner's answer to an edit is the render that follows it, and here
        // the answer is "no": the value it hands back is the one it already had.
        // Resyncing only when the prop *changes* cannot read that answer, so the
        // live value kept the refused number and the next keystroke stepped from
        // a place the owner had never accepted.
        const onChange = vi.fn();
        const { container, rerender } = render(
            <RotaryKnob value={-6} onChange={onChange} min={-60} max={0} step={0.1} title="at the group rail" />
        );
        const root = getRoot(container);

        fireEvent.keyDown(root, { key: 'ArrowUp' });
        fireEvent.keyUp(root, { key: 'ArrowUp' });
        expect(onChange.mock.calls.at(-1)?.[0]).toBeCloseTo(-5.9, 5);

        rerender(
            <RotaryKnob value={-6} onChange={onChange} min={-60} max={0} step={0.1} title="held at the group rail" />
        );
        fireEvent.keyDown(root, { key: 'ArrowUp' });
        fireEvent.keyUp(root, { key: 'ArrowUp' });

        expect(onChange.mock.calls.at(-1)?.[0]).toBeCloseTo(-5.9, 5);
    });

    it('checks synchronous keyboard gesture authority and preserves pointer ownership', () => {
        let currentToken = 0;
        let allowKeyboard = true;
        let currentFinalizer: (() => void) | null = null;
        const authority: GestureAuthority = {
            acquire: vi.fn((finalize: () => void) => {
                currentFinalizer?.();
                currentToken += 1;
                currentFinalizer = finalize;
                return currentToken;
            }),
            isCurrent: vi.fn(() => allowKeyboard),
        };
        const onChange = vi.fn();
        const { container } = render(
            <RotaryKnob value={50} onChange={onChange} min={0} max={100} gestureAuthority={authority} label="Gain" />
        );
        const root = getRoot(container);
        const capture = installPointerCaptureSpy(root);

        fireEvent.keyDown(root, { key: 'ArrowUp' });
        fireEvent.keyUp(root, { key: 'ArrowUp' });
        expect(authority.acquire).toHaveBeenCalledTimes(1);
        expect(authority.isCurrent).toHaveBeenCalledWith(1);
        expect(onChange).toHaveBeenCalledWith(50.5, false);

        allowKeyboard = false;
        fireEvent.keyDown(root, { key: 'ArrowUp' });
        fireEvent.keyUp(root, { key: 'ArrowUp' });
        expect(authority.acquire).toHaveBeenCalledTimes(2);
        expect(onChange).toHaveBeenCalledTimes(2);

        allowKeyboard = true;
        fireEvent.pointerDown(root, { button: 0, pointerId: 19, clientY: 100 });
        fireEvent.pointerMove(root, { pointerId: 19, clientY: 80 });
        fireEvent.keyDown(root, { key: 'ArrowUp' });
        fireEvent.pointerMove(root, { pointerId: 19, clientY: 70 });
        fireEvent.pointerUp(root, { pointerId: 19 });

        expect(authority.acquire).toHaveBeenCalledTimes(3);
        expect(onChange.mock.calls.filter(([, isTransient]) => isTransient === false)).toHaveLength(2);
        expect(capture.events).toEqual(['set:19', 'release:19']);
    });

    it('should ignore non-left pointer down', () => {
        const onChange = vi.fn();
        const { container } = render(<RotaryKnob value={50} onChange={onChange} />);
        const root = getRoot(container);
        fireEvent.pointerDown(root, { button: 2, pointerId: 3 });
        fireEvent.pointerMove(root, { pointerId: 3, clientY: 10 });
        expect(onChange).not.toHaveBeenCalled();
    });

    it('should render a learning indicator supplied by the owning view', () => {
        const { container } = render(<RotaryKnob value={50} onChange={vi.fn()} isLearning />);
        expect(container.querySelector('.border-dashed')).toBeInTheDocument();
    });

    it('should render a mapped indicator supplied by the owning view', () => {
        const { container } = render(<RotaryKnob value={50} onChange={vi.fn()} isMapped />);
        expect(container.querySelector('.size-2.rounded-full')).toBeInTheDocument();
    });

    it('should delegate context-menu behavior to the owning view', () => {
        const onContextMenu = vi.fn((event: ReactMouseEvent<HTMLDivElement>) => event.preventDefault());
        const { container } = render(<RotaryKnob value={50} onChange={vi.fn()} onContextMenu={onContextMenu} />);
        fireEvent.contextMenu(getRoot(container));
        expect(onContextMenu).toHaveBeenCalledTimes(1);
    });

    it('lets a single arrow keystroke escape the default on a bipolar knob', () => {
        // Regression: the snap-home dead-zone was a fixed (max-min)*1% of range
        // (±0.02 here) — larger than one keyboard step (0.01). ArrowUp computed
        // 0.51, the clamp snapped it back to the 0.5 default, and the Object.is
        // guard early-returned: arrow keys alone could never move such knobs
        // off the default. Pointer drags escaped only because the raw delta
        // accumulates past the zone.
        const onChange = vi.fn();
        const { container } = render(
            <RotaryKnob value={0.5} onChange={onChange} bipolar min={-1} max={1} step={0.01} defaultValue={0.5} />
        );
        const root = getRoot(container);

        fireEvent.keyDown(root, { key: 'ArrowUp' });
        fireEvent.keyUp(root, { key: 'ArrowUp' });

        expect(onChange).toHaveBeenCalledWith(0.51, false);
    });

    it('still snaps a bipolar drag released near the default back home', () => {
        // The dead-zone shrink must not break the original intent: releasing a
        // drag near the default commits the default, not the quantized drift.
        // Default 50.3 sits off the 0.5 grid, so a release quantizing to 50.5
        // (0.2 away, inside the half-step zone) snaps home.
        const onChange = vi.fn();
        const { container } = render(
            <RotaryKnob value={60} onChange={onChange} bipolar min={0} max={100} step={0.5} defaultValue={50.3} />
        );
        const root = getRoot(container);

        // 14px down-sweep: raw = 60 - 14*(100/150) ≈ 50.67 → quantizes to 50.5
        // → inside the snap zone → 50.3.
        fireEvent.pointerDown(root, { button: 0, pointerId: 21, clientY: 100 });
        fireEvent.pointerMove(root, { pointerId: 21, clientY: 114 });
        expect(onChange).toHaveBeenLastCalledWith(50.3, true);

        fireEvent.pointerUp(root, { pointerId: 21 });
        expect(onChange).toHaveBeenLastCalledWith(50.3, false);
    });

    it('should render bipolar arc when bipolar is enabled', () => {
        const { container } = render(
            <RotaryKnob value={25} onChange={vi.fn()} bipolar min={0} max={100} defaultValue={50} />
        );
        const arc = container.querySelector('[style*="conic-gradient"]');
        expect(arc).toBeTruthy();
    });

    it('should render bipolar arc for values past center', () => {
        const { container } = render(<RotaryKnob value={75} onChange={vi.fn()} bipolar min={0} max={100} />);
        const arc = container.querySelector('[style*="conic-gradient"]');
        expect(arc).toBeTruthy();
    });

    it('lights the arc outward from an asymmetric arcOrigin value', () => {
        const { container, rerender } = render(
            <RotaryKnob value={442} onChange={vi.fn()} min={400} max={490} arcOrigin={440} />
        );
        const well = container.querySelector<HTMLElement>('[data-knob-well]');
        expect(well?.style.background).toContain('120deg');
        expect(well?.style.background).toContain('126deg');
        expect(well?.style.background).toMatch(/var\(--color-knob-track\) 0deg, var\(--color-knob-track\) 120deg/u);

        rerender(<RotaryKnob value={430} onChange={vi.fn()} min={400} max={490} arcOrigin={440} />);
        expect(well?.style.background).toContain('90deg');
        expect(well?.style.background).toContain('120deg');
        expect(well?.style.background).toMatch(/var\(--color-knob-track\) 0deg, var\(--color-knob-track\) 90deg/u);
    });

    it('should render xl size indicator dimensions', () => {
        const { container } = render(<RotaryKnob value={50} onChange={vi.fn()} size="xl" />);
        const indicator = container.querySelector('.bg-cap-pointer');
        expect(indicator).toHaveStyle({ width: '3px', height: '25%' });
    });

    it('should render without label', () => {
        const { container } = render(<RotaryKnob value={50} onChange={vi.fn()} />);
        expect(container.querySelector('span')).toBeNull();
    });

    it('keeps simultaneous modulation ranges visible on separate source-colored rings', () => {
        const modulations = [
            { id: 'mod-a', amount: 0.5, color: 'oklch(0.7 0.1 20)', activity: 0 },
            { id: 'mod-b', amount: -0.4, color: 'oklch(0.7 0.1 200)', activity: 0.8 },
        ];
        const { container, rerender } = render(<RotaryKnob value={50} onChange={vi.fn()} modulations={modulations} />);

        const halos = [...container.querySelectorAll('[data-modulation-halo]')] as HTMLElement[];
        expect(halos).toHaveLength(2);
        expect(halos.map((halo) => halo.dataset.modulationHalo)).toEqual(['mod-a', 'mod-b']);
        expect(halos[0]!.style.inset).not.toBe(halos[1]!.style.inset);
        expect(halos[0]!.style.background).toContain(modulations[0]!.color);
        expect(halos[1]!.style.background).toContain(modulations[1]!.color);
        expect(halos[0]!.style.background).toContain('135deg');

        rerender(<RotaryKnob value={50} onChange={vi.fn()} modulations={modulations} />);
        expect(
            Array.from(container.querySelectorAll('[data-modulation-halo]'), (halo) => halo.getAttribute('style'))
        ).toEqual(halos.map((halo) => halo.getAttribute('style')));
    });

    it('does not invent a modulation range when the mapping depth is zero', () => {
        const color = 'oklch(0.7 0.1 20)';
        const { container } = render(
            <RotaryKnob
                value={50}
                min={0}
                max={100}
                onChange={vi.fn()}
                modulations={[{ id: 'zero-depth', amount: 0, color, activity: 0.8 }]}
            />
        );

        const halo = container.querySelector<HTMLElement>('[data-modulation-halo="zero-depth"]')!;
        expect(halo.style.background).toContain(`transparent 135deg, ${color} 135deg, ${color} 135deg`);
    });

    it('clips positive and negative modulation ranges at the knob limits', () => {
        const color = 'oklch(0.7 0.1 20)';
        const { container, rerender } = render(
            <RotaryKnob
                value={100}
                min={0}
                max={100}
                onChange={vi.fn()}
                modulations={[{ id: 'positive', amount: 0.5, color }]}
            />
        );

        const positiveHalo = container.querySelector<HTMLElement>('[data-modulation-halo="positive"]')!;
        expect(positiveHalo.style.background).toContain(`transparent 270deg, ${color} 270deg, ${color} 270deg`);

        rerender(
            <RotaryKnob
                value={0}
                min={0}
                max={100}
                onChange={vi.fn()}
                modulations={[{ id: 'negative', amount: -0.5, color }]}
            />
        );
        const negativeHalo = container.querySelector<HTMLElement>('[data-modulation-halo="negative"]')!;
        expect(negativeHalo.style.background).toContain(`transparent 0deg, ${color} 0deg, ${color} 0deg`);
    });

    it('should render arc with every tone variant', () => {
        const tones = [
            'neutral',
            'amber',
            'cyan',
            'peach',
            'lavender',
            'mint',
            'steel',
            'danger',
            'rose',
            'indigo',
            'sage',
            'copper',
        ] as const;
        for (const tone of tones) {
            const { container, unmount } = render(
                <RotaryKnob value={50} onChange={vi.fn()} min={0} max={100} tone={tone} />
            );
            expect(container.querySelector('[style*="conic-gradient"]')).toBeTruthy();
            unmount();
        }
    });

    it('applies focus-visible ring styles on root element', () => {
        const { container } = render(<RotaryKnob value={50} onChange={vi.fn()} aria-label="Gain" />);
        const root = getRoot(container);
        expect(root).toHaveClass('focus-visible:ring-1', 'focus-visible:ring-border-focus');
    });
});

describe('RotaryKnob drawing', () => {
    it.each([
        ['strip', '3px', '5px'],
        ['sm', '2px', '4px'],
        ['md', '3px', '5px'],
        ['lg', '3px', '5px'],
        ['panel', '4px', '6px'],
    ] as const)(
        'sets the %s dome %s inside the value ring and the pointer %s inside the knob',
        (size, dome, pointer) => {
            const { container } = render(<RotaryKnob value={50} onChange={vi.fn()} size={size} />);
            const face = container.querySelector<HTMLElement>('.daw-knob-cap');
            const turning = container.querySelector<HTMLElement>('.bg-cap-pointer')?.parentElement;

            expect(face?.style.inset).toBe(dome);
            expect(turning?.style.inset).toBe(pointer);
        }
    );

    it('draws the panel size 56px across with the fine pointer', () => {
        const { container } = render(<RotaryKnob value={50} onChange={vi.fn()} size="panel" />);
        const ring = container.querySelector('[style*="conic-gradient"]');

        expect(ring).toHaveStyle({ width: '56px', height: '56px' });
        expect(container.querySelector('.bg-cap-pointer')).toHaveStyle({ width: '2px', height: '34%' });
    });

    it.each([
        ['panel-xs', '36px', '3px', '5px'],
        ['panel-sm', '38px', '3px', '5px'],
        ['panel-lg', '78px', '5px', '7px'],
    ] as const)('draws %s %s across with its ring and the fine pointer', (size, width, dome, pointer) => {
        const { container } = render(<RotaryKnob value={50} onChange={vi.fn()} size={size} />);
        const line = container.querySelector<HTMLElement>('.bg-cap-pointer');

        expect(container.querySelector('[style*="conic-gradient"]')).toHaveStyle({ width, height: width });
        expect(container.querySelector<HTMLElement>('.daw-knob-cap')?.style.inset).toBe(dome);
        expect(line?.parentElement?.style.inset).toBe(pointer);
        expect(line).toHaveStyle({ width: '2px', height: '34%' });
    });

    it('says the value in the words it is given, beside the number', () => {
        const { rerender } = render(<RotaryKnob value={4} onChange={vi.fn()} aria-label="Ratio" />);
        const knob = screen.getByRole('slider', { name: 'Ratio' });
        expect(knob).not.toHaveAttribute('aria-valuetext');

        rerender(<RotaryKnob value={4} onChange={vi.fn()} aria-label="Ratio" aria-valuetext="4.0:1" />);

        expect(knob).toHaveAttribute('aria-valuetext', '4.0:1');
        expect(knob).toHaveAttribute('aria-valuenow', '4');
    });

    it.each(['gluten', 'fermenter', 'toaster'] as const)('lights the sweep in the %s device colour', (tone) => {
        const { container } = render(<RotaryKnob value={50} onChange={vi.fn()} tone={tone} />);
        const ring = container.querySelector<HTMLElement>('[style*="conic-gradient"]');

        expect(ring?.style.background).toContain(`var(--part-color, var(--color-device-${tone})) 135deg`);
    });

    it.each([false, true])('lights the arc in the part colour, else the tone (bipolar: %s)', (bipolar) => {
        const { container } = render(<RotaryKnob value={75} onChange={vi.fn()} tone="amber" bipolar={bipolar} />);
        const ring = container.querySelector<HTMLElement>('[style*="conic-gradient"]');

        expect(ring?.style.background).toContain('var(--part-color, var(--color-accent-amber)) 202.5deg');
    });

    it('lights the sweep in the tone over the knob track', () => {
        const { container } = render(<RotaryKnob value={50} onChange={vi.fn()} tone="amber" />);
        const ring = container.querySelector<HTMLElement>('[style*="conic-gradient"]');

        expect(ring?.style.background).toContain('var(--part-color, var(--color-accent-amber)) 135deg');
        expect(ring?.style.background).toContain('var(--color-knob-track) 270deg');
    });

    it.each([false, true])('lights the arc in arcColor over the tone (bipolar: %s)', (bipolar) => {
        const { container } = render(
            <RotaryKnob value={75} onChange={vi.fn()} tone="amber" arcColor="rgb(1, 2, 3)" bipolar={bipolar} />
        );
        const ring = container.querySelector<HTMLElement>('[style*="conic-gradient"]');

        expect(ring?.style.background).toContain('rgb(1, 2, 3) 202.5deg');
        expect(ring?.style.background).not.toContain('var(--color-accent-amber)');
        expect(ring?.style.background).not.toContain('--part-color');
    });

    it.each(['strip', 'sm', 'md', 'lg', 'xl'] as const)('gives the %s pointer a whole-pixel width', (size) => {
        const { container } = render(<RotaryKnob value={50} onChange={vi.fn()} size={size} />);
        const pointer = container.querySelector<HTMLElement>('.bg-cap-pointer');
        const width = Number.parseFloat(pointer?.style.width ?? '');

        expect(width).toBeGreaterThan(0);
        expect(Number.isInteger(width)).toBe(true);
    });
});

describe('RotaryKnob under forced colours', () => {
    // Its own fill is replaced there, and without the pointer the value cannot be read.
    it('paints the pointer in a system colour', () => {
        const { container } = render(<RotaryKnob value={0.5} onChange={() => {}} />);

        expect(container.querySelector('.bg-cap-pointer')).toHaveClass('forced-colors:bg-[CanvasText]');
    });
});

describe('RotaryKnob active drag gesture marker (#9359)', () => {
    it.each([
        'pointerUp',
        'pointerCancel',
        'lostPointerCapture',
        'windowBlur',
        'controlBlur',
        'hiddenDocument',
        'disabled',
        'gestureOwnerChange',
        'unmount',
    ] as const)('marks a drag active until %s', (exitPath) => {
        const { container, rerender, unmount } = render(
            <RotaryKnob value={50} onChange={vi.fn()} min={0} max={100} gestureOwner="owner-a" />
        );
        const root = getRoot(container);

        expect(isDragGestureActive()).toBe(false);
        fireEvent.pointerDown(root, { button: 0, pointerId: 1, clientY: 100 });
        expect(isDragGestureActive()).toBe(true);
        fireEvent.pointerMove(root, { pointerId: 1, clientY: 80 });
        expect(isDragGestureActive()).toBe(true);

        const previousVisibility = document.visibilityState;
        if (exitPath === 'pointerUp') {
            fireEvent.pointerUp(root, { pointerId: 1 });
        } else if (exitPath === 'pointerCancel') {
            fireEvent.pointerCancel(root, { pointerId: 1 });
        } else if (exitPath === 'lostPointerCapture') {
            fireEvent.lostPointerCapture(root, { pointerId: 1 });
        } else if (exitPath === 'windowBlur') {
            fireEvent.blur(window);
        } else if (exitPath === 'controlBlur') {
            fireEvent.blur(root);
        } else if (exitPath === 'hiddenDocument') {
            setDocumentVisibility('hidden');
            document.dispatchEvent(new Event('visibilitychange'));
            setDocumentVisibility(previousVisibility);
        } else if (exitPath === 'disabled') {
            rerender(<RotaryKnob value={50} onChange={vi.fn()} min={0} max={100} gestureOwner="owner-a" disabled />);
        } else if (exitPath === 'gestureOwnerChange') {
            rerender(<RotaryKnob value={50} onChange={vi.fn()} min={0} max={100} gestureOwner="owner-b" />);
        } else {
            unmount();
        }

        expect(isDragGestureActive()).toBe(false);
    });

    it('marks a drag active until gestureAuthority takeover', () => {
        const authority = createProtocolAuthority();
        const { container } = render(
            <>
                <RotaryKnob value={50} onChange={vi.fn()} min={0} max={100} gestureAuthority={authority} />
                <RotaryKnob value={50} onChange={vi.fn()} min={0} max={100} gestureAuthority={authority} />
            </>
        );
        const [firstRoot, secondRoot] = Array.from(container.querySelectorAll<HTMLElement>('.cursor-ns-resize'));
        if (!firstRoot || !secondRoot) {
            throw new Error('Expected both rotary controls');
        }
        installPointerCaptureSpy(firstRoot);
        installPointerCaptureSpy(secondRoot);

        expect(isDragGestureActive()).toBe(false);
        fireEvent.pointerDown(firstRoot, { button: 0, pointerId: 1, clientY: 100 });
        expect(isDragGestureActive()).toBe(true);
        fireEvent.pointerMove(firstRoot, { pointerId: 1, clientY: 80 });
        expect(isDragGestureActive()).toBe(true);

        fireEvent.pointerDown(secondRoot, { button: 0, pointerId: 2, clientY: 100 });
        expect(document.documentElement).toHaveAttribute('data-drag-gesture-active', '1');

        fireEvent.pointerUp(secondRoot, { pointerId: 2 });
        expect(isDragGestureActive()).toBe(false);
    });

    it('ignores non-left, altKey reset, and disabled pointerDown without marking a drag active', () => {
        const { container, rerender } = render(<RotaryKnob value={50} onChange={vi.fn()} min={0} max={100} />);
        const root = getRoot(container);

        fireEvent.pointerDown(root, { button: 2, pointerId: 1, clientY: 100 });
        expect(isDragGestureActive()).toBe(false);

        fireEvent.pointerDown(root, { button: 0, pointerId: 2, clientY: 100, altKey: true });
        expect(isDragGestureActive()).toBe(false);

        rerender(<RotaryKnob value={50} onChange={vi.fn()} min={0} max={100} disabled />);
        fireEvent.pointerDown(root, { button: 0, pointerId: 3, clientY: 100 });
        expect(isDragGestureActive()).toBe(false);
    });

    it('keeps the active drag count at 1 when a second pointer attempts pointerDown', () => {
        const { container } = render(<RotaryKnob value={50} onChange={vi.fn()} min={0} max={100} />);
        const root = getRoot(container);

        fireEvent.pointerDown(root, { button: 0, pointerId: 1, clientY: 100 });
        expect(document.documentElement).toHaveAttribute('data-drag-gesture-active', '1');

        fireEvent.pointerDown(root, { button: 0, pointerId: 2, clientY: 100 });
        expect(document.documentElement).toHaveAttribute('data-drag-gesture-active', '1');

        fireEvent.pointerUp(root, { pointerId: 1 });
        expect(isDragGestureActive()).toBe(false);
    });

    it('stays inactive if setPointerCapture throws', () => {
        const { container } = render(<RotaryKnob value={50} onChange={vi.fn()} min={0} max={100} />);
        const root = getRoot(container);
        Object.defineProperty(root, 'setPointerCapture', {
            configurable: true,
            value: vi.fn(() => {
                throw new Error('capture failed');
            }),
        });

        const onError = vi.fn((event: ErrorEvent) => event.preventDefault());
        window.addEventListener('error', onError);
        try {
            fireEvent.pointerDown(root, { button: 0, pointerId: 1, clientY: 100 });
        } finally {
            window.removeEventListener('error', onError);
        }
        expect(onError).toHaveBeenCalledOnce();
        expect(isDragGestureActive()).toBe(false);
    });

    it('does not clear an overlapping foreign drag marker when the knob drag ends', () => {
        const { container } = render(<RotaryKnob value={50} onChange={vi.fn()} min={0} max={100} />);
        const root = getRoot(container);
        const endForeign = beginDragGesture();
        try {
            fireEvent.pointerDown(root, { button: 0, pointerId: 1, clientY: 100 });
            expect(isDragGestureActive()).toBe(true);
            fireEvent.pointerUp(root, { pointerId: 1 });
            expect(isDragGestureActive()).toBe(true);
        } finally {
            endForeign();
        }
        expect(isDragGestureActive()).toBe(false);
    });

    describe('keyboard gesture lifecycle', () => {
        it('emits one transient and one commit for a single tap', () => {
            const onChange = vi.fn();
            const { container } = render(<RotaryKnob value={50} onChange={onChange} min={0} max={100} step={1} />);
            const root = getRoot(container);

            fireEvent.keyDown(root, { key: 'ArrowUp' });
            expect(onChange.mock.calls).toEqual([[51, true]]);

            fireEvent.keyUp(root, { key: 'ArrowUp' });
            expect(onChange.mock.calls).toEqual([
                [51, true],
                [51, false],
            ]);
        });

        it('commits two separate taps as two separate settles', () => {
            const onChange = vi.fn();
            const { container } = render(<RotaryKnob value={50} onChange={onChange} min={0} max={100} step={1} />);
            const root = getRoot(container);

            fireEvent.keyDown(root, { key: 'ArrowUp' });
            fireEvent.keyUp(root, { key: 'ArrowUp' });
            fireEvent.keyDown(root, { key: 'ArrowUp' });
            fireEvent.keyUp(root, { key: 'ArrowUp' });

            expect(onChange.mock.calls).toEqual([
                [51, true],
                [51, false],
                [52, true],
                [52, false],
            ]);
        });

        it('coalesces an initial press and 10 repeats into 11 transients and 1 commit on release', () => {
            const onChange = vi.fn();
            const { container } = render(<RotaryKnob value={50} onChange={onChange} min={0} max={100} step={1} />);
            const root = getRoot(container);

            fireEvent.keyDown(root, { key: 'ArrowDown' });
            for (let i = 0; i < 10; i++) {
                fireEvent.keyDown(root, { key: 'ArrowDown', repeat: true });
            }

            expect(onChange.mock.calls.filter(([, isTransient]) => isTransient === true)).toHaveLength(11);
            expect(onChange.mock.calls.filter(([, isTransient]) => isTransient === false)).toHaveLength(0);

            fireEvent.keyUp(root, { key: 'ArrowDown' });

            expect(onChange.mock.calls.filter(([, isTransient]) => isTransient === true)).toHaveLength(11);
            expect(onChange.mock.calls.filter(([, isTransient]) => isTransient === false)).toEqual([[39, false]]);
        });

        it('keeps one gesture open across overlapping direction keys until all held keys release', () => {
            const onChange = vi.fn();
            const { container } = render(<RotaryKnob value={50} onChange={onChange} min={0} max={100} step={1} />);
            const root = getRoot(container);

            fireEvent.keyDown(root, { key: 'ArrowUp' });
            fireEvent.keyDown(root, { key: 'ArrowDown' });
            fireEvent.keyUp(root, { key: 'ArrowUp' });

            expect(onChange.mock.calls.filter(([, isTransient]) => isTransient === false)).toHaveLength(0);

            fireEvent.keyUp(root, { key: 'ArrowDown' });

            expect(onChange.mock.calls).toEqual([
                [51, true],
                [50, true],
                [50, false],
            ]);
        });

        it('does not finalize when Shift is pressed or released mid-hold', () => {
            const onChange = vi.fn();
            const { container } = render(
                <RotaryKnob value={50} onChange={onChange} min={0} max={100} step={1} fineStep={0.1} />
            );
            const root = getRoot(container);

            fireEvent.keyDown(root, { key: 'ArrowUp' });
            fireEvent.keyDown(root, { key: 'Shift' });
            fireEvent.keyDown(root, { key: 'ArrowUp', shiftKey: true, repeat: true });
            fireEvent.keyUp(root, { key: 'Shift' });
            fireEvent.keyDown(root, { key: 'ArrowUp', repeat: true });

            expect(onChange.mock.calls.filter(([, isTransient]) => isTransient === false)).toHaveLength(0);

            fireEvent.keyUp(root, { key: 'ArrowUp' });

            expect(onChange.mock.calls).toEqual([
                [51, true],
                [51.1, true],
                [52, true],
                [52, false],
            ]);
        });

        it.each([
            ['blur', (root: HTMLElement) => fireEvent.blur(root)],
            ['window blur', () => fireEvent(window, new Event('blur'))],
            [
                'visibilitychange hidden',
                () => {
                    const previous = document.visibilityState;
                    setDocumentVisibility('hidden');
                    fireEvent(document, new Event('visibilitychange'));
                    setDocumentVisibility(previous);
                },
            ],
        ])('commits a held keyboard gesture on %s even when onGestureCancel is provided', (_source, interrupt) => {
            const onChange = vi.fn();
            const onGestureCancel = vi.fn();
            const { container } = render(
                <RotaryKnob
                    value={50}
                    onChange={onChange}
                    onGestureCancel={onGestureCancel}
                    min={0}
                    max={100}
                    step={1}
                />
            );
            const root = getRoot(container);

            fireEvent.keyDown(root, { key: 'ArrowUp' });
            fireEvent.keyDown(root, { key: 'ArrowUp', repeat: true });
            interrupt(root);
            fireEvent.keyUp(root, { key: 'ArrowUp' });

            expect(onGestureCancel).not.toHaveBeenCalled();
            expect(onChange.mock.calls).toEqual([
                [51, true],
                [52, true],
                [52, false],
            ]);
        });

        it('commits a held keyboard gesture on unmount even when onGestureCancel is provided', () => {
            const onChange = vi.fn();
            const onGestureCancel = vi.fn();
            const { container, unmount } = render(
                <RotaryKnob
                    value={50}
                    onChange={onChange}
                    onGestureCancel={onGestureCancel}
                    min={0}
                    max={100}
                    step={1}
                />
            );
            const root = getRoot(container);

            fireEvent.keyDown(root, { key: 'ArrowUp' });
            fireEvent.keyDown(root, { key: 'ArrowUp', repeat: true });
            unmount();

            expect(onGestureCancel).not.toHaveBeenCalled();
            expect(onChange.mock.calls).toEqual([
                [51, true],
                [52, true],
                [52, false],
            ]);
        });

        it.each([
            ['Cmd+Z', { key: 'z', metaKey: true }],
            ['Tab', { key: 'Tab' }],
            ['Escape', { key: 'Escape' }],
        ])('finalizes synchronously on %s and ignores any stray repeat afterwards', (_label, keyInit) => {
            const onChange = vi.fn();
            const { container } = render(<RotaryKnob value={50} onChange={onChange} min={0} max={100} step={1} />);
            const root = getRoot(container);

            fireEvent.keyDown(root, { key: 'ArrowUp' });
            fireEvent.keyDown(root, { key: 'ArrowUp', repeat: true });
            fireEvent.keyDown(root, keyInit);

            expect(onChange.mock.calls).toEqual([
                [51, true],
                [52, true],
                [52, false],
            ]);

            fireEvent.keyDown(root, { key: 'ArrowUp', repeat: true });
            fireEvent.keyUp(root, { key: 'ArrowUp' });

            expect(onChange).toHaveBeenCalledTimes(3);
        });

        it('does not emit when already at a bound', () => {
            const onChange = vi.fn();
            const { container } = render(<RotaryKnob value={100} onChange={onChange} min={0} max={100} step={1} />);
            const root = getRoot(container);

            fireEvent.keyDown(root, { key: 'ArrowUp' });
            fireEvent.keyUp(root, { key: 'ArrowUp' });

            expect(onChange).not.toHaveBeenCalled();
        });

        it('finalizes an un-released same key when a second non-repeat press arrives', () => {
            const onChange = vi.fn();
            const { container } = render(<RotaryKnob value={50} onChange={onChange} min={0} max={100} step={1} />);
            const root = getRoot(container);

            fireEvent.keyDown(root, { key: 'ArrowUp' });
            fireEvent.keyDown(root, { key: 'ArrowUp', repeat: false });
            fireEvent.keyUp(root, { key: 'ArrowUp' });

            expect(onChange.mock.calls).toEqual([
                [51, true],
                [51, false],
                [52, true],
                [52, false],
            ]);
        });

        it('drops a held keyboard gesture when disabled becomes true mid-hold', () => {
            const onChange = vi.fn();
            const onGestureCancel = vi.fn();
            const { container, rerender } = render(
                <RotaryKnob
                    value={50}
                    onChange={onChange}
                    onGestureCancel={onGestureCancel}
                    min={0}
                    max={100}
                    step={1}
                />
            );
            const root = getRoot(container);

            fireEvent.keyDown(root, { key: 'ArrowUp' });
            expect(onChange.mock.calls).toEqual([[51, true]]);

            rerender(
                <RotaryKnob
                    value={50}
                    onChange={onChange}
                    onGestureCancel={onGestureCancel}
                    min={0}
                    max={100}
                    step={1}
                    disabled
                />
            );
            expect(onGestureCancel).toHaveBeenCalledOnce();

            fireEvent.keyDown(root, { key: 'ArrowUp', repeat: true });
            fireEvent.keyUp(root, { key: 'ArrowUp' });
            expect(onChange).toHaveBeenCalledTimes(1);
        });

        it('cancels a held keyboard gesture when gestureOwner changes mid-hold', () => {
            const onChange = vi.fn();
            const onGestureCancel = vi.fn();
            const { container, rerender } = render(
                <RotaryKnob
                    value={50}
                    onChange={onChange}
                    onGestureCancel={onGestureCancel}
                    min={0}
                    max={100}
                    step={1}
                    gestureOwner="owner-a"
                />
            );
            const root = getRoot(container);

            fireEvent.keyDown(root, { key: 'ArrowUp' });
            rerender(
                <RotaryKnob
                    value={50}
                    onChange={onChange}
                    onGestureCancel={onGestureCancel}
                    min={0}
                    max={100}
                    step={1}
                    gestureOwner="owner-b"
                />
            );

            expect(onGestureCancel).toHaveBeenCalledOnce();
            fireEvent.keyUp(root, { key: 'ArrowUp' });
            expect(onChange.mock.calls).toEqual([[51, true]]);
        });

        it('acquires gestureAuthority once per held keyboard gesture and finalizes on takeover', () => {
            const authority = createProtocolAuthority();
            const acquireSpy = vi.spyOn(authority, 'acquire');
            const firstOnChange = vi.fn();
            const secondOnChange = vi.fn();
            const { container } = render(
                <>
                    <RotaryKnob
                        value={50}
                        onChange={firstOnChange}
                        min={0}
                        max={100}
                        step={1}
                        gestureAuthority={authority}
                    />
                    <RotaryKnob
                        value={50}
                        onChange={secondOnChange}
                        min={0}
                        max={100}
                        step={1}
                        gestureAuthority={authority}
                    />
                </>
            );
            const [firstRoot, secondRoot] = Array.from(container.querySelectorAll<HTMLElement>('.cursor-ns-resize'));
            if (!firstRoot || !secondRoot) {
                throw new Error('Expected both rotary controls');
            }
            installPointerCaptureSpy(firstRoot);
            installPointerCaptureSpy(secondRoot);

            fireEvent.keyDown(firstRoot, { key: 'ArrowUp' });
            fireEvent.keyDown(firstRoot, { key: 'ArrowUp', repeat: true });
            fireEvent.keyDown(firstRoot, { key: 'ArrowUp', repeat: true });
            expect(acquireSpy).toHaveBeenCalledTimes(1);

            fireEvent.pointerDown(secondRoot, { button: 0, pointerId: 2, clientY: 100 });
            expect(firstOnChange.mock.calls).toEqual([
                [51, true],
                [52, true],
                [53, true],
                [53, false],
            ]);
            fireEvent.keyUp(firstRoot, { key: 'ArrowUp' });
            expect(firstOnChange).toHaveBeenCalledTimes(4);
        });

        it('cancels active gesture and re-seeds currentValueRef when gestureAuthority invalidates on render', () => {
            let tokenValid = true;
            const authority: GestureAuthority = {
                acquire: vi.fn(() => 1),
                isCurrent: vi.fn(() => tokenValid),
            };
            const onChange = vi.fn();
            const onGestureCancel = vi.fn();
            const { container, rerender } = render(
                <RotaryKnob
                    value={50}
                    onChange={onChange}
                    onGestureCancel={onGestureCancel}
                    min={0}
                    max={100}
                    step={1}
                    gestureAuthority={authority}
                />
            );
            const root = getRoot(container);

            fireEvent.keyDown(root, { key: 'ArrowUp' });
            expect(onChange.mock.calls).toEqual([[51, true]]);

            tokenValid = false;
            rerender(
                <RotaryKnob
                    value={50}
                    onChange={onChange}
                    onGestureCancel={onGestureCancel}
                    min={0}
                    max={100}
                    step={1}
                    gestureAuthority={authority}
                    title="invalidated"
                />
            );
            expect(onGestureCancel).toHaveBeenCalledOnce();

            tokenValid = true;
            fireEvent.keyDown(root, { key: 'ArrowUp' });
            fireEvent.keyUp(root, { key: 'ArrowUp' });
            expect(onChange.mock.calls).toEqual([
                [51, true],
                [51, true],
                [51, false],
            ]);
        });

        it('does not acquire gestureAuthority when already at a bound', () => {
            const authority = createProtocolAuthority();
            const acquireSpy = vi.spyOn(authority, 'acquire');
            const onChange = vi.fn();
            const { container } = render(
                <RotaryKnob value={100} onChange={onChange} min={0} max={100} step={1} gestureAuthority={authority} />
            );
            const root = getRoot(container);

            fireEvent.keyDown(root, { key: 'ArrowUp' });
            fireEvent.keyUp(root, { key: 'ArrowUp' });

            expect(acquireSpy).not.toHaveBeenCalled();
            expect(onChange).not.toHaveBeenCalled();
        });

        it.each([
            ['double-click', (root: HTMLElement) => fireEvent.doubleClick(root)],
            [
                'alt-click',
                (root: HTMLElement) =>
                    fireEvent.pointerDown(root, { button: 0, pointerId: 1, clientY: 100, altKey: true }),
            ],
        ])('resets to default on %s after a keyboard step from default before re-render', (_label, reset) => {
            const onChange = vi.fn();
            const { container } = render(
                <RotaryKnob value={50} defaultValue={50} onChange={onChange} min={0} max={100} step={1} />
            );
            const root = getRoot(container);

            fireEvent.keyDown(root, { key: 'ArrowUp' });
            reset(root);

            expect(onChange.mock.calls).toEqual([
                [51, true],
                [51, false],
                [50, false],
            ]);

            onChange.mockClear();
            fireEvent.keyDown(root, { key: 'ArrowDown' });
            fireEvent.keyUp(root, { key: 'ArrowDown' });
            expect(onChange.mock.calls).toEqual([
                [49, true],
                [49, false],
            ]);
        });

        it('starts a pointer drag from the settled keyboard value when started before a re-render', () => {
            const onChange = vi.fn();
            const { container } = render(<RotaryKnob value={50} onChange={onChange} min={0} max={100} step={10} />);
            const root = getRoot(container);

            fireEvent.keyDown(root, { key: 'ArrowUp' });
            fireEvent.pointerDown(root, { button: 0, pointerId: 1, clientY: 100 });
            fireEvent.pointerMove(root, { pointerId: 1, clientY: 85 });
            fireEvent.pointerUp(root, { pointerId: 1 });

            expect(onChange.mock.calls).toEqual([
                [60, true],
                [60, false],
                [70, true],
                [70, false],
            ]);
        });
    });

    describe('motorized driven automation', () => {
        it('rotates the pointer via transform, lights the driven arc, marks the set value, and clears on null', () => {
            const drivenRef = createRef<DrivenValueHandle>();
            const { container } = render(
                <RotaryKnob value={0} onChange={vi.fn()} min={-50} max={50} bipolar drivenValueRef={drivenRef} />
            );
            const root = getRoot(container);
            const well = container.querySelector<HTMLElement>('[data-knob-well]')!;
            const pointer = container.querySelector<HTMLElement>('[data-role="knob-pointer"]')!;
            const baseMark = container.querySelector<HTMLElement>('[data-role="knob-base-mark"]')!;

            expect(pointer.style.getPropertyValue('--knob-driven-transform')).toBe('');
            expect(well.style.getPropertyValue('--knob-driven-arc')).toBe('');
            expect(baseMark).not.toBeVisible();

            drivenRef.current?.show(25);

            expect(pointer.style.getPropertyValue('--knob-driven-transform')).toBe('rotate(67.5deg)');
            expect(well.style.getPropertyValue('--knob-driven-arc')).toContain('202.5deg');
            expect(baseMark).toBeVisible();
            expect(baseMark.style.transform).toBe('rotate(0deg)');
            expect(root).toHaveAttribute('aria-valuenow', '0');

            drivenRef.current?.show(null);

            expect(pointer.style.getPropertyValue('--knob-driven-transform')).toBe('');
            expect(well.style.getPropertyValue('--knob-driven-arc')).toBe('');
            expect(baseMark).not.toBeVisible();
        });

        it('starts drags from the live driven value, clears driven overrides while dragging, and springs back on release', () => {
            const drivenRef = createRef<DrivenValueHandle>();
            const onChange = vi.fn();
            const { container } = render(
                <RotaryKnob
                    value={0}
                    onChange={onChange}
                    min={-50}
                    max={50}
                    step={1}
                    bipolar
                    drivenValueRef={drivenRef}
                />
            );
            const root = getRoot(container);
            const well = container.querySelector<HTMLElement>('[data-knob-well]')!;
            const pointer = container.querySelector<HTMLElement>('[data-role="knob-pointer"]')!;
            const baseMark = container.querySelector<HTMLElement>('[data-role="knob-base-mark"]')!;

            drivenRef.current?.show(25);

            fireEvent.pointerDown(root, { button: 0, pointerId: 1, clientY: 100 });
            expect(pointer.style.getPropertyValue('--knob-driven-transform')).toBe('rotate(67.5deg)');

            // 15px upward sweep (10% of 150px) starts from live driven value 25 -> 35.
            fireEvent.pointerMove(root, { pointerId: 1, clientY: 85 });
            expect(onChange).toHaveBeenCalledWith(35, true);
            expect(pointer.style.getPropertyValue('--knob-driven-transform')).toBe('');
            expect(well.style.getPropertyValue('--knob-driven-arc')).toBe('');
            expect(baseMark).not.toBeVisible();

            fireEvent.pointerUp(root, { pointerId: 1 });
            expect(onChange).toHaveBeenLastCalledWith(35, false);
            expect(pointer.style.getPropertyValue('--knob-driven-transform')).toBe('rotate(67.5deg)');
            expect(well.style.getPropertyValue('--knob-driven-arc')).toContain('202.5deg');
            expect(baseMark).toBeVisible();
        });

        it('keeps driven overrides cleared across pointer takeover mid-key-hold until pointerUp', () => {
            const drivenRef = createRef<DrivenValueHandle>();
            const onChange = vi.fn();
            const { container } = render(
                <RotaryKnob
                    value={0}
                    onChange={onChange}
                    min={-50}
                    max={50}
                    step={1}
                    bipolar
                    drivenValueRef={drivenRef}
                />
            );
            const root = getRoot(container);
            const well = container.querySelector<HTMLElement>('[data-knob-well]')!;
            const pointer = container.querySelector<HTMLElement>('[data-role="knob-pointer"]')!;
            const baseMark = container.querySelector<HTMLElement>('[data-role="knob-base-mark"]')!;

            drivenRef.current?.show(25);
            fireEvent.keyDown(root, { key: 'ArrowUp' });
            expect(onChange).toHaveBeenCalledWith(1, true);
            expect(pointer.style.getPropertyValue('--knob-driven-transform')).toBe('');
            expect(well.style.getPropertyValue('--knob-driven-arc')).toBe('');
            expect(baseMark).not.toBeVisible();

            fireEvent.pointerDown(root, { button: 0, pointerId: 1, clientY: 100 });
            expect(onChange).toHaveBeenLastCalledWith(1, false);
            expect(pointer.style.getPropertyValue('--knob-driven-transform')).toBe('');
            expect(well.style.getPropertyValue('--knob-driven-arc')).toBe('');
            expect(baseMark).not.toBeVisible();

            fireEvent.pointerUp(root, { pointerId: 1 });
            expect(pointer.style.getPropertyValue('--knob-driven-transform')).toBe('rotate(67.5deg)');
            expect(well.style.getPropertyValue('--knob-driven-arc')).toContain('202.5deg');
            expect(baseMark).toBeVisible();
        });

        it('ignores bare click and sub-step jitter on an off-grid driven value', () => {
            const drivenRef = createRef<DrivenValueHandle>();
            const onChange = vi.fn();
            const { container } = render(
                <RotaryKnob
                    value={0}
                    onChange={onChange}
                    min={-50}
                    max={50}
                    step={0.5}
                    bipolar
                    drivenValueRef={drivenRef}
                />
            );
            const root = getRoot(container);
            const well = container.querySelector<HTMLElement>('[data-knob-well]')!;
            const pointer = container.querySelector<HTMLElement>('[data-role="knob-pointer"]')!;
            const baseMark = container.querySelector<HTMLElement>('[data-role="knob-base-mark"]')!;

            drivenRef.current?.show(17.15);
            const initialTransform = pointer.style.getPropertyValue('--knob-driven-transform');
            const initialArc = well.style.getPropertyValue('--knob-driven-arc');

            fireEvent.pointerDown(root, { button: 0, pointerId: 1, clientY: 100 });
            fireEvent.pointerUp(root, { pointerId: 1 });

            expect(onChange).not.toHaveBeenCalled();
            expect(pointer.style.getPropertyValue('--knob-driven-transform')).toBe(initialTransform);
            expect(well.style.getPropertyValue('--knob-driven-arc')).toBe(initialArc);
            expect(baseMark).toBeVisible();

            fireEvent.pointerDown(root, { button: 0, pointerId: 2, clientY: 100 });
            fireEvent.pointerMove(root, { pointerId: 2, clientY: 100 });
            fireEvent.pointerMove(root, { pointerId: 2, clientY: 99.8 });

            expect(onChange).not.toHaveBeenCalled();
            expect(pointer.style.getPropertyValue('--knob-driven-transform')).toBe(initialTransform);
            expect(well.style.getPropertyValue('--knob-driven-arc')).toBe(initialArc);
            expect(baseMark).toBeVisible();

            fireEvent.pointerUp(root, { pointerId: 2 });
            expect(onChange).not.toHaveBeenCalled();
            expect(pointer.style.getPropertyValue('--knob-driven-transform')).toBe(initialTransform);
            expect(well.style.getPropertyValue('--knob-driven-arc')).toBe(initialArc);
            expect(baseMark).toBeVisible();
        });
    });
});
