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
            borderColor="border-lit"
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
        expect(tabRow().previousElementSibling).toContainElement(screen.getByRole('button', { name: 'Close Gluten' }));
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
        expect(tabRow()).toHaveAttribute('class', 'relative z-10 shrink-0 [--daw-tab-strip-end-inset:5px]');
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
