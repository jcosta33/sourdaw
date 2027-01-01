import { act, render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, onTestFinished, vi } from 'vitest';

import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import { ValueField } from '../ValueField';

describe('ValueField', () => {
    it('should display rounded value and unit', () => {
        render(<ValueField value={3.456} onChange={vi.fn()} unit="%" />);
        expect(screen.getByText('3.46%')).toBeInTheDocument();
    });

    it('keeps its compact size unless asked for the panel size', () => {
        render(<ValueField value={1} onChange={vi.fn()} ariaLabel="Compact" />);
        const field = screen.getByRole('spinbutton', { name: 'Compact' });

        expect(field).toHaveClass('px-[7px]', 'py-[3px]', 'text-[11px]', 'leading-[15px]', 'rounded-sm');
        expect(field).not.toHaveClass('h-7');
    });

    it('draws the panel size 28px high with the text size of the panel menu', () => {
        render(<ValueField value={1} onChange={vi.fn()} ariaLabel="Panel" size="panel" />);
        const field = screen.getByRole('spinbutton', { name: 'Panel' });

        expect(field).toHaveClass('h-7', 'px-1.5', 'text-xs', 'leading-[1.3]', 'rounded-sm');
        expect(field).not.toHaveClass('py-[3px]');
        expect(field).not.toHaveClass('px-[7px]');
        expect(field).not.toHaveClass('text-[11px]');
    });

    it.each(['sm', 'panel'] as const)(
        'draws a forced-colours edge and its focus outline at both sizes (%s)',
        (size) => {
            render(<ValueField value={1} onChange={vi.fn()} ariaLabel="Field" size={size} />);
            const field = screen.getByRole('spinbutton', { name: 'Field' });

            expect(field).toHaveClass(...FORCED_EDGE_CLASS_NAME.split(' '));
            // Either of these outranks or competes with the edge's own focus outline.
            // One at a time: `not.toHaveClass(a, b)` only fails when both are there.
            expect(field).not.toHaveClass('focus-visible:outline-none');
            expect(field).not.toHaveClass('focus-visible:outline-hidden');
            expect(field).not.toHaveClass('focus-visible:daw-forced-focus');
        }
    );

    describe('a release-committed drag that is heard on the way', () => {
        function startDrag(value = 40) {
            const onChange = vi.fn();
            const onPreview = vi.fn();
            const onPreviewCancel = vi.fn();
            const amountField = (props: { readOnly?: boolean; dragBasis?: string }) => (
                <ValueField
                    value={value}
                    min={1}
                    max={100}
                    commitMode="release"
                    onChange={onChange}
                    onPreview={onPreview}
                    onPreviewCancel={onPreviewCancel}
                    ariaLabel="Amount"
                    {...props}
                />
            );
            const view = render(amountField({ dragBasis: 'saved' }));
            const field = screen.getByRole('spinbutton', { name: 'Amount' });
            fireEvent.pointerDown(field, { button: 0, pointerId: 1, clientY: 100 });
            fireEvent.pointerMove(field, { pointerId: 1, clientY: 90 });
            return { ...view, amountField, field, onChange, onPreview, onPreviewCancel };
        }

        it('previews each new value and writes once on release', () => {
            const { field, onChange, onPreview, onPreviewCancel, unmount } = startDrag();
            fireEvent.pointerMove(field, { pointerId: 1, clientY: 90 });
            fireEvent.pointerMove(field, { pointerId: 1, clientY: 80 });

            expect(onPreview.mock.calls).toEqual([[45], [50]]);
            expect(onChange).not.toHaveBeenCalled();

            fireEvent.pointerUp(field, { pointerId: 1 });
            fireEvent.lostPointerCapture(field, { pointerId: 1 });

            expect(onChange.mock.calls).toEqual([[50]]);
            expect(onPreview.mock.calls).toEqual([[45], [50]]);
            unmount();
            expect(onPreviewCancel).not.toHaveBeenCalled();
        });

        it.each<[string, (field: HTMLElement) => void]>([
            ['the pointer is cancelled', (field) => fireEvent.pointerCancel(field, { pointerId: 1 })],
            ['capture is lost', (field) => fireEvent.lostPointerCapture(field, { pointerId: 1 })],
            ['the window loses focus', () => fireEvent.blur(window)],
        ])('cancels the preview once, and writes nothing, when %s', (_interruption, interrupt) => {
            const { field, onChange, onPreview, onPreviewCancel, unmount } = startDrag();

            interrupt(field);
            fireEvent.pointerMove(field, { pointerId: 1, clientY: 70 });
            fireEvent.pointerUp(field, { pointerId: 1 });
            unmount();

            expect(onPreviewCancel.mock.calls).toEqual([[]]);
            expect(onPreview.mock.calls).toEqual([[45]]);
            expect(onChange).not.toHaveBeenCalled();
        });

        it.each<[string, { readOnly?: boolean; dragBasis?: string }]>([
            ['it turns read-only', { readOnly: true, dragBasis: 'saved' }],
            ['the state it is worked from is rewritten', { dragBasis: 'undone' }],
        ])('cancels the preview, and ends the drag, when %s', (_change, props) => {
            const { amountField, field, onChange, onPreview, onPreviewCancel, rerender } = startDrag();

            rerender(amountField(props));

            expect(onPreviewCancel.mock.calls).toEqual([[]]);
            fireEvent.pointerMove(field, { pointerId: 1, clientY: 70 });
            fireEvent.pointerUp(field, { pointerId: 1 });
            expect(onPreview.mock.calls).toEqual([[45]]);
            expect(onChange).not.toHaveBeenCalled();
        });

        it('cancels the preview when the field is taken off the page', () => {
            const { onChange, onPreviewCancel, unmount } = startDrag();

            unmount();

            expect(onPreviewCancel.mock.calls).toEqual([[]]);
            expect(onChange).not.toHaveBeenCalled();
        });

        it('takes no vertical distance as the unrounded start, and writes nothing there', () => {
            const { field, onChange, onPreview, onPreviewCancel } = startDrag(37.4);

            fireEvent.pointerMove(field, { pointerId: 1, clientY: 100 });
            fireEvent.pointerUp(field, { pointerId: 1 });

            expect(onPreview.mock.calls).toEqual([[42], [37.4]]);
            expect(onPreviewCancel.mock.calls).toEqual([[]]);
            expect(onChange).not.toHaveBeenCalled();
        });

        it('cancels nothing when the drag never previewed', () => {
            const onPreviewCancel = vi.fn();
            const { unmount } = render(
                <ValueField
                    value={37.4}
                    commitMode="release"
                    onChange={vi.fn()}
                    onPreviewCancel={onPreviewCancel}
                    ariaLabel="Still"
                />
            );
            const field = screen.getByRole('spinbutton', { name: 'Still' });

            fireEvent.pointerDown(field, { button: 0, pointerId: 1, clientY: 100 });
            fireEvent.pointerMove(field, { pointerId: 1, clientY: 100 });
            fireEvent.pointerCancel(field, { pointerId: 1 });
            unmount();

            expect(onPreviewCancel).not.toHaveBeenCalled();
        });
    });

    it('should call onReset on double click', () => {
        const onReset = vi.fn();
        render(<ValueField value={5} onChange={vi.fn()} onReset={onReset} />);
        fireEvent.doubleClick(screen.getByText('5'));
        expect(onReset).toHaveBeenCalledTimes(1);
    });

    it('should call onChange during pointer drag after pointer down', () => {
        const onChange = vi.fn();
        render(<ValueField value={0} onChange={onChange} min={-10} max={10} step={1} />);
        const field = screen.getByText('0');
        fireEvent.pointerDown(field, { button: 0, pointerId: 1, clientY: 100, shiftKey: false });
        fireEvent.pointerMove(field, { pointerId: 1, clientY: 80, shiftKey: false });
        expect(onChange).toHaveBeenCalled();
    });

    it('should use fine step when shift is held during drag', () => {
        const onChange = vi.fn();
        render(<ValueField value={0} onChange={onChange} min={-10} max={10} step={1} fineStep={0.1} />);
        const field = screen.getByText('0');
        fireEvent.pointerDown(field, { button: 0, pointerId: 2, clientY: 100 });
        fireEvent.pointerMove(field, { pointerId: 2, clientY: 90, shiftKey: true });
        expect(onChange).toHaveBeenCalled();
    });

    it('should ignore pointer move before pointer down', () => {
        const onChange = vi.fn();
        render(<ValueField value={0} onChange={onChange} />);
        const field = screen.getByText('0');
        fireEvent.pointerMove(field, { pointerId: 9, clientY: 50 });
        expect(onChange).not.toHaveBeenCalled();
    });

    it('should ignore non-left pointer down', () => {
        const onChange = vi.fn();
        render(<ValueField value={0} onChange={onChange} />);
        const field = screen.getByText('0');
        fireEvent.pointerDown(field, { button: 1, pointerId: 3 });
        fireEvent.pointerMove(field, { pointerId: 3, clientY: 10 });
        expect(onChange).not.toHaveBeenCalled();
    });

    it('should render label when provided', () => {
        render(<ValueField value={1} onChange={vi.fn()} label="Amount" />);
        expect(screen.getByText('Amount')).toBeInTheDocument();
    });

    it('should not call onReset when double click without onReset', () => {
        const onChange = vi.fn();
        render(<ValueField value={5} onChange={onChange} />);
        fireEvent.doubleClick(screen.getByText('5'));
        expect(onChange).not.toHaveBeenCalled();
    });

    it('should not scrub or reset when read-only', () => {
        const onChange = vi.fn();
        const onReset = vi.fn();
        render(<ValueField value={0} onChange={onChange} onReset={onReset} readOnly min={-10} max={10} step={1} />);
        const field = screen.getByText('0');

        fireEvent.pointerDown(field, { button: 0, pointerId: 11, clientY: 100 });
        fireEvent.pointerMove(field, { pointerId: 11, clientY: 60 });
        fireEvent.doubleClick(field);

        expect(onChange).not.toHaveBeenCalled();
        expect(onReset).not.toHaveBeenCalled();
        expect(screen.getByText('0')).toBeInTheDocument();
    });

    it('should expose the readout as a widget so its name, value and read-only state map to ARIA', () => {
        // `aria-readonly` and `aria-label` on a role-less div have no ARIA
        // mapping and are dropped outright: the lock survived only as dim text
        // and a `cursor-default`, i.e. for sighted mouse users.
        render(<ValueField value={90} onChange={vi.fn()} ariaLabel="Tempo BPM" min={20} max={999} unit=" BPM" />);
        const field = screen.getByRole('spinbutton', { name: 'Tempo BPM' });

        expect(field).toHaveAttribute('aria-valuenow', '90');
        expect(field).toHaveAttribute('aria-valuemin', '20');
        expect(field).toHaveAttribute('aria-valuemax', '999');
        expect(field).toHaveAttribute('aria-valuetext', '90 BPM');
        expect(field).toHaveAttribute('aria-readonly', 'false');
    });

    it('should mark the widget read-only when it is, rather than only dimming it', () => {
        render(<ValueField value={90} onChange={vi.fn()} ariaLabel="Tempo BPM" readOnly />);

        expect(screen.getByRole('spinbutton', { name: 'Tempo BPM' })).toHaveAttribute('aria-readonly', 'true');
    });

    it('should adjust by keyboard, since the field was unreachable without a pointer', () => {
        const onChange = vi.fn();
        render(
            <ValueField value={5} onChange={onChange} ariaLabel="Amount" min={0} max={10} step={1} fineStep={0.1} />
        );
        const field = screen.getByRole('spinbutton', { name: 'Amount' });

        expect(field).toHaveAttribute('tabindex', '0');

        fireEvent.keyDown(field, { key: 'ArrowUp' });
        expect(onChange).toHaveBeenLastCalledWith(6);

        fireEvent.keyDown(field, { key: 'ArrowDown' });
        expect(onChange).toHaveBeenLastCalledWith(4);

        fireEvent.keyDown(field, { key: 'ArrowUp', shiftKey: true });
        expect(onChange).toHaveBeenLastCalledWith(5.1);

        fireEvent.keyDown(field, { key: 'Home' });
        expect(onChange).toHaveBeenLastCalledWith(0);

        fireEvent.keyDown(field, { key: 'End' });
        expect(onChange).toHaveBeenLastCalledWith(10);
    });

    it.each(['metaKey', 'ctrlKey', 'altKey'])('leaves the adjustment keys to the app while %s is held', (modifier) => {
        const onChange = vi.fn();
        render(<ValueField value={5} onChange={onChange} ariaLabel="Amount" min={0} max={10} step={1} />);
        const field = screen.getByRole('spinbutton', { name: 'Amount' });

        for (const key of ['ArrowUp', 'ArrowDown', 'Home', 'End']) {
            expect(fireEvent.keyDown(field, { key, [modifier]: true }), key).toBe(true);
        }
        expect(onChange).not.toHaveBeenCalled();
    });

    it('should ignore keyboard adjustment when read-only', () => {
        const onChange = vi.fn();
        render(<ValueField value={5} onChange={onChange} ariaLabel="Amount" min={0} max={10} step={1} readOnly />);

        fireEvent.keyDown(screen.getByRole('spinbutton', { name: 'Amount' }), { key: 'ArrowUp' });

        expect(onChange).not.toHaveBeenCalled();
    });

    it('should keep an adjustment key it owns even when read-only, rather than handing it to the page', () => {
        // The `readOnly` guard used to return before `preventDefault`, so a
        // locked field forfeited its own keys: a keyboard user stepping the
        // tempo crossed into a ramp and the next arrow scrolled the workspace
        // instead. Measured `locked ArrowUp -> writes: 0 defaultPrevented:
        // false`. The pointer path aborts deliberately and hands capture back;
        // the keyboard path was dropping the key three lines away.
        const onChange = vi.fn();
        render(<ValueField value={5} onChange={onChange} ariaLabel="Amount" min={0} max={10} step={1} readOnly />);
        const field = screen.getByRole('spinbutton', { name: 'Amount' });

        const arrowUp = fireEvent.keyDown(field, { key: 'ArrowUp', cancelable: true });

        // `fireEvent` returns false once the event was cancelled.
        expect(arrowUp).toBe(false);
        expect(onChange).not.toHaveBeenCalled();
    });

    it('should keep an adjustment key it owns while a drag is in flight', () => {
        const onChange = vi.fn();
        render(<ValueField value={5} onChange={onChange} ariaLabel="Amount" min={0} max={10} step={1} />);
        const field = screen.getByRole('spinbutton', { name: 'Amount' });
        fireEvent.pointerDown(field, { button: 0, pointerId: 81, clientY: 100 });

        const arrowUp = fireEvent.keyDown(field, { key: 'ArrowUp', cancelable: true });

        expect(arrowUp).toBe(false);
        expect(onChange).not.toHaveBeenCalled();
    });

    it('should describe the widget from the reason its owner renders, not leave it detached', () => {
        // A lock reason rendered beside the control and referenced by nothing is
        // invisible to assistive tech. `RotaryKnob` puts `title` on the root for
        // the same reason: the control and the reason it is inert have to be the
        // same node, so a caller cannot ship one without the other.
        render(
            <>
                <span id="lock-reason-1">The playhead is inside a tempo ramp.</span>
                <ValueField
                    value={90}
                    onChange={vi.fn()}
                    ariaLabel="Tempo BPM"
                    readOnly
                    ariaDescribedBy="lock-reason-1"
                />
            </>
        );

        expect(screen.getByRole('spinbutton', { name: 'Tempo BPM' })).toHaveAccessibleDescription(
            'The playhead is inside a tempo ramp.'
        );
    });

    it('should leave the description off entirely when its owner has no reason to give', () => {
        render(<ValueField value={90} onChange={vi.fn()} ariaLabel="Tempo BPM" />);

        expect(screen.getByRole('spinbutton', { name: 'Tempo BPM' })).not.toHaveAttribute('aria-describedby');
    });

    it('should leave unrelated keys to the page instead of swallowing them', () => {
        const onChange = vi.fn();
        render(<ValueField value={5} onChange={onChange} ariaLabel="Amount" min={0} max={10} step={1} />);

        fireEvent.keyDown(screen.getByRole('spinbutton', { name: 'Amount' }), { key: 'Enter' });

        expect(onChange).not.toHaveBeenCalled();
    });

    it('should report once on release in release mode, not on every move', () => {
        const onChange = vi.fn();
        render(
            <ValueField value={0} onChange={onChange} commitMode="release" min={-100} max={100} step={1} unit="u" />
        );
        const field = screen.getByText('0u');

        fireEvent.pointerDown(field, { button: 0, pointerId: 12, clientY: 100 });
        fireEvent.pointerMove(field, { pointerId: 12, clientY: 90 });
        fireEvent.pointerMove(field, { pointerId: 12, clientY: 80 });
        // Mid-drag the field shows the scrubbed value locally, having reported
        // nothing: one undoable command per pointer move is not a history.
        expect(onChange).not.toHaveBeenCalled();
        expect(screen.getByText('10u')).toBeInTheDocument();

        fireEvent.pointerUp(field, { pointerId: 12 });

        expect(onChange).toHaveBeenCalledTimes(1);
        expect(onChange).toHaveBeenCalledWith(10);
    });

    it('should report nothing on release in release mode when the pointer never moved', () => {
        const onChange = vi.fn();
        render(<ValueField value={4} onChange={onChange} commitMode="release" />);
        const field = screen.getByText('4');

        fireEvent.pointerDown(field, { button: 0, pointerId: 13, clientY: 100 });
        fireEvent.pointerUp(field, { pointerId: 13 });

        expect(onChange).not.toHaveBeenCalled();
    });

    it('should end drag on pointer up', () => {
        const onChange = vi.fn();
        render(<ValueField value={0} onChange={onChange} min={-10} max={10} />);
        const field = screen.getByText('0');
        fireEvent.pointerDown(field, { button: 0, pointerId: 4, clientY: 100 });
        fireEvent.pointerMove(field, { pointerId: 4, clientY: 90 });
        fireEvent.pointerUp(field, { pointerId: 4 });
        onChange.mockClear();
        fireEvent.pointerMove(field, { pointerId: 4, clientY: 80 });
        expect(onChange).not.toHaveBeenCalled();
    });

    /**
     * A drag belongs to one pointer. These cover the id bookkeeping: which
     * pointer may scrub, which pointer may end the scrub, and which id is
     * handed back to the browser.
     *
     * They assert the *call sites*, not the effect: `src/setupTests.ts` stubs
     * both capture methods as no-ops and jsdom implements no capture semantics,
     * so nothing here proves that pointer events are actually retargeted.
     */
    describe('pointer capture call sites', () => {
        /**
         * Replaces `src/setupTests.ts`'s no-op capture stubs for this block, and
         * unlike them it can fail — but only where the platform actually fails.
         *
         * `releasePointerCapture` throws `NotFoundError` when the id matches no
         * *active pointer*; when the element merely holds no capture for an
         * active id, the algorithm terminates silently. Measured in Chromium via
         * Playwright: a right-click `pointerup` on an element that never captured
         * releases cleanly, a touch `pointerup` reports `hasCapture=true` from
         * implicit capture and releases cleanly, and only an id never seen as a
         * pointer at all throws. So the spy tracks *active* ids, not captured
         * ones — modelling it the other way invents an exception the platform
         * does not raise.
         */
        const renderWithCaptureSpy = (readOnly = false): { field: HTMLElement; calls: string[] } => {
            render(<ValueField value={0} onChange={vi.fn()} min={-10} max={10} readOnly={readOnly} />);
            const field = screen.getByRole('spinbutton');
            const calls: string[] = [];
            // Any id delivering a pointer event is, at that moment, an active
            // pointer. Registered at the target, so it lands before React's
            // delegated handler at the root container runs.
            const activePointers = new Set<number>();
            for (const type of ['pointerdown', 'pointermove', 'pointerup']) {
                field.addEventListener(type, (event: Event): void => {
                    activePointers.add((event as globalThis.PointerEvent).pointerId);
                });
            }
            // ...and stops being one once it has lifted. Retiring on `document` in
            // the bubble phase puts this after React's handler, so the component
            // still sees an active pointer during its own `pointerup`, while a
            // *later* release of that id — from a finalizer running outside any
            // pointer event — throws, exactly as the platform does.
            const retireActive = (event: Event): void => {
                activePointers.delete((event as globalThis.PointerEvent).pointerId);
            };
            document.addEventListener('pointerup', retireActive);
            onTestFinished(() => {
                document.removeEventListener('pointerup', retireActive);
            });
            Object.defineProperty(field, 'setPointerCapture', {
                configurable: true,
                value: (pointerId: number): void => {
                    calls.push(`set:${pointerId}`);
                },
            });
            Object.defineProperty(field, 'releasePointerCapture', {
                configurable: true,
                value: (pointerId: number): void => {
                    if (!activePointers.has(pointerId)) {
                        throw new DOMException(`No active pointer with id ${pointerId}`, 'NotFoundError');
                    }
                    calls.push(`release:${pointerId}`);
                },
            });
            return { field, calls };
        };

        it('should take capture on pointer down and give it back on pointer up', () => {
            const { field, calls } = renderWithCaptureSpy();
            fireEvent.pointerDown(field, { button: 0, pointerId: 21, clientY: 100 });
            expect(calls).toEqual(['set:21']);
            fireEvent.pointerUp(field, { pointerId: 21 });
            // Skipping a release must not become "never release": that leaks the
            // capture and leaves later pointer events retargeted to this field.
            expect(calls).toEqual(['set:21', 'release:21']);
        });

        it('should take no capture when the field is read-only', () => {
            const { field, calls } = renderWithCaptureSpy(true);
            fireEvent.pointerDown(field, { button: 0, pointerId: 22, clientY: 100 });
            expect(calls).toEqual([]);
        });

        it('should take no capture when the press is not the primary button', () => {
            const { field, calls } = renderWithCaptureSpy();
            fireEvent.pointerDown(field, { button: 2, pointerId: 23, clientY: 100 });
            expect(calls).toEqual([]);
        });

        it('should not ask to release a capture it never took, on a read-only press', () => {
            const { field, calls } = renderWithCaptureSpy(true);

            fireEvent.pointerDown(field, { button: 0, pointerId: 24, clientY: 100 });
            fireEvent.pointerUp(field, { pointerId: 24 });

            expect(calls).toEqual([]);
        });

        it('should not ask to release a capture it never took, on a right-click', () => {
            const { field, calls } = renderWithCaptureSpy();

            fireEvent.pointerDown(field, { button: 2, pointerId: 25, clientY: 100 });
            fireEvent.pointerUp(field, { pointerId: 25 });

            expect(calls).toEqual([]);
        });

        it('should release the pointer it captured, not the one that happened to lift', () => {
            const { field, calls } = renderWithCaptureSpy();

            fireEvent.pointerDown(field, { button: 0, pointerId: 26, clientY: 100 });
            // A real second finger: `button === 0`, `isPrimary === false`. Pressing
            // it with `button: 2` would be a right-click, which never gets past
            // `handlePointerDown`'s button check and so never tests anything.
            fireEvent.pointerDown(field, { button: 0, isPrimary: false, pointerId: 27, clientY: 100 });
            fireEvent.pointerUp(field, { pointerId: 27 });
            expect(calls).toEqual(['set:26']);

            fireEvent.pointerUp(field, { pointerId: 26 });
            expect(calls).toEqual(['set:26', 'release:26']);
        });
    });

    describe('a drag belongs to the pointer that started it', () => {
        it('should keep scrubbing after a second pointer lifts', () => {
            const onChange = vi.fn();
            render(<ValueField value={0} onChange={onChange} min={-100} max={100} step={1} />);
            const field = screen.getByRole('spinbutton');

            fireEvent.pointerDown(field, { button: 0, pointerId: 31, clientY: 100 });
            // A second finger touches down and lifts mid-drag. It never owned the
            // drag, so it must not end it. `button: 0` + `isPrimary: false` is what
            // a real second touch reports.
            fireEvent.pointerDown(field, { button: 0, isPrimary: false, pointerId: 32, clientY: 100 });
            fireEvent.pointerUp(field, { pointerId: 32 });

            fireEvent.pointerMove(field, { pointerId: 31, clientY: 80 });

            expect(onChange).toHaveBeenCalledTimes(1);
            expect(onChange).toHaveBeenLastCalledWith(10);
        });

        it('should ignore movement from a pointer that does not own the drag', () => {
            const onChange = vi.fn();
            render(<ValueField value={0} onChange={onChange} min={-100} max={100} step={1} />);
            const field = screen.getByRole('spinbutton');

            fireEvent.pointerDown(field, { button: 0, pointerId: 33, clientY: 100 });
            fireEvent.pointerMove(field, { pointerId: 34, clientY: 20 });

            expect(onChange).not.toHaveBeenCalled();

            fireEvent.pointerMove(field, { pointerId: 33, clientY: 90 });
            expect(onChange).toHaveBeenCalledTimes(1);
            expect(onChange).toHaveBeenLastCalledWith(5);
        });

        it('should commit once on release in release mode, ignoring a foreign pointer up', () => {
            const onChange = vi.fn();
            render(<ValueField value={0} onChange={onChange} commitMode="release" min={-100} max={100} step={1} />);
            const field = screen.getByRole('spinbutton');

            fireEvent.pointerDown(field, { button: 0, pointerId: 35, clientY: 100 });
            fireEvent.pointerMove(field, { pointerId: 35, clientY: 80 });
            // The stray finger presses *and* lifts — its down must not seize the
            // drag, and its up must not commit the value the owner is still holding.
            fireEvent.pointerDown(field, { button: 0, isPrimary: false, pointerId: 36, clientY: 100 });
            fireEvent.pointerUp(field, { pointerId: 36 });

            expect(onChange).not.toHaveBeenCalled();

            fireEvent.pointerUp(field, { pointerId: 35 });

            expect(onChange).toHaveBeenCalledTimes(1);
            expect(onChange).toHaveBeenCalledWith(10);
        });
    });

    /**
     * The "already owned" guard in `handlePointerDown` and this finalizer are one
     * change. Before the guard, an interrupted drag recovered by accident: the next
     * `pointerdown` re-seized the ref no matter what. With the guard and no
     * finalizer, one `pointercancel` strands the ref and the field never responds
     * to a pointer again.
     */
    describe('recovery from an interrupted drag', () => {
        const startDrag = (field: HTMLElement, pointerId: number): void => {
            fireEvent.pointerDown(field, { button: 0, pointerId, clientY: 100 });
        };

        it('should accept a new drag after the gesture is cancelled', () => {
            const onChange = vi.fn();
            render(<ValueField value={0} onChange={onChange} min={-100} max={100} step={1} />);
            const field = screen.getByRole('spinbutton');

            startDrag(field, 41);
            fireEvent.pointerCancel(field, { pointerId: 41 });

            startDrag(field, 42);
            fireEvent.pointerMove(field, { pointerId: 42, clientY: 90 });

            expect(onChange).toHaveBeenCalledTimes(1);
            expect(onChange).toHaveBeenLastCalledWith(5);
        });

        it('should accept a new drag after the window loses focus mid-drag', () => {
            const onChange = vi.fn();
            render(<ValueField value={0} onChange={onChange} min={-100} max={100} step={1} />);
            const field = screen.getByRole('spinbutton');

            startDrag(field, 43);
            fireEvent.blur(window);

            startDrag(field, 44);
            fireEvent.pointerMove(field, { pointerId: 44, clientY: 90 });

            expect(onChange).toHaveBeenCalledTimes(1);
            expect(onChange).toHaveBeenLastCalledWith(5);
        });

        it('should not end the drag when a pointer it does not own is cancelled', () => {
            // Measured in Chromium: a second touch the ownership guard ignored still
            // receives implicit capture, and still fires `pointercancel` /
            // `lostpointercapture` at this element. Routing those to the finalizer
            // without an id check would let the intruder abort the owner's drag.
            const onChange = vi.fn();
            render(<ValueField value={0} onChange={onChange} min={-100} max={100} step={1} />);
            const field = screen.getByRole('spinbutton');

            startDrag(field, 46);
            fireEvent.pointerDown(field, { button: 0, isPrimary: false, pointerId: 47, clientY: 100 });
            fireEvent.pointerCancel(field, { pointerId: 47 });
            fireEvent.lostPointerCapture(field, { pointerId: 47 });

            fireEvent.pointerMove(field, { pointerId: 46, clientY: 90 });

            expect(onChange).toHaveBeenCalledTimes(1);
            expect(onChange).toHaveBeenLastCalledWith(5);
        });

        it('should accept a new drag after the tab is hidden mid-drag', () => {
            const onChange = vi.fn();
            render(<ValueField value={0} onChange={onChange} commitMode="release" min={-100} max={100} step={1} />);
            const field = screen.getByRole('spinbutton');
            const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
            onTestFinished(() => {
                visibility.mockRestore();
            });

            startDrag(field, 48);
            fireEvent.pointerMove(field, { pointerId: 48, clientY: 80 });
            fireEvent(document, new Event('visibilitychange'));

            // The interrupted drag is aborted, not committed...
            expect(onChange).not.toHaveBeenCalled();
            expect(field).toHaveAttribute('aria-valuetext', '0');

            // ...and the field is not stranded: a new pointer can take it.
            startDrag(field, 49);
            fireEvent.pointerMove(field, { pointerId: 49, clientY: 90 });
            fireEvent.pointerUp(field, { pointerId: 49 });

            expect(onChange).toHaveBeenCalledTimes(1);
            expect(onChange).toHaveBeenCalledWith(5);
        });

        it('should keep dragging while the tab stays visible', () => {
            // The listener must key on `visibilityState`, not fire on every event:
            // a `visibilitychange` that reports "visible" must not abort a drag.
            const onChange = vi.fn();
            render(<ValueField value={0} onChange={onChange} min={-100} max={100} step={1} />);
            const field = screen.getByRole('spinbutton');

            startDrag(field, 50);
            fireEvent(document, new Event('visibilitychange'));
            fireEvent.pointerMove(field, { pointerId: 50, clientY: 90 });

            expect(onChange).toHaveBeenCalledTimes(1);
            expect(onChange).toHaveBeenLastCalledWith(5);
        });

        it('should discard the pending value when the gesture is cancelled, not commit it', () => {
            const onChange = vi.fn();
            render(<ValueField value={0} onChange={onChange} commitMode="release" min={-100} max={100} step={1} />);
            const field = screen.getByRole('spinbutton');

            startDrag(field, 45);
            fireEvent.pointerMove(field, { pointerId: 45, clientY: 80 });
            expect(field).toHaveAttribute('aria-valuetext', '10');

            fireEvent.pointerCancel(field, { pointerId: 45 });

            // An interrupted gesture is an abort. Committing here would write a
            // value the user never released on, as an undoable command.
            expect(onChange).not.toHaveBeenCalled();
            expect(field).toHaveAttribute('aria-valuetext', '0');
        });
    });

    describe('the finalizer hands back the capture it holds', () => {
        const renderWithCaptureSpy = (): { field: HTMLElement; calls: string[]; uncaught: string[] } => {
            render(<ValueField value={0} onChange={vi.fn()} min={-100} max={100} step={1} />);
            const field = screen.getByRole('spinbutton');
            const calls: string[] = [];
            const activePointers = new Set<number>();
            field.addEventListener('pointerdown', (event: Event): void => {
                activePointers.add((event as globalThis.PointerEvent).pointerId);
            });
            Object.defineProperty(field, 'setPointerCapture', {
                configurable: true,
                value: (pointerId: number): void => {
                    calls.push(`set:${pointerId}`);
                },
            });
            Object.defineProperty(field, 'releasePointerCapture', {
                configurable: true,
                value: (pointerId: number): void => {
                    if (!activePointers.has(pointerId)) {
                        throw new DOMException(`No active pointer with id ${pointerId}`, 'NotFoundError');
                    }
                    calls.push(`release:${pointerId}`);
                },
            });
            const retire = (event: Event): void => {
                activePointers.delete((event as globalThis.PointerEvent).pointerId);
            };
            document.addEventListener('pointerup', retire);
            const uncaught: string[] = [];
            const handleWindowError = (event: ErrorEvent): void => {
                uncaught.push(String(event.message));
            };
            window.addEventListener('error', handleWindowError);
            onTestFinished(() => {
                document.removeEventListener('pointerup', retire);
                window.removeEventListener('error', handleWindowError);
            });
            return { field, calls, uncaught };
        };

        it('should release the captured pointer when the gesture is cancelled', () => {
            const { field, calls } = renderWithCaptureSpy();

            fireEvent.pointerDown(field, { button: 0, pointerId: 51, clientY: 100 });
            fireEvent.pointerCancel(field, { pointerId: 51 });

            expect(calls).toEqual(['set:51', 'release:51']);
        });

        it('should survive finalizing a pointer that is no longer active', () => {
            // The pointer ended without this element seeing its `pointerup` —
            // capture was lost first, so the lift landed elsewhere. The window blur
            // that follows finalizes with an id the platform no longer knows, which
            // is the one case `releasePointerCapture` really does throw.
            const { field, calls, uncaught } = renderWithCaptureSpy();

            fireEvent.pointerDown(field, { button: 0, pointerId: 52, clientY: 100 });
            fireEvent.pointerUp(document, { pointerId: 52 });
            fireEvent.blur(window);

            expect(calls).toEqual(['set:52']);
            expect(uncaught).toEqual([]);

            // And the field is still usable afterwards.
            fireEvent.pointerDown(field, { button: 0, pointerId: 53, clientY: 100 });
            expect(calls).toEqual(['set:52', 'set:53']);
        });
    });

    /**
     * `readOnly` turning true under a finger that is already dragging. Reachable
     * in normal use: the playhead crossing into a tempo ramp during playback
     * locks the tempo field mid-gesture.
     *
     * `handlePointerDown` refuses to *start* a drag on a read-only field, but
     * before this the move and up handlers never re-read `readOnly`, so a drag
     * already in flight kept scrubbing and still committed on release. These
     * assert the abort — no write, readout reverted, capture handed back — not
     * merely a dropped commit, which would leave the readout moving under a
     * gesture that can no longer do anything.
     */
    describe('a drag interrupted by the field turning read-only', () => {
        it('should discard the pending value rather than commit it on release', () => {
            const onChange = vi.fn();
            const { rerender } = render(
                <ValueField value={0} onChange={onChange} commitMode="release" min={-100} max={100} step={1} />
            );
            const field = screen.getByRole('spinbutton');

            fireEvent.pointerDown(field, { button: 0, pointerId: 61, clientY: 100 });
            fireEvent.pointerMove(field, { pointerId: 61, clientY: 80 });
            expect(field).toHaveAttribute('aria-valuetext', '10');

            rerender(
                <ValueField value={0} onChange={onChange} commitMode="release" min={-100} max={100} step={1} readOnly />
            );

            // The readout snaps back to the real value: an aborted gesture must
            // not leave the field showing a number nothing holds.
            expect(field).toHaveAttribute('aria-valuetext', '0');

            fireEvent.pointerMove(field, { pointerId: 61, clientY: 60 });
            fireEvent.pointerUp(field, { pointerId: 61 });

            expect(onChange).not.toHaveBeenCalled();
            expect(field).toHaveAttribute('aria-valuetext', '0');
        });

        it('should stop reporting moves once the field is read-only', () => {
            const onChange = vi.fn();
            const { rerender } = render(<ValueField value={0} onChange={onChange} min={-100} max={100} step={1} />);
            const field = screen.getByRole('spinbutton');

            fireEvent.pointerDown(field, { button: 0, pointerId: 62, clientY: 100 });
            fireEvent.pointerMove(field, { pointerId: 62, clientY: 80 });
            expect(onChange).toHaveBeenCalledExactlyOnceWith(10);

            rerender(<ValueField value={0} onChange={onChange} min={-100} max={100} step={1} readOnly />);
            fireEvent.pointerMove(field, { pointerId: 62, clientY: 40 });

            // Still exactly the one write from before the lock, at the value it
            // reported then — the finger kept travelling and nothing followed it.
            expect(onChange).toHaveBeenCalledExactlyOnceWith(10);
        });

        it('should accept a new drag once the field is writable again', () => {
            // The abort itself has to clear `activePointerIdRef` — no lift on
            // this element is fired here, because the abort released the
            // capture and the lift can land anywhere. `handlePointerDown`
            // refuses to seize a field that still records an owner, so an abort
            // that only stops the scrub leaves the field permanently deaf to
            // the pointer once it unlocks.
            const onChange = vi.fn();
            const { rerender } = render(<ValueField value={0} onChange={onChange} min={-100} max={100} step={1} />);
            const field = screen.getByRole('spinbutton');

            fireEvent.pointerDown(field, { button: 0, pointerId: 63, clientY: 100 });
            rerender(<ValueField value={0} onChange={onChange} min={-100} max={100} step={1} readOnly />);
            rerender(<ValueField value={0} onChange={onChange} min={-100} max={100} step={1} />);

            fireEvent.pointerDown(field, { button: 0, pointerId: 64, clientY: 100 });
            fireEvent.pointerMove(field, { pointerId: 64, clientY: 90 });

            expect(onChange).toHaveBeenCalledExactlyOnceWith(5);
        });

        it('should hand back the pointer capture when the field locks mid-drag', () => {
            const onChange = vi.fn();
            const { rerender } = render(<ValueField value={0} onChange={onChange} min={-100} max={100} step={1} />);
            const field = screen.getByRole('spinbutton');
            const calls: string[] = [];
            const activePointers = new Set<number>();
            field.addEventListener('pointerdown', (event: Event): void => {
                activePointers.add((event as globalThis.PointerEvent).pointerId);
            });
            Object.defineProperty(field, 'setPointerCapture', {
                configurable: true,
                value: (pointerId: number): void => {
                    calls.push(`set:${pointerId}`);
                },
            });
            Object.defineProperty(field, 'releasePointerCapture', {
                configurable: true,
                value: (pointerId: number): void => {
                    if (!activePointers.has(pointerId)) {
                        throw new DOMException(`No active pointer with id ${pointerId}`, 'NotFoundError');
                    }
                    calls.push(`release:${pointerId}`);
                },
            });

            fireEvent.pointerDown(field, { button: 0, pointerId: 65, clientY: 100 });
            expect(calls).toEqual(['set:65']);

            rerender(<ValueField value={0} onChange={onChange} min={-100} max={100} step={1} readOnly />);

            // Held capture retargets every later pointer event on the page to
            // this field, so the abort has to give it back at the moment it
            // aborts — not wait for a lift that may never arrive here.
            expect(calls).toEqual(['set:65', 'release:65']);

            fireEvent.pointerUp(field, { pointerId: 65 });
            expect(calls).toEqual(['set:65', 'release:65']);
        });
    });

    it('applies focus-visible ring styles on spinbutton', () => {
        render(<ValueField value={50} onChange={vi.fn()} />);
        const spinbutton = screen.getByRole('spinbutton');
        expect(spinbutton).toHaveClass('focus-visible:ring-1', 'focus-visible:ring-ring');
    });

    it('keeps fractional tempo value and unit on one line while filling reserved width', () => {
        render(<ValueField value={98.09} onChange={vi.fn()} unit=" BPM" ariaLabel="Tempo BPM" min={20} max={999} />);
        const spinbutton = screen.getByRole('spinbutton', { name: 'Tempo BPM' });

        expect(spinbutton).toHaveTextContent('98.09 BPM');
        expect(spinbutton).toHaveClass('whitespace-nowrap', 'self-stretch');
    });

    describe('typed entry', () => {
        it('opens number input on digit, preserves it, commits rounded on Enter, and returns focus', () => {
            const onChange = vi.fn();
            render(<ValueField value={100} onChange={onChange} ariaLabel="Tempo BPM" min={20} max={300} />);
            const spinbutton = screen.getByRole('spinbutton', { name: 'Tempo BPM' });
            act(() => spinbutton.focus());

            fireEvent.keyDown(spinbutton, { key: '1' });

            const input = screen.getByRole('spinbutton', { name: 'Tempo BPM' });
            expect(input).toBeInstanceOf(HTMLInputElement);
            expect(input).toHaveAttribute('type', 'number');
            expect(input).toHaveFocus();
            expect(input).toHaveValue(1);

            fireEvent.change(input, { target: { value: '128.556' } });
            fireEvent.keyDown(input, { key: 'Enter' });

            expect(onChange).toHaveBeenCalledExactlyOnceWith(128.56);
            const settled = screen.getByRole('spinbutton', { name: 'Tempo BPM' });
            expect(settled).not.toBeInstanceOf(HTMLInputElement);
            expect(settled).toHaveFocus();
        });

        it('does not open on minus on a negative-range field, and commits negative values entered via Enter', () => {
            const onChange = vi.fn();
            render(<ValueField value={0} onChange={onChange} ariaLabel="Pitch" min={-24} max={24} />);

            const pitch = screen.getByRole('spinbutton', { name: 'Pitch' });
            act(() => pitch.focus());
            fireEvent.keyDown(pitch, { key: '-' });
            expect(screen.getByRole('spinbutton', { name: 'Pitch' })).not.toBeInstanceOf(HTMLInputElement);

            fireEvent.keyDown(pitch, { key: 'Enter' });
            const input = screen.getByRole('spinbutton', { name: 'Pitch' });
            expect(input).toBeInstanceOf(HTMLInputElement);
            fireEvent.change(input, { target: { value: '-12.5' } });
            fireEvent.keyDown(input, { key: 'Enter' });

            expect(onChange).toHaveBeenCalledExactlyOnceWith(-12.5);
        });

        it('marks the open input with data-pending-edit so enclosing popovers leave Escape to it', () => {
            render(<ValueField value={120} onChange={vi.fn()} ariaLabel="Tempo BPM" min={20} max={300} />);
            const spinbutton = screen.getByRole('spinbutton', { name: 'Tempo BPM' });
            act(() => spinbutton.focus());

            fireEvent.keyDown(spinbutton, { key: 'Enter' });

            const input = screen.getByRole('spinbutton', { name: 'Tempo BPM' });
            expect(input).toHaveAttribute('data-pending-edit');
        });

        it('does not write when a fractional value rounded to two decimals is submitted unchanged', () => {
            const onChange = vi.fn();
            render(<ValueField value={126.6667} onChange={onChange} ariaLabel="Tempo BPM" min={20} max={300} />);

            const openWithEnter = (): HTMLElement => {
                const spinbutton = screen.getByRole('spinbutton', { name: 'Tempo BPM' });
                act(() => spinbutton.focus());
                fireEvent.keyDown(spinbutton, { key: 'Enter' });
                return screen.getByRole('spinbutton', { name: 'Tempo BPM' });
            };

            const blurInput = openWithEnter();
            expect(blurInput).toHaveValue(126.67);
            fireEvent.blur(blurInput);
            expect(onChange).not.toHaveBeenCalled();

            const enterInput = openWithEnter();
            fireEvent.keyDown(enterInput, { key: 'Enter' });
            expect(onChange).not.toHaveBeenCalled();
        });

        it.each(['Enter', 'F2'])('%s opens the input with the current value', (key) => {
            render(<ValueField value={120.25} onChange={vi.fn()} ariaLabel="Tempo BPM" min={20} max={300} />);
            const spinbutton = screen.getByRole('spinbutton', { name: 'Tempo BPM' });
            act(() => spinbutton.focus());

            fireEvent.keyDown(spinbutton, { key });

            const input = screen.getByRole('spinbutton', { name: 'Tempo BPM' });
            expect(input).toBeInstanceOf(HTMLInputElement);
            expect(input).toHaveFocus();
            expect(input).toHaveValue(120.25);
        });

        it('cancels on Escape without writing, stops propagation, and returns focus', () => {
            const onChange = vi.fn();
            const ancestorKeyDown = vi.fn();
            render(
                <div onKeyDown={ancestorKeyDown}>
                    <ValueField value={120} onChange={onChange} ariaLabel="Tempo BPM" min={20} max={300} />
                </div>
            );
            const spinbutton = screen.getByRole('spinbutton', { name: 'Tempo BPM' });
            act(() => spinbutton.focus());

            fireEvent.keyDown(spinbutton, { key: 'Enter' });
            ancestorKeyDown.mockClear();

            const input = screen.getByRole('spinbutton', { name: 'Tempo BPM' });
            fireEvent.change(input, { target: { value: '150' } });
            fireEvent.keyDown(input, { key: 'Escape' });

            expect(onChange).not.toHaveBeenCalled();
            expect(ancestorKeyDown).not.toHaveBeenCalled();
            const settled = screen.getByRole('spinbutton', { name: 'Tempo BPM' });
            expect(settled).not.toBeInstanceOf(HTMLInputElement);
            expect(settled).toHaveFocus();
        });

        it('commits a valid changed value on blur and ignores unchanged, empty, out-of-range, or invalid input', () => {
            const onChange = vi.fn();
            render(<ValueField value={120} onChange={onChange} ariaLabel="Tempo BPM" min={20} max={300} />);

            const openWithEnter = (): HTMLElement => {
                const spinbutton = screen.getByRole('spinbutton', { name: 'Tempo BPM' });
                act(() => spinbutton.focus());
                fireEvent.keyDown(spinbutton, { key: 'Enter' });
                return screen.getByRole('spinbutton', { name: 'Tempo BPM' });
            };

            const validInput = openWithEnter();
            fireEvent.change(validInput, { target: { value: '145' } });
            fireEvent.blur(validInput);
            expect(onChange).toHaveBeenCalledExactlyOnceWith(145);
            onChange.mockClear();

            for (const ignored of ['120', '', '19', '301', 'not a number']) {
                const input = openWithEnter();
                fireEvent.change(input, { target: { value: ignored } });
                fireEvent.blur(input);
                expect(onChange).not.toHaveBeenCalled();
                expect(screen.getByRole('spinbutton', { name: 'Tempo BPM' })).not.toBeInstanceOf(HTMLInputElement);
            }
        });

        it('does not double-commit when blur fires after Enter', () => {
            const onChange = vi.fn();
            render(<ValueField value={120} onChange={onChange} ariaLabel="Tempo BPM" min={20} max={300} />);
            const spinbutton = screen.getByRole('spinbutton', { name: 'Tempo BPM' });
            act(() => spinbutton.focus());

            fireEvent.keyDown(spinbutton, { key: 'Enter' });
            const input = screen.getByRole('spinbutton', { name: 'Tempo BPM' });
            fireEvent.change(input, { target: { value: '132' } });
            fireEvent.keyDown(input, { key: 'Enter' });
            fireEvent.blur(input);

            expect(onChange).toHaveBeenCalledExactlyOnceWith(132);
        });

        it('blocks typed entry when readOnly and discards active entry when turning readOnly', () => {
            const onChange = vi.fn();
            const { rerender } = render(
                <ValueField value={120} onChange={onChange} ariaLabel="Tempo BPM" min={20} max={300} readOnly />
            );
            const locked = screen.getByRole('spinbutton', { name: 'Tempo BPM' });
            act(() => locked.focus());

            fireEvent.keyDown(locked, { key: '1' });
            fireEvent.keyDown(locked, { key: 'Enter' });
            fireEvent.keyDown(locked, { key: 'F2' });
            fireEvent.doubleClick(locked);
            expect(screen.getByRole('spinbutton', { name: 'Tempo BPM' })).not.toBeInstanceOf(HTMLInputElement);
            expect(onChange).not.toHaveBeenCalled();

            rerender(<ValueField value={120} onChange={onChange} ariaLabel="Tempo BPM" min={20} max={300} />);
            const unlocked = screen.getByRole('spinbutton', { name: 'Tempo BPM' });
            act(() => unlocked.focus());
            fireEvent.keyDown(unlocked, { key: '1' });
            const input = screen.getByRole('spinbutton', { name: 'Tempo BPM' });
            fireEvent.change(input, { target: { value: '140' } });
            expect(input).toHaveFocus();

            rerender(<ValueField value={120} onChange={onChange} ariaLabel="Tempo BPM" min={20} max={300} readOnly />);

            const reverted = screen.getByRole('spinbutton', { name: 'Tempo BPM' });
            expect(reverted).not.toBeInstanceOf(HTMLInputElement);
            expect(reverted).toHaveFocus();
            expect(onChange).not.toHaveBeenCalled();
        });

        it('calls onReset on double-click when provided, and opens typed entry when omitted', () => {
            const onReset = vi.fn();
            const { rerender } = render(
                <ValueField value={140} onChange={vi.fn()} onReset={onReset} ariaLabel="Tempo BPM" min={20} max={300} />
            );

            fireEvent.doubleClick(screen.getByRole('spinbutton', { name: 'Tempo BPM' }));
            expect(onReset).toHaveBeenCalledTimes(1);
            expect(screen.getByRole('spinbutton', { name: 'Tempo BPM' })).not.toBeInstanceOf(HTMLInputElement);

            rerender(<ValueField value={140} onChange={vi.fn()} ariaLabel="Tempo BPM" min={20} max={300} />);
            fireEvent.doubleClick(screen.getByRole('spinbutton', { name: 'Tempo BPM' }));

            const input = screen.getByRole('spinbutton', { name: 'Tempo BPM' });
            expect(input).toBeInstanceOf(HTMLInputElement);
            expect(input).toHaveFocus();
            expect(input).toHaveValue(140);
        });

        it('focuses the spinbutton on click so typing works immediately', () => {
            render(<ValueField value={100} onChange={vi.fn()} ariaLabel="Tempo BPM" min={20} max={300} />);
            const spinbutton = screen.getByRole('spinbutton', { name: 'Tempo BPM' });

            fireEvent.click(spinbutton);
            expect(spinbutton).toHaveFocus();

            fireEvent.keyDown(spinbutton, { key: '9' });
            const input = screen.getByRole('spinbutton', { name: 'Tempo BPM' });
            expect(input).toBeInstanceOf(HTMLInputElement);
            expect(input).toHaveValue(9);
        });

        it('stops key propagation from the open input to ancestor listeners', () => {
            const ancestorKeyDown = vi.fn();
            render(
                <div onKeyDown={ancestorKeyDown}>
                    <ValueField value={120} onChange={vi.fn()} ariaLabel="Tempo BPM" min={20} max={300} />
                </div>
            );
            const spinbutton = screen.getByRole('spinbutton', { name: 'Tempo BPM' });
            act(() => spinbutton.focus());

            fireEvent.keyDown(spinbutton, { key: 'Enter' });
            ancestorKeyDown.mockClear();

            const input = screen.getByRole('spinbutton', { name: 'Tempo BPM' });
            fireEvent.keyDown(input, { key: ' ' });
            fireEvent.keyDown(input, { key: '5' });
            fireEvent.keyDown(input, { key: 'Enter' });

            expect(ancestorKeyDown).not.toHaveBeenCalled();
        });

        it('rewrites the input value after focus when opened by digit so the caret sits behind it, while Enter selects all', () => {
            const valueDescriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
            if (!valueDescriptor?.get || !valueDescriptor.set) {
                throw new TypeError('Expected HTMLInputElement.prototype.value descriptor');
            }
            const getValue = valueDescriptor.get;
            const setValue = valueDescriptor.set;
            const originalFocus = HTMLInputElement.prototype.focus;
            const originalSelect = HTMLInputElement.prototype.select;
            const events: string[] = [];

            const focusSpy = vi
                .spyOn(HTMLInputElement.prototype, 'focus')
                .mockImplementation(function (this: HTMLInputElement, options?: FocusOptions) {
                    events.push('focus');
                    originalFocus.call(this, options);
                });
            const selectSpy = vi
                .spyOn(HTMLInputElement.prototype, 'select')
                .mockImplementation(function (this: HTMLInputElement) {
                    events.push('select');
                    originalSelect.call(this);
                });
            Object.defineProperty(HTMLInputElement.prototype, 'value', {
                configurable: true,
                get: getValue,
                set(this: HTMLInputElement, next: string) {
                    events.push(`value:${next}`);
                    setValue.call(this, next);
                },
            });
            onTestFinished(() => {
                focusSpy.mockRestore();
                selectSpy.mockRestore();
                Object.defineProperty(HTMLInputElement.prototype, 'value', valueDescriptor);
            });

            render(<ValueField value={120} onChange={vi.fn()} ariaLabel="Tempo BPM" min={20} max={300} />);
            const spinbutton = screen.getByRole('spinbutton', { name: 'Tempo BPM' });
            act(() => spinbutton.focus());

            events.length = 0;
            fireEvent.keyDown(spinbutton, { key: '1' });

            const digitFocusIndex = events.indexOf('focus');
            expect(digitFocusIndex).toBeGreaterThanOrEqual(0);
            expect(events.slice(digitFocusIndex)).toEqual(['focus', 'value:', 'value:1']);
            expect(selectSpy).not.toHaveBeenCalled();

            fireEvent.keyDown(screen.getByRole('spinbutton', { name: 'Tempo BPM' }), { key: 'Escape' });

            events.length = 0;
            fireEvent.keyDown(screen.getByRole('spinbutton', { name: 'Tempo BPM' }), { key: 'Enter' });

            const enterFocusIndex = events.indexOf('focus');
            expect(enterFocusIndex).toBeGreaterThanOrEqual(0);
            expect(events.slice(enterFocusIndex)).toEqual(['focus', 'select']);
        });
    });
});
