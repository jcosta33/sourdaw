import { type ReactElement, useState } from 'react';

import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DawTabStrip, getDawTabId } from '#/components/daw/DawTabStrip';
import { DevicePanelHeaderSlots } from '#/components/daw/DevicePanelHeader';

import { FloatingDevicePanel, type DevicePanelGeometry } from '../FloatingDevicePanel';

type Section = 'tone' | 'output';

const SECTIONS = [
    { id: 'tone', label: 'Tone' },
    { id: 'output', label: 'Output' },
] as const;

function TabbedPanel(): ReactElement {
    const [section, setSection] = useState<Section>('tone');
    const [presses, setPresses] = useState(0);
    return (
        <div onClick={() => setPresses((count) => count + 1)}>
            <DevicePanelHeaderSlots
                actions={<button>Delta</button>}
                tabs={
                    <DawTabStrip
                        label="Sections"
                        idPrefix="section"
                        size="panel"
                        panelId="section-panel"
                        items={SECTIONS}
                        activeId={section}
                        onChange={setSection}
                    />
                }
            />
            <output aria-label="Panel presses">{presses}</output>
            <div id="section-panel" role="tabpanel" aria-labelledby={getDawTabId('section', section)}>
                <button>Body control</button>
            </div>
        </div>
    );
}

function EditorWindow({ deviceColor, children }: { deviceColor?: string; children: ReactElement }): ReactElement {
    const [geometry, setGeometry] = useState<DevicePanelGeometry | null>(null);
    return (
        <FloatingDevicePanel
            label="Gluten"
            labelColor="text-lit"
            deviceColor={deviceColor}
            otherSurfaceOwnsEscape={() => false}
            geometry={geometry}
            setGeometry={setGeometry}
            onClose={() => {}}
        >
            {children}
        </FloatingDevicePanel>
    );
}

function renderEditor(children: ReactElement = <TabbedPanel />): HTMLElement {
    render(<EditorWindow deviceColor="var(--color-device-gluten)">{children}</EditorWindow>);
    return screen.getByRole('dialog', { name: 'Gluten' });
}

const tabRow = (): HTMLElement => screen.getByTestId('floating-device-panel-tabs');
const body = (): HTMLElement => screen.getByTestId('floating-device-panel-body');

/** Sizes the workspace the window is fitted into, which makes the window that wide up to its 1200 default. */
function mockWidth(initial: number): { resizeTo: (width: number) => void } {
    const measures = new Set<() => void>();
    vi.stubGlobal(
        'ResizeObserver',
        class {
            measure: () => void;
            constructor(measure: () => void) {
                this.measure = measure;
                measures.add(measure);
            }
            observe() {}
            disconnect() {
                measures.delete(this.measure);
            }
        }
    );
    let width = initial;
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(() => width);
    vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(868);
    return {
        resizeTo: (next) => {
            width = next;
            act(() => {
                for (const measure of measures) {
                    measure();
                }
            });
        },
    };
}

describe('FloatingDevicePanel device window tab row', () => {
    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    it('draws the tabs between the title row and the body, outside what scrolls', () => {
        renderEditor();
        const list = screen.getByRole('tablist', { name: 'Sections' });

        expect(tabRow()).toContainElement(list);
        expect(body()).not.toContainElement(list);
        // The area they share follows the title row, and is no box of its own in a window like this one.
        expect(tabRow().parentElement?.previousElementSibling).toContainElement(
            screen.getByRole('button', { name: 'Close Gluten' })
        );
        expect(tabRow().nextElementSibling).toBe(body());
    });

    it('keeps each tab and its tabpanel pointing at each other across the two places', () => {
        renderEditor();
        const panel = screen.getByRole('tabpanel', { name: 'Tone' });

        expect(screen.getByRole('tab', { name: 'Tone' })).toHaveAttribute('aria-controls', panel.id);
        fireEvent.click(screen.getByRole('tab', { name: 'Output' }));
        expect(screen.getByRole('tabpanel', { name: 'Output' })).toBe(panel);
    });

    it('adds nothing for a panel that gives no tabs', () => {
        renderEditor(<DevicePanelHeaderSlots actions={<button>Delta</button>} />);

        expect(tabRow().childNodes).toHaveLength(0);
        // Nothing on it draws, pads or takes height: it only places the strip and says how its keys behave.
        expect(tabRow()).toHaveAttribute(
            'class',
            'relative z-10 shrink-0 [--daw-tab-strip-end-inset:5px] [--daw-tab-strip-side-padding:var(--device-window-inset)] [&_button]:focus-visible:ring-inset'
        );
    });

    it('puts the tab row and the body, and not the title row, in what scrolls in a low window', () => {
        const dialog = renderEditor();
        const below = screen.getByTestId('floating-device-panel-below-title');

        expect(below).toHaveClass('device-window-below-title');
        expect(below.parentElement).toBe(dialog);
        // The stylesheet reads the tab row as the first child and the body as the last.
        expect(below.firstElementChild).toBe(tabRow());
        expect(below.lastElementChild).toBe(body());
        expect(below.children).toHaveLength(2);
        expect(below).not.toContainElement(screen.getByRole('button', { name: 'Close Gluten' }));
    });

    it('draws the tabs in the panel body of a window without a device colour', () => {
        render(
            <EditorWindow>
                <TabbedPanel />
            </EditorWindow>
        );

        expect(body()).toContainElement(screen.getByRole('tablist', { name: 'Sections' }));
        expect(screen.queryByTestId('floating-device-panel-tabs')).not.toBeInTheDocument();
    });

    it('moves the scroll-right key in from the edge the width handle lies over', () => {
        renderEditor();
        const scrollRight = screen.getByLabelText('Scroll tabs right');

        expect(tabRow()).toContainElement(scrollRight);
        expect(tabRow()).toHaveClass('[--daw-tab-strip-end-inset:5px]');
        expect(scrollRight).toHaveClass('right-[var(--daw-tab-strip-end-inset,0px)]');
        expect(scrollRight).not.toHaveClass('right-0');
    });

    it('orders the Tab stops title row, tabs, then body', () => {
        const dialog = renderEditor();
        const stops = Array.from(dialog.querySelectorAll<HTMLElement>('button, [tabindex]')).filter(
            (stop) => stop.tabIndex === 0
        );

        expect(stops.map((stop) => stop.getAttribute('aria-label') ?? stop.textContent)).toEqual([
            'Move Gluten panel',
            'Delta',
            'Close Gluten',
            'Tone',
            'Body control',
            'Resize Gluten width',
            'Resize Gluten height',
        ]);
    });

    it('keeps the same tabs, their selection and their React events across the two-line limit', () => {
        const row = mockWidth(1198);
        renderEditor();
        const output = screen.getByRole('tab', { name: 'Output' });
        const list = screen.getByRole('tablist', { name: 'Sections' });
        fireEvent.click(output);
        output.focus();

        for (const [width, stacked] of [
            [641, true],
            [642, false],
        ] as const) {
            row.resizeTo(width);

            const close = screen.getByRole('button', { name: 'Close Gluten' });
            expect(close.parentElement?.classList.contains('grid')).toBe(stacked);
            expect(screen.getByRole('tablist', { name: 'Sections' })).toBe(list);
            expect(tabRow()).toContainElement(list);
            expect(output).toHaveAttribute('aria-selected', 'true');
            expect(output).toHaveFocus();
        }

        fireEvent.click(screen.getByRole('tab', { name: 'Tone' }));
        expect(screen.getByRole('tabpanel', { name: 'Tone' })).toBeInTheDocument();
        // Both tab clicks reached the panel that drew them.
        expect(screen.getByRole('status', { name: 'Panel presses' })).toHaveTextContent('2');
    });
});

const WIDE_EDGE = '[--device-window-inset:15px]';
const NARROW_EDGE = '[--device-window-inset:7px]';

/** The elements that set the inner edge for what is under them. */
const edgeSetters = (dialog: HTMLElement): Element[] =>
    [dialog, ...dialog.querySelectorAll('*')].filter((element) =>
        element.getAttribute('class')?.includes('[--device-window-inset:')
    );

describe('FloatingDevicePanel device window inner edge', () => {
    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    it.each([
        { width: 320, edge: NARROW_EDGE, other: WIDE_EDGE },
        { width: 383, edge: NARROW_EDGE, other: WIDE_EDGE },
        { width: 384, edge: WIDE_EDGE, other: NARROW_EDGE },
        { width: 1200, edge: WIDE_EDGE, other: NARROW_EDGE },
    ])('sets the edge of a window $width wide once, on the window', ({ width, edge, other }) => {
        mockWidth(width);
        const dialog = renderEditor();

        expect(dialog).toHaveClass(edge);
        expect(dialog).not.toHaveClass(other);
        expect(edgeSetters(dialog)).toEqual([dialog]);
    });

    it('moves the title row, the tab row and the content together, as all three read the one edge', () => {
        const row = mockWidth(384);
        const dialog = renderEditor();
        const titleRow = screen.getByRole('button', { name: 'Close Gluten' }).parentElement;

        for (const [width, edge] of [
            [383, NARROW_EDGE],
            [384, WIDE_EDGE],
        ] as const) {
            row.resizeTo(width);

            expect(dialog).toHaveClass(edge);
            expect(titleRow).toHaveClass('px-(--device-window-inset)');
            expect(tabRow()).toHaveClass('[--daw-tab-strip-side-padding:var(--device-window-inset)]');
            expect(screen.getByRole('tablist')).toHaveClass('px-[var(--daw-tab-strip-side-padding,8px)]');
            // The body and what holds it keep no edge of their own, so a panel's `device-window-content` reads this.
            expect(edgeSetters(dialog)).toEqual([dialog]);
        }
    });

    it("draws the tab row's focus outlines inside the keys, which the window would clip", () => {
        renderEditor();

        expect(tabRow()).toHaveClass('[&_button]:focus-visible:ring-inset');
    });

    it('ends the close cross on the edge and keeps its key clear of the window border', () => {
        renderEditor();

        expect(screen.getByRole('button', { name: 'Close Gluten' })).toHaveClass(
            '-mr-[min(9.625px,calc(var(--device-window-inset)-1px))]',
            '[&_svg]:translate-x-[max(0px,calc(10.625px-var(--device-window-inset)))]'
        );
    });

    it("has the body measure the window's width, and keep 3px at the right for a scrollbar to clear the handle", () => {
        renderEditor();

        expect(body()).toHaveClass(
            '[--device-window-width:100cqw]',
            '@max-[1198px]/device-window:mr-[3px]',
            '[@container_device-window_(height<654px)]:mr-[3px]',
            '@max-[1198px]/device-window:mb-[5px]',
            '[@container_device-window_(height<654px)]:mb-[5px]'
        );
    });

    it('tells a scroller to leave 3px only where the body does not leave it', () => {
        renderEditor();

        expect(body()).toHaveClass(
            '[--device-window-scroll-room:3px]',
            '@max-[1198px]/device-window:[--device-window-scroll-room:0px]',
            '[@container_device-window_(height<654px)]:[--device-window-scroll-room:0px]'
        );
    });

    it('gives a window without a device colour no edge', () => {
        render(
            <EditorWindow>
                <TabbedPanel />
            </EditorWindow>
        );

        expect(edgeSetters(screen.getByRole('dialog', { name: 'Gluten' }))).toEqual([]);
        expect(body()).toHaveClass('mr-[5px]');
        expect(body()).not.toHaveClass('[--device-window-width:100cqw]');
    });
});
