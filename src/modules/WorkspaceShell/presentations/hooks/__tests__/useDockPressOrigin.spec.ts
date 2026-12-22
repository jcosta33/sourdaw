import { cleanup, render, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { useDockPressOrigin } from '../useDockPressOrigin';

import { deliverToCaptureListeners } from './helpers/trustedPointerDelivery';

// The dock covers y 500..700, and every press lands in that band unless a case says otherwise.
const point = { clientX: 100, clientY: 600 };

type Press = {
    at: number;
    clientX?: number;
    clientY?: number;
    pointerType?: string;
    pointerId?: number;
    button?: number;
    buttons?: number;
    isPrimary?: boolean;
    isTrusted?: boolean;
    detail?: number;
};

function rect(top: number): DOMRect {
    return { x: 0, y: top, top, left: 0, width: 800, height: 200, right: 800, bottom: top + 200, toJSON: () => ({}) };
}

function inputEvent(type: string, init: PointerEventInit): MouseEvent {
    if (type.startsWith('pointer')) {
        return new PointerEvent(type, { pointerType: 'mouse', pointerId: 1, isPrimary: true, ...init });
    }
    if (type === 'click') {
        return new PointerEvent(type, { pointerType: 'mouse', pointerId: 1, ...init });
    }
    return new MouseEvent(type, init);
}

function setup() {
    const { container } = render(null);
    const outside = document.createElement('button');
    const portalled = document.createElement('button');
    const surface = document.createElement('div');
    const control = document.createElement('button');
    surface.append(control);
    container.append(outside, portalled);

    const addListener = vi.spyOn(window, 'addEventListener');
    const surfaceRef: { current: HTMLDivElement | null } = { current: null };
    const hook = renderHook(() => useDockPressOrigin(surfaceRef));
    const bounds = vi.spyOn(surface, 'getBoundingClientRect');

    function mountDock(top = 500): void {
        bounds.mockReturnValue(rect(top));
        container.append(surface);
        surfaceRef.current = surface;
    }

    function deliver(type: string, target: Node, press: Press): Event {
        const { at, isTrusted, detail = 1, ...overrides } = press;
        const init = { cancelable: true, detail, ...point, ...overrides };
        return deliverToCaptureListeners(addListener, inputEvent(type, init), target, { isTrusted, timeStamp: at });
    }

    // One whole press and release, returning the events a dock handler would act on.
    function tap(target: Node, press: Press) {
        const pointerdown = deliver('pointerdown', target, { ...press, detail: 0 });
        const mousedown = deliver('mousedown', target, press);
        deliver('pointerup', target, { ...press, detail: 0 });
        const click = deliver('click', target, press);
        return { pointerdown, mousedown, click };
    }

    return { ...hook, addListener, outside, portalled, control, mountDock, deliver, tap };
}

function expectSuppressed(...events: Event[]): void {
    for (const event of events) {
        expect([event.type, event.defaultPrevented, event.cancelBubble]).toEqual([event.type, true, true]);
    }
}

function expectAdmitted(...events: Event[]): void {
    for (const event of events) {
        expect([event.type, event.defaultPrevented, event.cancelBubble]).toEqual([event.type, false, false]);
    }
}

afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
});

describe('a second press on a dock that the first press was not over', () => {
    it.each([
        ['mouse at the same point', 'mouse', 0, 0],
        ['mouse 3 px away', 'mouse', 3, 0],
        ['mouse 5 px away', 'mouse', 5, 0],
        ['mouse 5 px lower', 'mouse', 0, 5],
        ['pen 5 px away', 'pen', 5, 0],
        ['touch 15 px away', 'touch', 15, 0],
        ['touch 20 px away', 'touch', 20, 0],
        ['touch 20 px lower', 'touch', 0, 20],
    ])('suppresses its pointerdown, click and dblclick when the dock mounts in between: %s', (_case, type, dx, dy) => {
        const { tap, deliver, outside, control, mountDock } = setup();
        tap(outside, { at: 1000, pointerType: type });
        mountDock();

        const second = {
            at: 1200,
            pointerType: type,
            pointerId: 2,
            clientX: point.clientX + dx,
            clientY: point.clientY + dy,
            detail: 2,
        };
        const pointerdown = deliver('pointerdown', control, { ...second, detail: 0 });
        const pointerup = deliver('pointerup', control, { ...second, detail: 0 });
        const click = deliver('click', control, second);
        const doubleClick = deliver('dblclick', control, second);

        expectSuppressed(pointerdown, pointerup, click, doubleClick);
    });

    it('suppresses the click of a prompt second press that the browser counts as a single click', () => {
        const { tap, outside, control, mountDock } = setup();
        tap(outside, { at: 1000, pointerType: 'touch' });
        mountDock();

        const { click } = tap(control, {
            at: 1200,
            pointerType: 'touch',
            pointerId: 2,
            clientX: point.clientX + 15,
        });

        expectSuppressed(click);
    });

    it('holds back the moves of a blocked touch press until it is released', () => {
        const { tap, deliver, outside, control, mountDock } = setup();
        tap(outside, { at: 1000, pointerType: 'touch' });
        mountDock();
        const second = { at: 1200, pointerType: 'touch', pointerId: 2 };
        const drag = { ...second, at: 1250, clientX: point.clientX + 40, buttons: 1 };
        deliver('pointerdown', control, second);

        expectSuppressed(deliver('pointermove', control, drag), deliver('pointermove', control, drag));
        expectAdmitted(deliver('pointermove', control, { ...drag, pointerId: 3 }));
        expectAdmitted(deliver('pointermove', outside, drag));
        deliver('pointerup', control, drag);
        expectAdmitted(deliver('pointermove', control, drag));
    });

    it('admits the moves once one shows the primary button is up and no release arrived', () => {
        const { tap, deliver, outside, control, mountDock } = setup();
        tap(outside, { at: 1000 });
        mountDock();
        deliver('pointerdown', control, { at: 1200 });

        expectAdmitted(deliver('pointermove', control, { at: 1300, buttons: 0 }));
        expectAdmitted(deliver('pointermove', control, { at: 1350, buttons: 1 }));
    });

    it.each([
        ['an untrusted', { isTrusted: false }],
        ['a second-finger', { isPrimary: false }],
        ['a right-button', { button: 2 }],
    ])('still blocks the prompt second press after %s press in between', (_case, overrides) => {
        const { tap, deliver, outside, control, mountDock } = setup();
        tap(outside, { at: 1000 });
        mountDock();
        deliver('pointerdown', control, { at: 1100, clientX: 400, ...overrides });

        expectSuppressed(deliver('pointerdown', control, { at: 1200 }));
    });

    it('suppresses it when the dock was mounted elsewhere and grows under the pointer', () => {
        const { tap, outside, control, mountDock } = setup();
        mountDock(650);
        tap(outside, { at: 1000 });
        mountDock(500);

        const { pointerdown, click } = tap(control, { at: 1200, detail: 2 });

        expectSuppressed(pointerdown, click);
    });

    it('blocks further fast presses and admits one after a pause', () => {
        const { tap, outside, control, mountDock } = setup();
        tap(outside, { at: 1000 });
        mountDock();
        tap(control, { at: 1200, detail: 2 });

        expectSuppressed(tap(control, { at: 1400, detail: 3 }).pointerdown);
        expectSuppressed(tap(control, { at: 1900, detail: 4 }).pointerdown);
        const after = tap(control, { at: 2401 });
        expectAdmitted(after.pointerdown, after.mousedown, after.click);
    });

    it('suppresses the counted mouse events of a slow double-click but not its pointerdown', () => {
        const { tap, deliver, outside, control, mountDock } = setup();
        tap(outside, { at: 1000 });
        mountDock();

        const slow = tap(control, { at: 1800, detail: 2 });
        expectAdmitted(slow.pointerdown);
        expectSuppressed(slow.mousedown, slow.click, deliver('dblclick', control, { at: 1800, detail: 2 }));

        const next = tap(control, { at: 3000 });
        expectAdmitted(next.pointerdown, next.mousedown, next.click);
        const repeat = tap(control, { at: 3100, detail: 2 });
        expectAdmitted(repeat.pointerdown, repeat.mousedown, repeat.click);
        expectAdmitted(deliver('dblclick', control, { at: 3100, detail: 2 }));
    });
});

describe('admitted input', () => {
    it.each(['mouse', 'touch'])('admits a %s double-click wholly inside the dock', (pointerType) => {
        const { tap, deliver, control, mountDock } = setup();
        mountDock();

        const first = tap(control, { at: 1000, pointerType });
        const second = tap(control, { at: 1200, pointerType, pointerId: 2, detail: 2 });
        const doubleClick = deliver('dblclick', control, { at: 1200, detail: 2 });

        expectAdmitted(first.pointerdown, first.mousedown, first.click);
        expectAdmitted(second.pointerdown, second.mousedown, second.click, doubleClick);
    });

    it.each([
        ['more than 500 ms later at the same point', 'mouse', { at: 1501 }],
        ['6 px to the right with a mouse', 'mouse', { at: 1200, clientX: point.clientX + 6 }],
        ['6 px to the left with a mouse', 'mouse', { at: 1200, clientX: point.clientX - 6 }],
        ['6 px lower with a mouse', 'mouse', { at: 1200, clientY: point.clientY + 6 }],
        ['6 px higher with a mouse', 'mouse', { at: 1200, clientY: point.clientY - 6 }],
        ['15 px away with a mouse', 'mouse', { at: 1200, clientX: point.clientX + 15 }],
        ['6 px away with a pen', 'pen', { at: 1200, clientX: point.clientX + 6, pointerType: 'pen' }],
        ['21 px away by touch', 'touch', { at: 1200, clientX: point.clientX + 21, pointerType: 'touch' }],
        ['with another pointer type', 'mouse', { at: 1200, pointerType: 'pen' }],
    ])('admits a single press %s', (_case, firstPointerType, press: Press) => {
        const { tap, outside, control, mountDock } = setup();
        tap(outside, { at: 1000, pointerType: firstPointerType });
        mountDock();

        const { pointerdown, mousedown, click } = tap(control, press);

        expectAdmitted(pointerdown, mousedown, click);
    });

    // The dock's top edge is y 500: the first press misses it, the second is already over it.
    it.each([
        ['mouse', 498, 502],
        ['touch', 493, 508],
    ])('admits a prompt %s press on a still dock after a press just above it', (pointerType, first, second) => {
        const { tap, outside, control, mountDock } = setup();
        mountDock();
        tap(outside, { at: 1000, pointerType, clientY: first });

        const { pointerdown, mousedown, click } = tap(control, {
            at: 1200,
            pointerType,
            pointerId: 2,
            clientY: second,
            detail: 2,
        });

        expectAdmitted(pointerdown, mousedown, click);
    });

    it('admits the counted mouse events of a slow second press on a still dock after a press just above it', () => {
        const { tap, deliver, outside, control, mountDock } = setup();
        mountDock();
        tap(outside, { at: 1000, clientY: 498 });

        const second = { at: 1800, clientY: 502, detail: 2 };
        const { mousedown, click } = tap(control, second);

        expectAdmitted(mousedown, click, deliver('dblclick', control, second));
    });

    it('admits a prompt press after a press on a portalled element drawn over the dock', () => {
        const { tap, portalled, control, mountDock } = setup();
        mountDock();
        tap(portalled, { at: 1000 });

        const { pointerdown, mousedown, click } = tap(control, { at: 1200, detail: 2 });

        expectAdmitted(pointerdown, mousedown, click);
    });

    it.each([
        ['a secondary button press', { button: 2 }, 'control'],
        ['an untrusted press', { isTrusted: false }, 'control'],
        ['a second finger', { isPrimary: false }, 'control'],
        ['a press outside the dock', {}, 'outside'],
    ] satisfies [string, Partial<Press>, string][])('admits %s', (_case, overrides, where) => {
        const { deliver, outside, control, mountDock, tap } = setup();
        tap(outside, { at: 1000 });
        mountDock();
        const target = where === 'control' ? control : outside;

        expectAdmitted(deliver('pointerdown', target, { at: 1200, ...overrides }));
    });

    it('delivers the moves of an admitted press', () => {
        const { deliver, control, mountDock } = setup();
        mountDock();
        deliver('pointerdown', control, { at: 1000, pointerType: 'touch' });

        expectAdmitted(deliver('pointermove', control, { at: 1050, pointerType: 'touch', buttons: 1 }));
    });

    it.each([
        ['a pointerup but no click', ['pointerup']],
        ['neither a pointerup nor a click', []],
    ])('admits a later press reusing the pointer of a blocked press that got %s', (_case, releaseEvents) => {
        const { tap, deliver, outside, control, mountDock } = setup();
        tap(outside, { at: 1000, pointerType: 'touch' });
        mountDock();
        const blocked = { at: 1200, pointerType: 'touch', pointerId: 2 };
        deliver('pointerdown', control, blocked);
        for (const type of releaseEvents) {
            deliver(type, control, blocked);
        }

        const { pointerdown, click } = tap(control, { ...blocked, at: 2000 });

        expectAdmitted(pointerdown, click);
    });

    it('admits a keyboard click on a dock control right after an outside press', () => {
        const { tap, deliver, outside, control, mountDock } = setup();
        tap(outside, { at: 1000 });
        mountDock();

        expectAdmitted(deliver('click', control, { at: 1100, detail: 0 }));
    });
});

it('removes its listeners on unmount', () => {
    const { tap, outside, control, mountDock, addListener, unmount } = setup();
    tap(outside, { at: 1000 });
    mountDock();

    unmount();

    const signals = addListener.mock.calls.flatMap(([, , options]) =>
        typeof options === 'object' && options.signal ? [options.signal] : []
    );
    expect(signals.length).toBeGreaterThan(0);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    expectAdmitted(tap(control, { at: 1200 }).pointerdown);
});
