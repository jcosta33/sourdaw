import { createContext, type KeyboardEvent, type ReactElement, use, useState } from 'react';

import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DevicePanelHeaderSlots } from '#/components/daw/DevicePanelHeader';
import { DevicePresetSlot } from '#/components/daw/DevicePresetSlot';

import { FloatingDevicePanel, type DevicePanelGeometry } from '../FloatingDevicePanel';

const BankContext = createContext('no bank');
const PRESETS = ['Drum Bus', 'Vocal Glue'];

function PresetName({ index, onStep }: { index: number; onStep: () => void }): ReactElement {
    const bank = use(BankContext);
    return (
        <DevicePresetSlot
            name={`${bank}: ${PRESETS[index]}`}
            onPrevious={onStep}
            onNext={onStep}
            previousLabel="Previous preset"
            nextLabel="Next preset"
        />
    );
}

function Menu(): ReactElement {
    const [open, setOpen] = useState(false);

    function closeOnEscape(event: KeyboardEvent<HTMLButtonElement>): void {
        if (open && event.key === 'Escape') {
            event.preventDefault();
            setOpen(false);
        }
    }

    return (
        <button aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(true)} onKeyDown={closeOnEscape}>
            Routing
        </button>
    );
}

function Panel(): ReactElement {
    const [index, setIndex] = useState(0);
    const [presses, setPresses] = useState(0);
    return (
        <BankContext value="Factory">
            <div onClick={() => setPresses((count) => count + 1)}>
                <DevicePanelHeaderSlots
                    preset={<PresetName index={index} onStep={() => setIndex((current) => 1 - current)} />}
                    actions={
                        <>
                            <button>Delta</button>
                            <Menu />
                        </>
                    }
                />
                <output aria-label="Panel presses">{presses}</output>
                <button>Body control</button>
            </div>
        </BankContext>
    );
}

function Workspace(): ReactElement {
    const [open, setOpen] = useState(false);
    const [shown, setShown] = useState(true);
    const [geometry, setGeometry] = useState<DevicePanelGeometry | null>(null);
    return (
        <>
            <main id="main-content" tabIndex={-1}>
                Timeline
            </main>
            <button onClick={() => setOpen(true)}>Open editor</button>
            <button onClick={() => setShown(false)}>Drop panel</button>
            {open ? (
                <FloatingDevicePanel
                    label="Gluten"
                    labelColor="text-lit"
                    borderColor="border-lit"
                    deviceColor="var(--color-device-gluten)"
                    otherSurfaceOwnsEscape={() => false}
                    geometry={geometry}
                    setGeometry={setGeometry}
                    onClose={() => setOpen(false)}
                >
                    {shown ? <Panel /> : null}
                </FloatingDevicePanel>
            ) : null}
        </>
    );
}

function openEditor(): HTMLElement {
    render(<Workspace />);
    const opener = screen.getByRole('button', { name: 'Open editor' });
    opener.focus();
    fireEvent.click(opener);
    return screen.getByRole('dialog', { name: 'Gluten' });
}

/** The order Tab visits them: document order, as long as no control sets a positive tab index. */
function tabStops(dialog: HTMLElement): HTMLElement[] {
    const stops = Array.from(
        dialog.querySelectorAll<HTMLElement>('button, input, select, textarea, a[href], [tabindex]')
    );
    expect(stops.filter((stop) => stop.tabIndex > 0)).toEqual([]);
    return stops.filter((stop) => stop.tabIndex === 0);
}

const pressEscape = (): void => {
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape', code: 'Escape' });
};

function mockWorkspaceSize(): void {
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(1568);
    vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(868);
}

describe('FloatingDevicePanel device window row', () => {
    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    it('draws the slots in the window row, outside the panel body, with the panel state and context', () => {
        const dialog = openEditor();
        const body = screen.getByTestId('floating-device-panel-body');
        const next = within(dialog).getByRole('button', { name: 'Next preset' });

        expect(body).not.toContainElement(next);
        expect(body).not.toContainElement(screen.getByRole('button', { name: 'Delta' }));
        expect(screen.getByText('Factory: Drum Bus')).toBeInTheDocument();
        fireEvent.click(next);
        expect(screen.getByText('Factory: Vocal Glue')).toBeInTheDocument();
        // A React click in the row still reaches the panel that drew the control.
        expect(screen.getByRole('status', { name: 'Panel presses' })).toHaveTextContent('1');
    });

    it('takes the slots out of the row when their panel leaves', () => {
        openEditor();

        fireEvent.click(screen.getByRole('button', { name: 'Drop panel' }));

        expect(screen.queryByRole('button', { name: 'Next preset' })).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Delta' })).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Close Gluten' })).toBeInTheDocument();
    });

    it('orders the Tab stops move, preset, actions and close before the panel body', () => {
        const dialog = openEditor();

        expect(tabStops(dialog).map((stop) => stop.getAttribute('aria-label') ?? stop.textContent)).toEqual([
            'Move Gluten panel',
            'Previous preset',
            'Next preset',
            'Delta',
            'Routing',
            'Close Gluten',
            'Body control',
            'Resize Gluten width',
            'Resize Gluten height',
        ]);
    });

    it('marks the window in the device colour it is given', () => {
        openEditor();

        expect(screen.getByTestId('floating-device-panel-mark').style.backgroundColor).toBe(
            'var(--color-device-gluten)'
        );
    });

    it('draws Close as the 28px panel key with a 15px cross', () => {
        openEditor();
        const close = screen.getByRole('button', { name: 'Close Gluten' });

        expect(close).toHaveAttribute('data-size', 'icon-panel');
        expect(close).toHaveClass('size-7', 'mb-px', 'ml-2', 'self-center');
        expect(close).toHaveClass("[&_svg:not([class*='size-'])]:size-[15px]");
        expect(close.querySelector('svg')?.getAttribute('class')).not.toMatch(/(^|\s)size-/u);
    });

    it('lets the pointer through a slot group and gives it to the controls and Close', () => {
        openEditor();
        const presetRoot = screen.getByRole('button', { name: 'Previous preset' }).parentElement;

        for (const control of [presetRoot, screen.getByRole('button', { name: 'Delta' })]) {
            expect(control?.parentElement).toHaveClass('pointer-events-none', '[&>*]:pointer-events-auto');
        }
        expect(screen.getByRole('button', { name: 'Close Gluten' })).toHaveClass('pointer-events-auto');

        const slots = screen.getByTestId('floating-device-panel-slots');
        expect(slots.parentElement).toHaveClass('pointer-events-none');
        for (const area of [slots, ...slots.querySelectorAll('[data-header-host]')]) {
            expect(area).not.toHaveClass('pointer-events-auto');
        }
        expect(slots).toHaveClass('@max-[640px]/device-window:has-[[data-header-host]>*]:pointer-events-auto');
    });

    it('takes the pointer on the slot area only while it has something to scroll', () => {
        const observed = new Map<() => void, Element[]>();
        vi.stubGlobal(
            'ResizeObserver',
            class {
                measure: () => void;
                constructor(measure: () => void) {
                    this.measure = measure;
                }
                observe(element: Element) {
                    observed.set(this.measure, [...(observed.get(this.measure) ?? []), element]);
                }
                disconnect() {
                    observed.delete(this.measure);
                }
            }
        );
        openEditor();
        const slots = screen.getByTestId('floating-device-panel-slots');
        let contentHeight = 34;
        Object.defineProperty(slots, 'clientHeight', { get: () => 34 });
        Object.defineProperty(slots, 'scrollHeight', { get: () => contentHeight });
        // Slot content that grows or shrinks resizes its host while the scroller keeps its size.
        const resizeTo = (height: number): void => {
            contentHeight = height;
            act(() => {
                for (const [measure, elements] of observed) {
                    if (elements.some((element) => element.matches('[data-header-host]'))) {
                        measure();
                    }
                }
            });
        };

        resizeTo(34);
        expect(slots).not.toHaveClass('pointer-events-auto');
        resizeTo(96);
        expect(slots).toHaveClass('pointer-events-auto');
        resizeTo(34);
        expect(slots).not.toHaveClass('pointer-events-auto');
    });

    it('keeps close outside the element that scrolls the slot controls', () => {
        openEditor();
        const slots = screen.getByTestId('floating-device-panel-slots');

        expect(slots).toContainElement(screen.getByRole('button', { name: 'Next preset' }));
        expect(slots).toContainElement(screen.getByRole('button', { name: 'Delta' }));
        expect(slots).not.toContainElement(screen.getByRole('button', { name: 'Close Gluten' }));
    });

    it('moves the window from the move control behind the row and not from a slot control', () => {
        mockWorkspaceSize();
        const dialog = openEditor();
        const move = screen.getByRole('button', { name: 'Move Gluten panel' });
        const capture = vi.fn();
        move.setPointerCapture = capture;
        move.hasPointerCapture = () => false;

        for (const name of ['Next preset', 'Delta']) {
            const control = screen.getByRole('button', { name });
            fireEvent.pointerDown(control, { button: 0, pointerId: 1, clientX: 200, clientY: 100 });
            fireEvent.pointerMove(control, { pointerId: 1, clientX: 220, clientY: 120 });
            fireEvent.pointerUp(control, { pointerId: 1 });
        }
        expect(capture).not.toHaveBeenCalled();
        expect(dialog).toHaveStyle({ left: '184px', top: '54px' });

        fireEvent.pointerDown(move, { button: 0, pointerId: 2, clientX: 200, clientY: 100 });
        fireEvent.pointerMove(move, { pointerId: 2, clientX: 220, clientY: 120 });
        fireEvent.pointerUp(move, { pointerId: 2 });
        expect(dialog).toHaveStyle({ left: '204px', top: '74px' });
        // jsdom cannot hit-test, so this pins what lets a press on the mark or name reach the move control.
        expect(screen.getByTestId('floating-device-panel-mark')).toHaveClass('pointer-events-none');
        expect(within(dialog).getByText('Gluten')).toHaveClass('pointer-events-none');
    });

    it.each(['Previous preset', 'Delta', 'Routing'])(
        'closes on Escape from %s and returns focus to the opener',
        (name) => {
            openEditor();
            screen.getByRole('button', { name }).focus();

            pressEscape();

            expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
            expect(screen.getByRole('button', { name: 'Open editor' })).toHaveFocus();
        }
    );

    it('leaves Escape to an open menu in the row, then closes on the next one', () => {
        openEditor();
        const trigger = screen.getByRole('button', { name: 'Routing' });
        trigger.focus();
        fireEvent.click(trigger);
        expect(trigger).toHaveAttribute('aria-expanded', 'true');

        pressEscape();
        expect(trigger).toHaveAttribute('aria-expanded', 'false');
        expect(screen.getByRole('dialog', { name: 'Gluten' })).toBeInTheDocument();

        pressEscape();
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
});

function SlotPanel({ preset }: { preset?: false }): ReactElement {
    return <DevicePanelHeaderSlots preset={preset} actions={<button>Delta</button>} />;
}

function renderWindow(children: ReactElement, deviceColor?: string): HTMLElement {
    render(
        <FloatingDevicePanel
            label="Gluten"
            labelColor="text-lit"
            borderColor="border-lit"
            deviceColor={deviceColor}
            otherSurfaceOwnsEscape={() => false}
            geometry={null}
            setGeometry={() => {}}
            onClose={() => {}}
        >
            {children}
        </FloatingDevicePanel>
    );
    return screen.getByRole('dialog', { name: 'Gluten' });
}

describe('FloatingDevicePanel window slots', () => {
    it('leaves the slots in the panel body of a window without a device colour', () => {
        renderWindow(<Panel />);
        const body = screen.getByTestId('floating-device-panel-body');

        for (const name of ['Previous preset', 'Next preset', 'Delta', 'Routing']) {
            expect(body).toContainElement(screen.getByRole('button', { name }));
        }
        expect(screen.getByRole('button', { name: 'Move Gluten panel' })).toHaveTextContent('Gluten');
        expect(screen.queryByTestId('floating-device-panel-mark')).not.toBeInTheDocument();
    });

    it.each([
        { slots: 'actions only', preset: undefined },
        { slots: 'a false preset', preset: false as const },
    ])('leaves the preset place empty for $slots', ({ preset }) => {
        const dialog = renderWindow(<SlotPanel preset={preset} />, 'var(--color-device-gluten)');
        const [presetHost, actionsHost] = dialog.querySelectorAll('[data-header-host]');

        expect(actionsHost).toContainElement(screen.getByRole('button', { name: 'Delta' }));
        expect(presetHost?.children).toHaveLength(0);
    });
});
