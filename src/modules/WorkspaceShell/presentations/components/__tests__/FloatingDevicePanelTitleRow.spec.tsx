import { createContext, type KeyboardEvent, Profiler, type ReactElement, use, useState } from 'react';

import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DevicePanelHeaderSlots } from '#/components/daw/DevicePanelHeader';
import { DevicePresetSlot } from '#/components/daw/DevicePresetSlot';

import { FloatingDevicePanel, type DevicePanelGeometry } from '../FloatingDevicePanel';

const BankContext = createContext('no bank');
const PRESETS = ['Drum Bus', 'Vocal Glue'] as const;
type PresetIndex = 0 | 1;

function PresetName({ index, onStep }: { index: PresetIndex; onStep: () => void }): ReactElement {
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
    const [index, setIndex] = useState<PresetIndex>(0);
    const [presses, setPresses] = useState(0);
    return (
        <BankContext value="Factory">
            <div onClick={() => setPresses((count) => count + 1)}>
                <DevicePanelHeaderSlots
                    preset={<PresetName index={index} onStep={() => setIndex((current) => (current === 0 ? 1 : 0))} />}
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

const scroller = (slot: 'preset' | 'actions'): HTMLElement =>
    screen.getByTestId(`floating-device-panel-${slot}-scroller`);

/** Stands in for layout: returns a way to report that the elements matching a selector changed size. */
function stubResizeObserver(): (selector: string) => void {
    const observed = new Map<() => void, Element[]>();
    vi.stubGlobal(
        'ResizeObserver',
        class {
            measure: () => void;
            constructor(measure: () => void) {
                this.measure = measure;
            }
            observe(element: Element) {
                const elements = observed.get(this.measure) ?? [];
                observed.set(this.measure, [...elements, element]);
            }
            disconnect() {
                observed.delete(this.measure);
            }
        }
    );
    return (selector) => {
        act(() => {
            for (const [measure, elements] of observed) {
                if (elements.some((element) => element.matches(selector))) {
                    measure();
                }
            }
        });
    };
}

/**
 * Sizes the workspace the window is fitted into, which makes the window that wide up to its 1200 default,
 * and lets it be changed while open. Inside the window an element reads what a browser would give the row:
 * the width within the window's borders, or only the row's padding before the window has its width.
 */
function mockWidth(initial: number): { resizeTo: (width: number) => void } {
    const resize = stubResizeObserver();
    let width = initial;
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(function (this: Element) {
        const dialog = this.closest<HTMLElement>('[role="dialog"]');
        if (!dialog) {
            return width;
        }
        const windowWidth = Number.parseFloat(dialog.style.width) || 0;
        return windowWidth > 0 ? windowWidth - 2 : 22;
    });
    vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(868);
    return {
        resizeTo: (next) => {
            width = next;
            resize('*');
        },
    };
}

const tabStopNames = (dialog: HTMLElement): string[] =>
    tabStops(dialog).map((stop) => stop.getAttribute('aria-label') ?? stop.textContent);

const WIDE_ROW = ['Move Gluten panel', 'Previous preset', 'Next preset', 'Delta', 'Routing', 'Close Gluten'];
const NARROW_ROW = ['Move Gluten panel', 'Delta', 'Routing', 'Close Gluten', 'Previous preset', 'Next preset'];
const rowOf = (dialog: HTMLElement): string[] => tabStopNames(dialog).slice(0, WIDE_ROW.length);

describe('FloatingDevicePanel device window row in two lines', () => {
    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    it.each([
        { width: 320, order: NARROW_ROW },
        { width: 641, order: NARROW_ROW },
        { width: 642, order: WIDE_ROW },
        { width: 1200, order: WIDE_ROW },
    ])('orders the row of a window $width wide when it opens', ({ width, order }) => {
        mockWidth(width);
        const dialog = openEditor();

        expect(dialog).toHaveStyle({ width: `${width}px` });
        expect(rowOf(dialog)).toEqual(order);
    });

    it('never draws two lines on the way to opening a wide window', () => {
        mockWidth(1200);
        const drawnInTwoLines: boolean[] = [];
        // Called at each commit, the ones that layout effects cause among them.
        const record = (): void => {
            const close = document.querySelector('[aria-label="Close Gluten"]');
            if (close) {
                drawnInTwoLines.push(close.parentElement?.classList.contains('grid') ?? false);
            }
        };
        render(
            <Profiler id="workspace" onRender={record}>
                <Workspace />
            </Profiler>
        );

        fireEvent.click(screen.getByRole('button', { name: 'Open editor' }));

        expect(drawnInTwoLines.length).toBeGreaterThan(0);
        expect(drawnInTwoLines).not.toContain(true);
    });

    it('places the name, actions and close on the first line and the preset across the second', () => {
        mockWidth(318);
        openEditor();
        const close = screen.getByRole('button', { name: 'Close Gluten' });

        expect(close.parentElement).toHaveClass(
            'grid',
            'grid-cols-[auto_minmax(0,1fr)_auto]',
            'grid-rows-[auto]',
            'auto-rows-[fit-content(max(28px,calc(50cqh_-_48px)))]',
            'gap-y-1.5'
        );
        // The lines are capped one by one, so no cap on the row can squeeze the preset line out.
        expect(close.parentElement?.className).not.toMatch(/max-h-/u);
        expect(screen.getByText('Gluten').parentElement).toHaveClass('col-start-1', 'row-start-1', 'min-w-0');
        expect(scroller('actions')).toHaveClass('col-start-2', 'row-start-1', 'max-h-[max(25cqh,75px)]');
        expect(close).toHaveClass('col-start-3', 'row-start-1', 'mb-px');
        expect(close).not.toHaveClass('ml-auto');
        expect(scroller('preset')).toHaveClass('col-span-3', 'col-start-1', 'row-start-2', 'min-h-0');
    });

    it('holds close and the name to the top line when the actions take several lines', () => {
        const row = mockWidth(318);
        openEditor();
        const close = screen.getByRole('button', { name: 'Close Gluten' });
        const name = screen.getByText('Gluten').parentElement;

        expect(close).toHaveClass('self-start', 'mb-px');
        expect(close).not.toHaveClass('self-center');
        expect(name).toHaveClass('self-start', 'h-[29px]', 'items-center');
        expect(close.parentElement).toHaveClass('[align-content:safe_center]');
        expect(close.parentElement).not.toHaveClass('max-h-[50cqh]');

        row.resizeTo(1198);
        expect(close.parentElement).toHaveClass('max-h-[50cqh]');
        expect(close).toHaveClass('self-center');
        expect(close).not.toHaveClass('self-start');
        expect(name).not.toHaveClass('self-start');
        expect(name).not.toHaveClass('h-[29px]');
        expect(close.parentElement).not.toHaveClass('[align-content:safe_center]');
    });

    it.each([318, 1198])('insets what focus scrolls into view by each scroller padding at %i wide', (width) => {
        mockWidth(width);
        openEditor();

        for (const slot of ['preset', 'actions'] as const) {
            expect(scroller(slot)).toHaveClass('p-0.5', 'scroll-p-0.5');
        }
    });

    it('moves the same hosts and content when the width changes, keeping what the panel had drawn', () => {
        const row = mockWidth(1198);
        const dialog = openEditor();
        fireEvent.click(screen.getByRole('button', { name: 'Next preset' }));
        const routing = screen.getByRole('button', { name: 'Routing' });
        fireEvent.click(routing);
        const hosts = Array.from(dialog.querySelectorAll('[data-header-host]'));
        const delta = screen.getByRole('button', { name: 'Delta' });
        const [presetHost, actionsHost] = hosts;

        for (const [width, order] of [
            [318, NARROW_ROW],
            [1198, WIDE_ROW],
        ] as const) {
            row.resizeTo(width);

            expect(rowOf(dialog)).toEqual(order);
            expect(new Set(dialog.querySelectorAll('[data-header-host]'))).toEqual(new Set(hosts));
            expect(presetHost).toContainElement(screen.getByText('Factory: Vocal Glue'));
            expect(actionsHost).toContainElement(delta);
            expect(screen.getByRole('button', { name: 'Routing' })).toBe(routing);
            expect(routing).toHaveAttribute('aria-expanded', 'true');
        }
    });

    it.each(['Previous preset', 'Delta', 'Close Gluten', 'Move Gluten panel'])(
        'keeps focus on %s when the row changes between one line and two',
        (name) => {
            const row = mockWidth(1198);
            openEditor();
            const control = screen.getByRole('button', { name });
            control.focus();

            row.resizeTo(318);
            expect(control).toHaveFocus();
            row.resizeTo(1198);
            expect(control).toHaveFocus();
        }
    );

    it.each([318, 1198])('draws no second line for a row with no slot content at %i wide', (width) => {
        mockWidth(width);
        const dialog = renderWindow(<p>Body</p>, 'var(--color-device-gluten)');

        for (const slot of ['preset', 'actions'] as const) {
            const host = scroller(slot).querySelector('[data-header-host]');
            expect(scroller(slot)).toHaveClass('has-[>:empty]:hidden');
            expect(host?.childNodes).toHaveLength(0);
        }
        // Only the preset is ever placed on the second line, and an empty one is hidden.
        expect(Array.from(dialog.querySelectorAll('.row-start-2'))).toEqual(width < 642 ? [scroller('preset')] : []);
    });
});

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
        expect(screen.getByTestId('floating-device-panel-mark')).toHaveClass('forced-colors:bg-[CanvasText]!');
    });

    it("draws the device's name in the name tone", () => {
        openEditor();

        expect(screen.getByText('Gluten')).toHaveClass('text-text-name');
    });

    it("gives the device's 15px name the medium weight with no weight utility", () => {
        openEditor();
        const name = screen.getByText('Gluten');

        expect(name).toHaveClass('text-[15px]', '[font-weight:var(--weight-medium)]');
        expect(name.className).not.toMatch(/(?:^|\s)font-(?:normal|medium|semibold|bold|\[\d)/u);
    });

    it('draws Close as the 28px panel key with a 15px cross', () => {
        openEditor();
        const close = screen.getByRole('button', { name: 'Close Gluten' });

        expect(close).toHaveAttribute('data-size', 'icon-panel');
        expect(close).toHaveClass('size-7', 'mb-px', 'self-center', 'ml-auto', 'peer-has-[>:not(:empty)]/actions:ml-2');
        expect(close).toHaveClass("[&_svg:not([class*='size-'])]:size-[15px]");
        expect(close.querySelector('svg')?.getAttribute('class')).not.toMatch(/(^|\s)size-/u);
    });

    it('lets the pointer through a slot group and gives it to the controls and Close', () => {
        openEditor();
        // The preset's name stands directly in the slot's box; each step key has a wrapper of its own.
        const presetRoot = screen.getByText(/Drum Bus$/).parentElement;

        for (const control of [presetRoot, screen.getByRole('button', { name: 'Delta' })]) {
            expect(control?.parentElement).toHaveClass('pointer-events-none', '[&>*]:pointer-events-auto');
        }
        expect(screen.getByRole('button', { name: 'Close Gluten' })).toHaveClass('pointer-events-auto');

        for (const area of [scroller('preset'), scroller('actions')]) {
            for (const part of [area, ...area.querySelectorAll('[data-header-host]')]) {
                expect(part).not.toHaveClass('pointer-events-auto');
            }
            expect(area).toHaveClass('pointer-events-none');
        }
    });

    it.each([
        { slot: 'preset' as const, side: 'height' as const },
        { slot: 'preset' as const, side: 'width' as const },
        { slot: 'actions' as const, side: 'height' as const },
        { slot: 'actions' as const, side: 'width' as const },
    ])('takes the pointer on the $slot scroller only while its $side overflows', ({ slot, side }) => {
        const resize = stubResizeObserver();
        openEditor();
        const area = scroller(slot);
        const other = scroller(slot === 'preset' ? 'actions' : 'preset');
        const axis = side === 'height' ? 'Height' : 'Width';
        let content = 34;
        Object.defineProperty(area, `client${axis}`, { get: () => 34 });
        Object.defineProperty(area, `scroll${axis}`, { get: () => content });
        // Slot content that grows or shrinks resizes its host while the scroller keeps its size.
        const resizeTo = (size: number): void => {
            content = size;
            resize('[data-header-host]');
        };

        resizeTo(34);
        expect(area).not.toHaveClass('pointer-events-auto');
        resizeTo(96);
        expect(area).toHaveClass('pointer-events-auto');
        expect(other).not.toHaveClass('pointer-events-auto');
        resizeTo(34);
        expect(area).not.toHaveClass('pointer-events-auto');
    });

    it('keeps close outside the elements that scroll the slot controls', () => {
        openEditor();
        const close = screen.getByRole('button', { name: 'Close Gluten' });

        expect(scroller('preset')).toContainElement(screen.getByRole('button', { name: 'Next preset' }));
        expect(scroller('actions')).toContainElement(screen.getByRole('button', { name: 'Delta' }));
        expect(scroller('preset')).not.toContainElement(close);
        expect(scroller('actions')).not.toContainElement(close);
    });

    it.each(['preset', 'actions'] as const)('scrolls the %s slot without drawing a scrollbar', (slot) => {
        openEditor();

        expect(scroller(slot)).toHaveClass('overflow-y-auto', 'scrollbar-none!');
    });

    it('moves the window from the move control behind the row and not from a slot control', () => {
        mockWorkspaceSize();
        const dialog = openEditor();
        const move = screen.getByRole('button', { name: 'Move Gluten panel' });
        expect(move).toHaveClass('focus-visible:ring-1', 'focus-visible:ring-inset', 'focus-visible:ring-ring');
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
        expect(dialog).toHaveStyle({ left: '184px', top: '106px' });

        fireEvent.pointerDown(move, { button: 0, pointerId: 2, clientX: 200, clientY: 100 });
        fireEvent.pointerMove(move, { pointerId: 2, clientX: 220, clientY: 120 });
        fireEvent.pointerUp(move, { pointerId: 2 });
        expect(dialog).toHaveStyle({ left: '204px', top: '126px' });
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

describe('FloatingDevicePanel window edge', () => {
    it.each([
        { kind: 'with a device colour', deviceColor: 'var(--color-device-gluten)' },
        { kind: 'without a device colour', deviceColor: undefined },
    ])("leaves a window $kind to the sheet's own edge, with no border colour of its own", ({ deviceColor }) => {
        const dialog = renderWindow(<p>Body</p>, deviceColor);

        expect(dialog).toHaveClass('daw-floating-surface');
        expect(Array.from(dialog.classList).filter((name) => /(^|:)border(-|$)/.test(name))).toEqual([]);
    });

    it.each(['width', 'height'])(
        "draws the %s handle's focus ring inside it, where the window cannot clip it",
        (axis) => {
            renderWindow(<p>Body</p>, 'var(--color-device-gluten)');

            const handle = screen.getByRole('separator', { name: `Resize Gluten ${axis}` });
            expect(handle).toHaveClass('focus-visible:ring-1', 'focus-visible:ring-inset', 'focus-visible:ring-ring');
            // Forced colours paint a border of any colour, so it has none until pointed at or dragged.
            expect(handle).toHaveClass('forced-colors:border-none');
            expect(handle).not.toHaveClass('forced-colors:border-[Canvas]');
            expect(handle).toHaveClass('forced-colors:hover:border-solid', 'forced-colors:active:border-solid');
            expect(handle).toHaveClass(
                'forced-colors:hover:border-[CanvasText]',
                'forced-colors:active:border-[CanvasText]'
            );
            // A border in transition there is painted in the text colour, and the line stays when it ends.
            expect(handle).toHaveClass('transition-colors', 'forced-colors:transition-none');
        }
    );
});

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
