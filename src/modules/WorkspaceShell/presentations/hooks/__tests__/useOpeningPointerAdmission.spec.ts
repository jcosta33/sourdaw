import { cleanup, render, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { useOpeningPointerAdmission } from '../useOpeningPointerAdmission';

const openingPointer = { x: 40, y: 60, pointerType: 'mouse' };

function pointer(type: string, overrides: PointerEventInit = {}): PointerEvent {
    return new PointerEvent(type, {
        cancelable: true,
        pointerType: 'mouse',
        pointerId: 7,
        isPrimary: true,
        clientX: openingPointer.x,
        clientY: openingPointer.y,
        ...overrides,
    });
}

// jsdom creates untrusted input. Model trusted delivery to the capture listener
// while leaving native event identity, flags, and cancellation on the original event.
function deliveredEvent(event: Event, target: Node, isTrusted: boolean): Event {
    return new Proxy(event, {
        get(original, property): unknown {
            if (property === 'target') {
                return target;
            }
            if (property === 'isTrusted') {
                return isTrusted;
            }
            if (property === 'preventDefault') {
                return original.preventDefault.bind(original);
            }
            if (property === 'stopPropagation') {
                return original.stopPropagation.bind(original);
            }
            return Reflect.get(original, property, original);
        },
    });
}

function setup() {
    const { container } = render(null);
    const dialog = document.createElement('div');
    const control = document.createElement('button');
    const outside = document.createElement('button');
    dialog.append(control);
    container.append(dialog, outside);

    const browserWindow: Window = window;
    const addListener = vi.spyOn(browserWindow, 'addEventListener');
    const dialogRef = { current: dialog };
    const hook = renderHook(({ point }) => useOpeningPointerAdmission(dialogRef, point), {
        initialProps: { point: openingPointer },
    });

    function registered(type: string) {
        const registration = addListener.mock.calls.findLast(([name]) => name === type);
        const listener = registration?.[1];
        const options = registration?.[2];
        if (typeof listener !== 'function' || typeof options !== 'object' || !options.signal) {
            throw new Error(`Missing signal-bound ${type} listener`);
        }
        expect(options.capture).toBe(true);
        return { listener, signal: options.signal };
    }

    function deliver(event: Event, target: Node = control, isTrusted = true): Event {
        const { listener, signal } = registered(event.type);
        if (!signal.aborted) {
            listener.call(browserWindow, deliveredEvent(event, target, isTrusted));
        }
        return event;
    }

    return { ...hook, control, outside, deliver, signal: () => registered('pointerdown').signal };
}

function expectSuppressed(event: Event): void {
    expect(event.defaultPrevented).toBe(true);
    expect(event.cancelBubble).toBe(true);
}

function expectAdmitted(event: Event): void {
    expect(event.defaultPrevented).toBe(false);
    expect(event.cancelBubble).toBe(false);
}

afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
});

it('blocks only a trusted primary press in the editor at the opening point', () => {
    const { deliver, control, outside, signal } = setup();

    expectAdmitted(deliver(pointer('pointerdown'), outside));
    expectAdmitted(deliver(pointer('pointerdown'), control, false));
    expectAdmitted(deliver(pointer('pointerdown', { isPrimary: false })));
    expectAdmitted(deliver(pointer('pointerdown', { button: 2 })));
    expectSuppressed(deliver(pointer('pointerdown')));
    expect(signal().aborted).toBe(false);
});

it('blocks the original press through drift and its matching release, click, and double click', () => {
    const { deliver, outside, signal } = setup();
    expectSuppressed(deliver(pointer('pointerdown')));
    expectAdmitted(deliver(pointer('pointermove', { clientX: 46 })));
    expect(signal().aborted).toBe(false);

    expectAdmitted(deliver(pointer('pointerup', { pointerId: 8 })));
    expectAdmitted(deliver(pointer('click', { pointerId: 8, detail: 2 })));
    expectAdmitted(deliver(new MouseEvent('click', { cancelable: true, detail: 0 })));
    expectSuppressed(deliver(pointer('pointerup', { clientX: 46 })));
    expectSuppressed(deliver(pointer('click', { clientX: 46, detail: 2 })));
    expectAdmitted(deliver(new MouseEvent('dblclick', { cancelable: true, detail: 2 }), outside));
    expect(signal().aborted).toBe(false);

    expectSuppressed(deliver(new MouseEvent('dblclick', { cancelable: true, detail: 2 })));
    expect(signal().aborted).toBe(true);
    expectAdmitted(deliver(pointer('pointerdown')));
});

it('matches a legacy mouse click only after release and then removes idle listeners', () => {
    const { deliver, signal } = setup();
    expectSuppressed(deliver(pointer('pointerdown')));
    expectAdmitted(deliver(pointer('pointermove', { clientX: 46 })));
    expectAdmitted(deliver(new MouseEvent('click', { cancelable: true, detail: 1 })));
    expectSuppressed(deliver(pointer('pointerup', { clientX: 46 })));
    expectSuppressed(deliver(new MouseEvent('click', { cancelable: true, detail: 1 })));
    expect(signal().aborted).toBe(true);
});

it('drains an intercepted press on matching pointer cancellation', () => {
    const { deliver, signal } = setup();
    expectSuppressed(deliver(pointer('pointerdown')));
    expectAdmitted(deliver(pointer('pointermove', { clientX: 46 })));

    expectAdmitted(deliver(pointer('pointercancel', { pointerId: 8 })));
    expect(signal().aborted).toBe(false);
    expectAdmitted(deliver(pointer('pointercancel')));
    expect(signal().aborted).toBe(true);
    expectAdmitted(deliver(pointer('click', { detail: 1 })));
});

it.each([
    ['another position', { clientX: 46 }],
    ['another pointer type', { pointerType: 'touch', pointerId: 8 }],
] satisfies [string, PointerEventInit][])('admits a new press from %s after release', (_label, overrides) => {
    const { deliver, signal } = setup();
    expectSuppressed(deliver(pointer('pointerdown')));
    expectSuppressed(deliver(pointer('pointerup')));

    expectAdmitted(deliver(pointer('pointerdown', overrides)));
    expect(signal().aborted).toBe(true);
    expectAdmitted(deliver(pointer('click', { ...overrides, detail: 1 })));
});

it('aborts listeners on replacement, blur, and unmount', () => {
    const { deliver, rerender, signal, unmount } = setup();
    const initial = signal();
    expectSuppressed(deliver(pointer('pointerdown')));

    const replacementPoint = { ...openingPointer, x: 46 };
    rerender({ point: replacementPoint });
    const replacement = signal();
    expect(initial.aborted).toBe(true);
    expect(replacement.aborted).toBe(false);
    expectSuppressed(deliver(pointer('pointerdown', { clientX: replacementPoint.x })));

    window.dispatchEvent(new Event('blur'));
    expect(replacement.aborted).toBe(true);
    expectAdmitted(deliver(pointer('pointerdown', { clientX: replacementPoint.x })));

    const reopenedPoint = { ...openingPointer, y: 66 };
    rerender({ point: reopenedPoint });
    const beforeUnmount = signal();
    expect(beforeUnmount.aborted).toBe(false);
    expectSuppressed(deliver(pointer('pointerdown', { clientY: reopenedPoint.y })));
    unmount();
    expect(beforeUnmount.aborted).toBe(true);
});
