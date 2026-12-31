import { useState, type ReactNode } from 'react';

import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';

import { RotaryKnob } from '#/components/daw/RotaryKnob';
import { BacteriaPanel } from '#/modules/Bacteria/presentations/views';
import { beginDragGesture, isDragGestureActive } from '#/utils/UI/activeDragGesture';

import { FloatingDevicePanel, type DevicePanelGeometry } from '../FloatingDevicePanel';

// The frame's behaviour cases run with the plain title row and again with the device window's row. `opens` is the
// height an untouched window opens at, and its top when centred in an 868px workspace.
const FRAMES: { frame: string; deviceColor?: string; opens: { height: number; top: number } }[] = [
    { frame: 'with its title row', opens: { height: 760, top: 54 } },
    { frame: 'with a device colour', deviceColor: 'var(--color-device-gluten)', opens: { height: 656, top: 106 } },
];
let frameColor: string | undefined;

function Workspace({ children, openerVisible = true }: { children?: ReactNode; openerVisible?: boolean }) {
    const [open, setOpen] = useState(false);
    const [geometry, setGeometry] = useState<DevicePanelGeometry | null>(null);
    return (
        <>
            <main id="main-content" tabIndex={-1}>
                Timeline
            </main>
            {openerVisible ? <button onClick={() => setOpen(true)}>Open editor</button> : null}
            {open ? (
                <FloatingDevicePanel
                    label="Sampler"
                    labelColor="text-lit"
                    deviceColor={frameColor}
                    otherSurfaceOwnsEscape={() => false}
                    geometry={geometry}
                    setGeometry={setGeometry}
                    onClose={() => setOpen(false)}
                >
                    {children}
                </FloatingDevicePanel>
            ) : null}
        </>
    );
}

function openEditor() {
    const trigger = screen.getByRole('button', { name: 'Open editor' });
    trigger.focus();
    fireEvent.click(trigger);
    return screen.getByRole('dialog', { name: 'Sampler' });
}

function getTitleWithPointerCapture() {
    const title = screen.getByRole('button', { name: 'Move Sampler panel' });
    mockPointerCapture(title);
    return title;
}

function mockPointerCapture(element: HTMLElement): void {
    const captured = new Set<number>();
    vi.spyOn(element, 'setPointerCapture').mockImplementation((id) => {
        captured.add(id);
    });
    vi.spyOn(element, 'releasePointerCapture').mockImplementation((id) => {
        captured.delete(id);
    });
    Object.defineProperty(element, 'hasPointerCapture', { value: (id: number) => captured.has(id) });
}

describe.each(FRAMES)('FloatingDevicePanel $frame', ({ deviceColor, opens }) => {
    beforeEach(() => {
        frameColor = deviceColor;
    });

    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    it('opens above an interactive workspace and restores focus when closed', () => {
        render(
            <Workspace>
                <button>Device control</button>
            </Workspace>
        );
        const panel = openEditor();
        expect(panel).toHaveFocus();
        expect(panel).toHaveAttribute('aria-modal', 'false');
        const body = screen.getByTestId('floating-device-panel-body');
        expect(body).toContainElement(screen.getByRole('button', { name: 'Device control' }));
        expect(body).toHaveClass('overflow-auto', 'overscroll-contain');
        const timeline = screen.getByRole('main');
        timeline.focus();
        expect(timeline).toHaveFocus();
        fireEvent.keyDown(timeline, { key: 'Escape', code: 'Escape' });
        expect(panel).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Open editor' })).toHaveFocus();
    });

    it('returns focus to the opener when Close is pressed with focus outside the window', () => {
        render(<Workspace />);
        const panel = openEditor();
        screen.getByRole('main').focus();

        fireEvent.click(screen.getByRole('button', { name: 'Close Sampler' }));

        expect(panel).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Open editor' })).toHaveFocus();
    });

    it('returns focus to the workspace when Close is pressed after the opener disappears', () => {
        const { rerender } = render(<Workspace />);
        const panel = openEditor();
        expect(panel).toHaveFocus();

        rerender(<Workspace openerVisible={false} />);
        expect(screen.queryByRole('button', { name: 'Open editor' })).not.toBeInTheDocument();

        fireEvent.click(screen.getByRole('button', { name: 'Close Sampler' }));

        expect(panel).not.toBeInTheDocument();
        expect(screen.getByRole('main')).toHaveFocus();
    });

    it('cancels just the active title drag on the first plain Escape and closes on the next', () => {
        vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(1568);
        vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(868);
        render(<Workspace />);
        const panel = openEditor();
        const title = getTitleWithPointerCapture();
        const pointer = { pointerId: 7, button: 0 };
        fireEvent.pointerDown(title, { ...pointer, clientX: 200, clientY: 100 });
        fireEvent.keyDown(title, { key: 'Escape', code: 'Escape', shiftKey: true });
        fireEvent.keyDown(title, { key: 'Escape', code: 'Escape', repeat: true });
        fireEvent.blur(title, { bubbles: true });
        fireEvent.pointerMove(title, { ...pointer, clientX: 220, clientY: 120 });
        expect(panel).toHaveStyle({ left: '184px', top: `${opens.top}px`, translate: '20px 20px' });
        const nextOwner = vi.fn();
        window.addEventListener('keydown', nextOwner, true);
        try {
            fireEvent.keyDown(title, { key: 'Escape', code: 'Escape' });
        } finally {
            window.removeEventListener('keydown', nextOwner, true);
        }
        expect(panel).toBeInTheDocument();
        expect(panel).toHaveStyle({ left: '204px', top: `${opens.top + 20}px` });
        expect(panel.style.translate).toBe('');
        expect(nextOwner).not.toHaveBeenCalled();
        fireEvent.pointerMove(title, { ...pointer, clientX: 290, clientY: 190 });
        expect(panel).toHaveStyle({ left: '204px', top: `${opens.top + 20}px` });
        expect(isDragGestureActive()).toBe(false);
        fireEvent.keyDown(title, { key: 'Escape', code: 'Escape' });
        expect(panel).not.toBeInTheDocument();
    });

    it.each([
        { axis: 'width', initial: 1200, clientX: 100, clientY: 0, movedX: 130, movedY: 0 },
        { axis: 'height', initial: opens.height, clientX: 0, clientY: 100, movedX: 0, movedY: 130 },
    ])(
        'ends a captured $axis resize on the first plain Escape and closes on the next',
        ({ axis, initial, clientX, clientY, movedX, movedY }) => {
            vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(1568);
            vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(1000);
            render(<Workspace />);
            const panel = openEditor();
            const separator = screen.getByRole('separator', { name: `Resize Sampler ${axis}` });
            mockPointerCapture(separator);
            separator.focus();
            const pointer = { pointerId: 7, button: 0, isPrimary: true };
            const escape = { key: 'Escape', code: 'Escape' };
            fireEvent.pointerDown(separator, { ...pointer, clientX, clientY });
            expect(separator.hasPointerCapture(7)).toBe(true);
            fireEvent.keyDown(separator, { ...escape, shiftKey: true });
            fireEvent.keyDown(separator, { ...escape, repeat: true });
            fireEvent.blur(separator, { bubbles: true });
            fireEvent.pointerMove(separator, { ...pointer, clientX: movedX, clientY: movedY });
            expect(panel).toHaveStyle({ [axis]: `${initial + 30}px` });

            fireEvent.keyDown(separator, escape);
            expect(panel).toBeInTheDocument();
            expect(separator).toHaveFocus();
            expect(separator.hasPointerCapture(7)).toBe(false);
            fireEvent.pointerMove(separator, { ...pointer, clientX, clientY });
            expect(panel).toHaveStyle({ [axis]: `${initial + 30}px` });
            expect(isDragGestureActive()).toBe(false);

            fireEvent.pointerUp(separator, pointer);
            fireEvent.pointerDown(separator, { ...pointer, clientX, clientY });
            fireEvent.pointerMove(separator, { ...pointer, clientX: movedX, clientY: movedY });
            fireEvent.pointerUp(separator, pointer);
            expect(panel).toHaveStyle({ [axis]: `${initial + 60}px` });
            fireEvent.keyDown(separator, escape);
            expect(panel).not.toBeInTheDocument();
            expect(screen.getByRole('button', { name: 'Open editor' })).toHaveFocus();
        }
    );

    it.each(['pointerUp', 'pointerCancel', 'lostPointerCapture', 'blur', 'close'] as const)(
        'clears only the captured resize on %s',
        (finish) => {
            render(<Workspace />);
            const panel = openEditor();
            const separator = screen.getByRole('separator', { name: 'Resize Sampler width' });
            mockPointerCapture(separator);
            const pointer = { pointerId: 7, button: 0, isPrimary: true };
            const endForeign = beginDragGesture();
            try {
                fireEvent.pointerDown(separator, pointer);
                fireEvent.pointerCancel(document, { pointerId: 9 });
                fireEvent.lostPointerCapture(separator, { pointerId: 9 });
                expect(separator.hasPointerCapture(7)).toBe(true);
                expect(document.documentElement).toHaveAttribute('data-drag-gesture-active', '2');

                if (finish === 'close') {
                    fireEvent.click(screen.getByRole('button', { name: 'Close Sampler' }));
                } else if (finish === 'blur') {
                    fireEvent.blur(window);
                } else {
                    if (finish === 'lostPointerCapture') {
                        separator.releasePointerCapture(7);
                    }
                    fireEvent[finish](separator, pointer);
                }

                expect(separator.hasPointerCapture(7)).toBe(false);
                expect(isDragGestureActive()).toBe(true);
            } finally {
                endForeign();
            }
            expect(isDragGestureActive()).toBe(false);
            if (finish !== 'close') {
                fireEvent.keyDown(separator, { key: 'Escape' });
            }
            expect(panel).not.toBeInTheDocument();
        }
    );

    it.each(['uncaptured pointer', 'secondary pointer', 'mouse', 'keyboard'] as const)(
        'keeps Escape dismissal after input from %s',
        (input) => {
            render(<Workspace />);
            const panel = openEditor();
            const separator = screen.getByRole('separator', { name: 'Resize Sampler width' });
            if (input === 'mouse') {
                fireEvent.mouseDown(separator, { button: 0 });
            } else if (input === 'keyboard') {
                fireEvent.keyDown(separator, { key: 'ArrowRight' });
            } else {
                if (input === 'secondary pointer') {
                    mockPointerCapture(separator);
                } else {
                    Object.defineProperty(separator, 'hasPointerCapture', { value: () => false });
                }
                fireEvent.pointerDown(separator, {
                    pointerId: 7,
                    button: 0,
                    isPrimary: input === 'uncaptured pointer',
                });
            }

            fireEvent.keyDown(separator, { key: 'Escape' });
            expect(panel).not.toBeInTheDocument();
        }
    );

    it.each(['pointerUp', 'pointerCancel', 'lostPointerCapture', 'blur', 'Escape'] as const)(
        'releases only the title drag on %s',
        (finish) => {
            vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(1568);
            vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(868);
            render(<Workspace />);
            const panel = openEditor();
            const title = getTitleWithPointerCapture();
            const endForeign = beginDragGesture();
            try {
                fireEvent.pointerDown(title, { pointerId: 8, button: 0, clientX: 200, clientY: 100 });
                fireEvent.pointerMove(title, { pointerId: 8, clientX: 220, clientY: 120 });
                expect(panel).toHaveStyle({ left: '184px', top: `${opens.top}px`, translate: '20px 20px' });
                fireEvent.pointerCancel(title, { pointerId: 9 });
                expect(title.hasPointerCapture(8)).toBe(true);
                expect(document.documentElement).toHaveAttribute('data-drag-gesture-active', '2');
                if (finish === 'blur') {
                    fireEvent.blur(window);
                } else if (finish === 'Escape') {
                    fireEvent.keyDown(title, { key: 'Escape', code: 'Escape' });
                } else {
                    if (finish === 'lostPointerCapture') {
                        title.releasePointerCapture(8);
                    }
                    fireEvent[finish](title, { pointerId: 8 });
                }
                expect(panel).toHaveStyle({ left: '204px', top: `${opens.top + 20}px` });
                expect(panel.style.translate).toBe('');
                expect(title.hasPointerCapture(8)).toBe(false);
                expect(isDragGestureActive()).toBe(true);
            } finally {
                endForeign();
            }
            expect(isDragGestureActive()).toBe(false);
        }
    );

    it('releases only the title drag on unmount', () => {
        vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(1568);
        vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(868);
        const { unmount } = render(<Workspace />);
        const panel = openEditor();
        const title = getTitleWithPointerCapture();
        const endForeign = beginDragGesture();
        try {
            fireEvent.pointerDown(title, { pointerId: 8, button: 0, clientX: 200, clientY: 100 });
            fireEvent.pointerMove(title, { pointerId: 8, clientX: 220, clientY: 120 });
            expect(panel).toHaveStyle({ left: '184px', top: `${opens.top}px`, translate: '20px 20px' });
            fireEvent.pointerCancel(title, { pointerId: 9 });
            expect(title.hasPointerCapture(8)).toBe(true);
            expect(document.documentElement).toHaveAttribute('data-drag-gesture-active', '2');
            unmount();
            expect(panel).not.toBeInTheDocument();
            expect(title.hasPointerCapture(8)).toBe(false);
            expect(isDragGestureActive()).toBe(true);
        } finally {
            endForeign();
        }
        expect(isDragGestureActive()).toBe(false);
    });

    it('keeps capture when keyboard movement or resize occurs during a title drag', () => {
        vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(1568);
        vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(868);
        render(<Workspace />);
        const panel = openEditor();
        const title = getTitleWithPointerCapture();
        fireEvent.pointerDown(title, { button: 0, pointerId: 1, clientX: 200, clientY: 100 });
        fireEvent.pointerMove(title, { pointerId: 1, clientX: 220, clientY: 120 });
        fireEvent.keyDown(title, { key: 'ArrowRight' });
        expect(panel).toHaveStyle({ left: '214px', top: `${opens.top + 20}px`, translate: '0px 0px' });
        expect(title.hasPointerCapture(1)).toBe(true);
        const width = screen.getByRole('separator', { name: 'Resize Sampler width' });
        fireEvent.keyDown(width, { key: 'Home' });
        expect(panel).toHaveStyle({ width: '320px' });
        expect(title.hasPointerCapture(1)).toBe(true);
        fireEvent.pointerMove(title, { pointerId: 1, clientX: 230, clientY: 130 });
        expect(panel).toHaveStyle({ width: '1200px' });
        fireEvent.pointerUp(title, { pointerId: 1 });
        expect(panel).toHaveStyle({ left: '214px', top: `${opens.top + 30}px`, width: '1200px' });
        expect(panel.style.translate).toBe('');
    });

    it('uses the displayed title position for resize End while capture remains active', () => {
        vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(1568);
        vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(868);
        render(<Workspace />);
        const panel = openEditor();
        const title = getTitleWithPointerCapture();
        fireEvent.pointerDown(title, { button: 0, pointerId: 1, clientX: 200, clientY: 100 });
        fireEvent.pointerMove(title, { pointerId: 1, clientX: 180, clientY: 100 });
        const width = screen.getByRole('separator', { name: 'Resize Sampler width' });
        act(() => width.focus());
        expect(width).toHaveAttribute('aria-valuemax', '1404');
        fireEvent.keyDown(width, { key: 'End' });
        expect(panel).toHaveStyle({ left: '164px', width: '1404px' });
        expect(title.hasPointerCapture(1)).toBe(true);
        fireEvent.pointerMove(title, { pointerId: 1, clientX: 170, clientY: 100 });
        expect(width).toHaveAttribute('aria-valuemax', '1414');
        fireEvent.keyDown(width, { key: 'End' });
        expect(panel).toHaveStyle({ left: '154px', width: '1414px' });
        fireEvent.pointerUp(title, { pointerId: 1 });
        expect(panel.style.translate).toBe('');
    });

    it('clamps a captured drag on workspace resize and settles it when the editor closes', () => {
        let availableWidth = 1568;
        let measure: () => void = () => {
            throw new Error('Workspace observer missing');
        };
        vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(() => availableWidth);
        vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(868);
        vi.stubGlobal(
            'ResizeObserver',
            class {
                constructor(callback: () => void) {
                    measure = callback;
                }
                observe() {}
                disconnect() {}
            }
        );
        render(<Workspace />);
        const panel = openEditor();
        const title = getTitleWithPointerCapture();
        fireEvent.pointerDown(title, { button: 0, pointerId: 1, clientX: 200, clientY: 100 });
        fireEvent.pointerMove(title, { pointerId: 1, clientX: 350, clientY: 120 });
        expect(panel).toHaveStyle({ left: '184px', translate: '150px 20px' });
        availableWidth = 1450;
        act(measure);
        expect(panel).toHaveStyle({ left: '125px', translate: '125px 20px' });
        fireEvent.click(screen.getByRole('button', { name: 'Close Sampler' }));
        const reopened = openEditor();
        expect(reopened).toHaveStyle({ left: '250px', top: `${opens.top + 20}px` });
        expect(reopened.style.translate).toBe('');
    });

    it.each([
        ['before release', { left: '184px', top: `${opens.top}px`, translate: '150px 40px' }],
        ['after reopen', { left: '334px', top: `${opens.top + 40}px`, translate: 'none' }],
    ] as const)('restores the last sampled drag position and size when the workspace grows %s', (grow, expected) => {
        let availableWidth = 1568;
        let availableHeight = 868;
        let measure: () => void = () => {
            throw new Error('Workspace observer missing');
        };
        vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(() => availableWidth);
        vi.spyOn(Element.prototype, 'clientHeight', 'get').mockImplementation(() => availableHeight);
        vi.stubGlobal(
            'ResizeObserver',
            class {
                constructor(callback: () => void) {
                    measure = callback;
                }
                observe() {}
                disconnect() {}
            }
        );
        render(<Workspace />);
        let panel = openEditor();
        const title = getTitleWithPointerCapture();
        fireEvent.pointerDown(title, { button: 0, pointerId: 1, clientX: 200, clientY: 100 });
        fireEvent.pointerMove(title, { pointerId: 1, clientX: 350, clientY: 140 });
        availableWidth = 1450;
        availableHeight = 600;
        act(measure);
        expect(panel).toHaveStyle({
            width: '1200px',
            height: '600px',
            left: '125px',
            top: '0px',
            translate: '125px 0px',
        });
        if (grow === 'after reopen') {
            fireEvent.pointerUp(title, { pointerId: 1 });
            fireEvent.click(screen.getByRole('button', { name: 'Close Sampler' }));
            panel = openEditor();
        }
        availableWidth = 1568;
        availableHeight = 868;
        act(measure);
        expect(panel).toHaveStyle({ width: '1200px', height: `${opens.height}px`, ...expected });
        if (grow === 'before release') {
            fireEvent.pointerUp(title, { pointerId: 1 });
        }
        expect(panel).toHaveStyle({
            width: '1200px',
            height: `${opens.height}px`,
            left: '334px',
            top: `${opens.top + 40}px`,
        });
        expect(panel.style.translate).toBe('');
        fireEvent.click(screen.getByRole('button', { name: 'Close Sampler' }));
        panel = openEditor();
        expect(panel).toHaveStyle({
            width: '1200px',
            height: `${opens.height}px`,
            left: '334px',
            top: `${opens.top + 40}px`,
        });
    });

    it.each([
        {
            first: 'keyboard move',
            left: 194,
            width: 1200,
            act: () => {
                fireEvent.keyDown(screen.getByRole('button', { name: 'Move Sampler panel' }), { key: 'ArrowRight' });
            },
        },
        {
            first: 'title drag',
            left: 204,
            width: 1200,
            act: () => {
                const title = getTitleWithPointerCapture();
                fireEvent.pointerDown(title, { button: 0, pointerId: 1, clientX: 200, clientY: 100 });
                fireEvent.pointerMove(title, { pointerId: 1, clientX: 220, clientY: 100 });
                fireEvent.pointerUp(title, { pointerId: 1 });
            },
        },
        {
            first: 'width resize',
            left: 184,
            width: 1190,
            act: () => {
                fireEvent.keyDown(screen.getByRole('separator', { name: 'Resize Sampler width' }), {
                    key: 'ArrowLeft',
                });
            },
        },
    ])('keeps an untouched window at its opening height through a first $first', ({ left, width, act: firstAct }) => {
        vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(1568);
        vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(868);
        render(<Workspace />);
        const panel = openEditor();

        firstAct();

        expect(panel).toHaveStyle({
            left: `${left}px`,
            top: `${opens.top}px`,
            width: `${width}px`,
            height: `${opens.height}px`,
        });
    });

    it('does not write geometry or leave translation for an untouched capture', () => {
        vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(1568);
        vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(868);
        const setGeometry = vi.fn();
        render(
            <FloatingDevicePanel
                label="Sampler"
                labelColor="text-lit"
                deviceColor={frameColor}
                otherSurfaceOwnsEscape={() => false}
                geometry={null}
                setGeometry={setGeometry}
                onClose={() => {}}
            >
                Device
            </FloatingDevicePanel>
        );
        const panel = screen.getByRole('dialog', { name: 'Sampler' });
        const title = getTitleWithPointerCapture();
        fireEvent.pointerDown(title, { button: 0, pointerId: 1, clientX: 200, clientY: 100 });
        fireEvent.pointerMove(title, { pointerId: 1, clientX: 200, clientY: 100 });
        fireEvent.pointerUp(title, { pointerId: 1 });
        expect(setGeometry).not.toHaveBeenCalled();
        expect(panel.style.translate).toBe('');
    });

    it('keeps the pointer-sampled panel size visible when a narrow workspace grows during drag', () => {
        let availableWidth = 1000;
        let measure: () => void = () => {
            throw new Error('Workspace observer missing');
        };
        vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(() => availableWidth);
        vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(868);
        vi.stubGlobal(
            'ResizeObserver',
            class {
                constructor(callback: () => void) {
                    measure = callback;
                }
                observe() {}
                disconnect() {}
            }
        );
        render(<Workspace />);
        const panel = openEditor();
        const title = getTitleWithPointerCapture();
        fireEvent.pointerDown(title, { button: 0, pointerId: 1, clientX: 200, clientY: 100 });
        fireEvent.pointerMove(title, { pointerId: 1, clientX: 200, clientY: 120 });
        availableWidth = 1568;
        act(measure);
        expect(panel).toHaveStyle({ width: '1000px' });
        fireEvent.pointerUp(title, { pointerId: 1 });
        expect(panel).toHaveStyle({ width: '1000px' });
        expect(panel.style.translate).toBe('');
    });

    it('recovers usable bounds after workspace changes and retains movement and size on reopen', () => {
        let availableWidth = 1568;
        let availableHeight = 868;
        let measure: () => void = () => {
            throw new Error('Workspace observer missing');
        };
        vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(() => availableWidth);
        vi.spyOn(Element.prototype, 'clientHeight', 'get').mockImplementation(() => availableHeight);
        vi.stubGlobal(
            'ResizeObserver',
            class {
                constructor(callback: () => void) {
                    measure = callback;
                }
                observe() {}
                disconnect() {}
            }
        );
        render(<Workspace />);
        const panel = openEditor();
        expect(panel).toHaveStyle({
            width: '1200px',
            height: `${opens.height}px`,
            left: '184px',
            top: `${opens.top}px`,
        });
        const title = getTitleWithPointerCapture();
        fireEvent.pointerDown(title, { button: 0, pointerId: 1, clientX: 200, clientY: 100 });
        fireEvent.pointerMove(title, { pointerId: 1, clientX: 220, clientY: 120 });
        fireEvent.pointerUp(title, { pointerId: 1 });
        const width = screen.getByRole('separator', { name: 'Resize Sampler width' });
        const height = screen.getByRole('separator', { name: 'Resize Sampler height' });
        fireEvent.keyDown(width, { key: 'Home' });
        fireEvent.pointerDown(height, { button: 0, pointerId: 2, clientX: 0, clientY: 800 });
        fireEvent.pointerMove(document, { pointerId: 2, clientX: 0, clientY: 750 });
        fireEvent.pointerUp(document, { pointerId: 2 });
        expect(panel).toHaveStyle({
            width: '320px',
            height: `${opens.height - 50}px`,
            left: '204px',
            top: `${opens.top + 20}px`,
        });
        fireEvent.keyDown(width, { key: 'ArrowRight' });
        fireEvent.keyDown(height, { key: 'ArrowUp' });
        fireEvent.click(screen.getByRole('button', { name: 'Close Sampler' }));
        const reopened = openEditor();
        expect(reopened).toHaveStyle({
            width: '330px',
            height: `${opens.height - 60}px`,
            left: '204px',
            top: `${opens.top + 20}px`,
        });
        availableWidth = 280;
        availableHeight = 140;
        act(measure);
        expect(reopened).toHaveStyle({ width: '280px', height: '140px', left: '0px', top: '0px' });
        expect(screen.getByRole('separator', { name: 'Resize Sampler width' })).toHaveAttribute('aria-valuemax', '280');
    });

    it('keeps the panel open when pressing Escape during an active RotaryKnob drag', () => {
        render(
            <Workspace>
                <RotaryKnob value={50} onChange={vi.fn()} label="Macro 1" />
            </Workspace>
        );
        const panel = openEditor();
        const knob = screen.getByRole('slider', { name: 'Macro 1' });
        mockPointerCapture(knob);

        fireEvent.pointerDown(knob, { button: 0, pointerId: 1, clientY: 100 });
        fireEvent.pointerMove(knob, { pointerId: 1, clientY: 80 });
        expect(isDragGestureActive()).toBe(true);

        fireEvent.keyDown(knob, { key: 'Escape', code: 'Escape' });
        expect(panel).toBeInTheDocument();

        fireEvent.pointerUp(knob, { pointerId: 1 });
        expect(isDragGestureActive()).toBe(false);

        fireEvent.keyDown(knob, { key: 'Escape', code: 'Escape' });
        expect(panel).not.toBeInTheDocument();
    });
});

/** Keeps one remembered geometry while the open device changes, as `ActiveDeviceEditor` does. */
function OneGeometry({ open, round = 0 }: { open: 'Coloured' | 'Plain'; round?: number }) {
    const [geometry, setGeometry] = useState<DevicePanelGeometry | null>(null);
    return (
        <FloatingDevicePanel
            key={`${open}:${String(round)}`}
            label={open}
            labelColor="text-lit"
            deviceColor={open === 'Coloured' ? 'var(--color-device-gluten)' : undefined}
            otherSurfaceOwnsEscape={() => false}
            geometry={geometry}
            setGeometry={setGeometry}
            onClose={() => {}}
        >
            Device
        </FloatingDevicePanel>
    );
}

describe('FloatingDevicePanel — what carries over to the next device window', () => {
    let availableWidth = 1568;
    let availableHeight = 868;

    beforeEach(() => {
        availableWidth = 1568;
        availableHeight = 868;
        vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(() => availableWidth);
        vi.spyOn(Element.prototype, 'clientHeight', 'get').mockImplementation(() => availableHeight);
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    function pressOn(role: 'button' | 'separator', name: string, key: string): void {
        fireEvent.keyDown(screen.getByRole(role, { name }), { key });
    }

    function dragHeightHandle(label: string, by: number): void {
        fireEvent.mouseDown(screen.getByRole('separator', { name: `Resize ${label} height` }), {
            button: 0,
            clientY: 500,
        });
        fireEvent.mouseMove(document, { clientY: 500 + by });
        fireEvent.mouseUp(document);
    }

    const DIRECTIONS = [
        { first: 'Coloured', next: 'Plain', firstOpens: { height: 656, top: 106 }, nextHeight: 760 },
        { first: 'Plain', next: 'Coloured', firstOpens: { height: 760, top: 54 }, nextHeight: 656 },
    ] as const;

    const MOVES = [
        {
            by: 'the keyboard',
            left: 194,
            move: (label: string) => {
                fireEvent.keyDown(screen.getByRole('button', { name: `Move ${label} panel` }), { key: 'ArrowRight' });
            },
        },
        {
            by: 'a drag',
            left: 204,
            move: (label: string) => {
                const title = screen.getByRole('button', { name: `Move ${label} panel` });
                mockPointerCapture(title);
                fireEvent.pointerDown(title, { button: 0, pointerId: 1, clientX: 200, clientY: 100 });
                fireEvent.pointerMove(title, { pointerId: 1, clientX: 220, clientY: 100 });
                fireEvent.pointerUp(title, { pointerId: 1 });
            },
        },
    ];

    const MOVES_DOWN = [
        {
            by: 'the keyboard',
            down: 10,
            move: (label: string) => pressOn('button', `Move ${label} panel`, 'ArrowDown'),
        },
        {
            by: 'a drag',
            down: 20,
            move: (label: string) => {
                const title = screen.getByRole('button', { name: `Move ${label} panel` });
                mockPointerCapture(title);
                fireEvent.pointerDown(title, { button: 0, pointerId: 1, clientX: 200, clientY: 100 });
                fireEvent.pointerMove(title, { pointerId: 1, clientX: 200, clientY: 120 });
                fireEvent.pointerUp(title, { pointerId: 1 });
            },
        },
    ];

    const NO_OP_RESIZES = [
        {
            by: 'ArrowDown',
            resize: (label: string) => pressOn('separator', `Resize ${label} height`, 'ArrowDown'),
        },
        { by: 'End', resize: (label: string) => pressOn('separator', `Resize ${label} height`, 'End') },
        { by: 'a pull past the limit', resize: (label: string) => dragHeightHandle(label, 500) },
    ];

    describe.each(DIRECTIONS)('from a $first window to a $next one', ({ first, next, firstOpens, nextHeight }) => {
        it.each(MOVES)('carries the place but no size after a move by $by', ({ left, move }) => {
            const { rerender } = render(<OneGeometry open={first} />);
            move(first);

            rerender(<OneGeometry open={next} />);

            expect(screen.getByRole('dialog', { name: next })).toHaveStyle({
                left: `${left}px`,
                top: `${firstOpens.top}px`,
                width: '1200px',
                height: `${nextHeight}px`,
            });
        });

        it('carries a resized height, and not the width a narrow workspace drew', () => {
            availableWidth = 1000;
            const { rerender } = render(<OneGeometry open={first} />);
            fireEvent.keyDown(screen.getByRole('separator', { name: `Resize ${first} height` }), { key: 'ArrowUp' });

            availableWidth = 1568;
            rerender(<OneGeometry open={next} />);

            expect(screen.getByRole('dialog', { name: next })).toHaveStyle({
                width: '1200px',
                height: `${firstOpens.height - 10}px`,
            });
        });

        it('carries a resized width and leaves the untouched height to the next window', () => {
            const { rerender } = render(<OneGeometry open={first} />);
            fireEvent.keyDown(screen.getByRole('separator', { name: `Resize ${first} width` }), { key: 'ArrowLeft' });

            rerender(<OneGeometry open={next} />);

            expect(screen.getByRole('dialog', { name: next })).toHaveStyle({
                width: '1190px',
                height: `${nextHeight}px`,
            });
        });

        it.each(MOVES)('opens at its own height after a move by $by in a room shorter than both', ({ move }) => {
            availableHeight = 456;
            const { rerender } = render(<OneGeometry open={first} />);
            move(first);

            availableHeight = 868;
            rerender(<OneGeometry open={next} />);

            expect(screen.getByRole('dialog', { name: next })).toHaveStyle({ height: `${nextHeight}px` });
        });

        it('keeps a height set to the other window’s opening height, there and back', () => {
            const { rerender } = render(<OneGeometry open={first} />);
            dragHeightHandle(first, nextHeight - firstOpens.height);

            rerender(<OneGeometry open={next} />);
            pressOn('button', `Move ${next} panel`, 'ArrowRight');
            rerender(<OneGeometry open={first} />);

            expect(screen.getByRole('dialog', { name: first })).toHaveStyle({ height: `${nextHeight}px` });
        });

        it('carries a set height through a move in the other window', () => {
            const { rerender } = render(<OneGeometry open={first} />);
            pressOn('separator', `Resize ${first} height`, 'ArrowUp');

            rerender(<OneGeometry open={next} />);
            pressOn('button', `Move ${next} panel`, 'ArrowRight');
            expect(screen.getByRole('dialog', { name: next })).toHaveStyle({
                height: `${firstOpens.height - 10}px`,
            });
            rerender(<OneGeometry open={first} />);

            expect(screen.getByRole('dialog', { name: first })).toHaveStyle({
                height: `${firstOpens.height - 10}px`,
            });
        });

        it('leaves a height the room shrank unset when only the width is resized', () => {
            availableHeight = 456;
            const { rerender } = render(<OneGeometry open={first} />);
            pressOn('separator', `Resize ${first} width`, 'ArrowLeft');

            availableHeight = 868;
            rerender(<OneGeometry open={next} />);

            expect(screen.getByRole('dialog', { name: next })).toHaveStyle({
                width: '1190px',
                height: `${nextHeight}px`,
            });
        });

        it('counts no height as set when the title drag overwrites a resize made during it', () => {
            const { rerender } = render(<OneGeometry open={first} />);
            const title = screen.getByRole('button', { name: `Move ${first} panel` });
            mockPointerCapture(title);
            fireEvent.pointerDown(title, { button: 0, pointerId: 1, clientX: 200, clientY: 100 });
            fireEvent.pointerMove(title, { pointerId: 1, clientX: 220, clientY: 100 });
            pressOn('separator', `Resize ${first} height`, 'ArrowUp');
            expect(screen.getByRole('dialog', { name: first })).toHaveStyle({
                height: `${firstOpens.height - 10}px`,
            });
            fireEvent.pointerMove(title, { pointerId: 1, clientX: 230, clientY: 100 });
            fireEvent.pointerUp(title, { pointerId: 1 });

            rerender(<OneGeometry open={next} />);

            expect(screen.getByRole('dialog', { name: next })).toHaveStyle({ height: `${nextHeight}px` });
        });

        it('keeps a resize made during a title drag that is released without another move', () => {
            const { rerender } = render(<OneGeometry open={first} />);
            const title = screen.getByRole('button', { name: `Move ${first} panel` });
            mockPointerCapture(title);
            fireEvent.pointerDown(title, { button: 0, pointerId: 1, clientX: 200, clientY: 100 });
            fireEvent.pointerMove(title, { pointerId: 1, clientX: 220, clientY: 100 });
            pressOn('separator', `Resize ${first} height`, 'ArrowUp');
            fireEvent.pointerUp(title, { pointerId: 1 });

            rerender(<OneGeometry open={next} />);

            expect(screen.getByRole('dialog', { name: next })).toHaveStyle({
                height: `${firstOpens.height - 10}px`,
            });
        });

        it.each(NO_OP_RESIZES)('counts no height as set after $by changes nothing in a 456 room', ({ resize }) => {
            availableHeight = 456;
            const { rerender } = render(<OneGeometry open={first} />);
            resize(first);

            availableHeight = 868;
            rerender(<OneGeometry open={next} />);

            expect(screen.getByRole('dialog', { name: next })).toHaveStyle({ height: `${nextHeight}px` });
        });

        // Vertical, because a window that fills a narrow room cannot move sideways.
        it.each(MOVES_DOWN)('leaves a width the room shrank unset through a move by $by', ({ down, move }) => {
            availableWidth = 1000;
            const { rerender } = render(<OneGeometry open={first} />);
            move(first);
            expect(screen.getByRole('dialog', { name: first })).toHaveStyle({ top: `${firstOpens.top + down}px` });

            availableWidth = 1568;
            rerender(<OneGeometry open={next} />);

            expect(screen.getByRole('dialog', { name: next })).toHaveStyle({ width: '1200px' });
        });
    });

    it('opens a plain window at its own height after the same kind opened in a 456 room', () => {
        availableHeight = 456;
        const { rerender } = render(<OneGeometry open="Plain" />);
        expect(screen.getByRole('dialog', { name: 'Plain' })).toHaveStyle({ height: '456px' });

        availableHeight = 868;
        rerender(<OneGeometry open="Plain" round={1} />);

        expect(screen.getByRole('dialog', { name: 'Plain' })).toHaveStyle({ height: '760px' });
    });

    it('leaves the height the room shrank unset after a same-kind move', () => {
        availableHeight = 456;
        const { rerender } = render(<OneGeometry open="Plain" />);
        pressOn('button', 'Move Plain panel', 'ArrowRight');

        availableHeight = 868;
        rerender(<OneGeometry open="Plain" round={1} />);

        expect(screen.getByRole('dialog', { name: 'Plain' })).toHaveStyle({ height: '760px' });
    });

    it('leaves the height the room shrank unset when only the width is resized in the same kind', () => {
        availableHeight = 456;
        const { rerender } = render(<OneGeometry open="Plain" />);
        pressOn('separator', 'Resize Plain width', 'ArrowLeft');

        availableHeight = 868;
        rerender(<OneGeometry open="Plain" round={1} />);

        expect(screen.getByRole('dialog', { name: 'Plain' })).toHaveStyle({
            width: '1190px',
            height: '760px',
        });
    });

    it('opens a plain window at its own width after the same kind opened in a 1000 wide room', () => {
        availableWidth = 1000;
        const { rerender } = render(<OneGeometry open="Plain" />);
        expect(screen.getByRole('dialog', { name: 'Plain' })).toHaveStyle({ width: '1000px' });

        availableWidth = 1568;
        rerender(<OneGeometry open="Plain" round={1} />);

        expect(screen.getByRole('dialog', { name: 'Plain' })).toHaveStyle({ width: '1200px' });
    });

    it('opens a coloured window at its own height after the same kind opened in a 640 room', () => {
        availableHeight = 640;
        const { rerender } = render(<OneGeometry open="Coloured" />);
        expect(screen.getByRole('dialog', { name: 'Coloured' })).toHaveStyle({ height: '640px' });

        availableHeight = 868;
        rerender(<OneGeometry open="Coloured" round={1} />);

        expect(screen.getByRole('dialog', { name: 'Coloured' })).toHaveStyle({ height: '656px' });
    });

    it.each(NO_OP_RESIZES)('counts no height as set after $by changes nothing in a 756 room', ({ resize }) => {
        availableHeight = 756;
        const { rerender } = render(<OneGeometry open="Plain" />);
        resize('Plain');

        rerender(<OneGeometry open="Coloured" />);

        expect(screen.getByRole('dialog', { name: 'Coloured' })).toHaveStyle({ height: '656px' });
    });

    const SHORT_ROOM = [
        { first: 'Plain', next: 'Coloured', nextHeight: 656 },
        { first: 'Coloured', next: 'Plain', nextHeight: 756 },
    ] as const;

    describe.each(SHORT_ROOM)('in a room 756 high, from $first to $next', ({ first, next, nextHeight }) => {
        it.each(MOVES)('opens the next window at its own height after a move by $by', ({ left, move }) => {
            availableHeight = 756;
            const { rerender } = render(<OneGeometry open={first} />);
            move(first);

            rerender(<OneGeometry open={next} />);

            expect(screen.getByRole('dialog', { name: next })).toHaveStyle({
                left: `${left}px`,
                top: '0px',
                height: `${nextHeight}px`,
            });
        });
    });
});

/**
 * Regression guard for #2311: the Bacteria editor once painted over the window's
 * Close Bacteria button, so pointer clicks did nothing while keyboard
 * activation kept working.
 */
describe('FloatingDevicePanel — Bacteria editor containment (#2311)', () => {
    const renderBacteriaPanel = (deviceId: string, onClose: () => void): void => {
        render(
            <FloatingDevicePanel
                label="Bacteria"
                labelColor="text-rose-400"
                deviceColor="var(--color-device-bacteria)"
                otherSurfaceOwnsEscape={() => false}
                geometry={null}
                setGeometry={vi.fn()}
                onClose={onClose}
            >
                <BacteriaPanel deviceId={deviceId} />
            </FloatingDevicePanel>
        );
    };

    it('clicking Close Bacteria fires the close path with the editor held inside the window body', () => {
        const onClose = vi.fn();
        renderBacteriaPanel('dev-2311-click', onClose);

        const closeBtn = screen.getByRole('button', { name: 'Close Bacteria' });
        fireEvent.click(closeBtn);
        expect(onClose).toHaveBeenCalledTimes(1);

        // jsdom lays nothing out, so an overlap cannot render here. This asserts
        // what prevents one: the editor scrolls inside the clipping window body,
        // and the close key is not part of that body.
        const body = screen.getByTestId('floating-device-panel-body');
        expect(body).toHaveClass('overflow-auto');
        expect(body).toContainElement(screen.getByRole('region', { name: 'Bacteria controls' }));
        expect(body).not.toContainElement(closeBtn);
    });

    it('Close Bacteria stays keyboard-operable', () => {
        const onClose = vi.fn();
        renderBacteriaPanel('dev-2311-keyboard', onClose);

        const closeBtn = screen.getByRole('button', { name: 'Close Bacteria' });
        closeBtn.focus();
        // The close key must remain
        // focusable for Enter activation, which the browser synthesizes into
        // the same click jsdom cannot synthesize here.
        expect(closeBtn).toBe(document.activeElement);
        fireEvent.click(closeBtn);
        expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('editor controls keep receiving their own interactions', () => {
        const onClose = vi.fn();
        renderBacteriaPanel('dev-2311-controls', onClose);

        // Containment must not blanket-disable pointer events on the editor.
        const editor = screen.getByRole('region', { name: 'Bacteria controls' });
        expect(getComputedStyle(editor).pointerEvents).not.toBe('none');

        // The tabs on the title row still reach the sections below it.
        fireEvent.click(screen.getByRole('tab', { name: 'Motion' }));
        expect(within(editor).getByRole('group', { name: 'Morph snapshots' })).toBeInTheDocument();
        expect(onClose).not.toHaveBeenCalled();
    });
});
