import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { glutenMeterStore, glutenStore } from '../../../stores/glutenStore';
import { GlutenPanel } from '../GlutenPanel';

const DEVICE_ID = 'gluten-tab-area';

beforeEach(() => {
    glutenStore.set({});
    glutenMeterStore.set({});
});

afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
});

function chooseTab(name: string): void {
    fireEvent.click(within(screen.getByRole('tablist')).getByRole('tab', { name }));
}

function history(): HTMLElement {
    return screen.getByRole('img', { name: 'Level before and after, with reduction below' });
}

describe('the area a tab chooses', () => {
    it('is one tab panel holding the level history and the knobs, under the types and beside the curve', () => {
        render(<GlutenPanel deviceId={DEVICE_ID} />);
        const panel = screen.getByRole('tabpanel', { name: 'Dynamics' });

        expect(panel).toContainElement(history());
        for (const name of ['Attack', 'Mix']) {
            expect(within(panel).getByRole('slider', { name })).toBeVisible();
        }
        expect(within(panel).queryByRole('slider', { name: 'Threshold' })).toBeNull();
        expect(within(panel).queryByRole('group', { name: 'Primary topology' })).toBeNull();
    });

    it('keeps the history and the overview controls mounted, with focus, across every tab', () => {
        render(<GlutenPanel deviceId={DEVICE_ID} />);
        const panel = screen.getByRole('tabpanel', { name: 'Dynamics' });
        const drawing = history();
        const threshold = screen.getByRole('slider', { name: 'Threshold' });
        const attack = screen.getByRole('slider', { name: 'Attack' });
        threshold.focus();

        for (const name of ['Detector', 'Sidechain', 'Routing', 'Advanced', 'Dynamics']) {
            chooseTab(name);

            expect(screen.getByRole('tabpanel', { name })).toBe(panel);
            expect(history()).toBe(drawing);
            expect(screen.getByRole('slider', { name: 'Threshold' })).toBe(threshold);
            expect(screen.getByRole('slider', { name: 'Attack' })).toBe(attack);
            expect(threshold).toHaveFocus();
        }
    });

    it.each([
        ['Routing', 'group', 'Stereo mode'],
        ['Advanced', 'region', 'Character'],
    ] as const)('stands the %s controls above the history', (tab, role, name) => {
        render(<GlutenPanel deviceId={DEVICE_ID} />);

        chooseTab(tab);

        const panel = screen.getByRole('tabpanel', { name: tab });
        const controls = within(panel).getByRole(role, { name });
        expect(controls.compareDocumentPosition(history())).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    });

    // jsdom lays nothing out, so this holds the classes that leave the room.
    it('begins the tab panel 12px above the tab strip, taking the same 12px back outside it', () => {
        render(<GlutenPanel deviceId={DEVICE_ID} />);

        // A scroll to the panel's top then leaves that much free above what the tab chose.
        expect(screen.getByRole('tabpanel', { name: 'Dynamics' })).toHaveClass('-mt-3', 'pt-3');
    });

    // jsdom lays nothing out, so this holds the classes that size the area.
    it('gives the history the room the controls leave beside the curve, and its own height when stacked', () => {
        render(<GlutenPanel deviceId={DEVICE_ID} />);
        const box = history().parentElement!.parentElement!;

        expect(box).toHaveClass('h-[222px]', '@[46rem]/panel:h-auto', '@[46rem]/panel:min-h-[108px]');
        expect(box).toHaveClass('@[46rem]/panel:flex-1');
        expect(box.parentElement).toHaveClass('@[46rem]/panel:min-h-[222px]');
        expect(history().parentElement).toHaveClass('flex-1');
        expect(history().parentElement).not.toHaveClass('h-[222px]');
    });

    // jsdom lays nothing out, so this only holds the classes; the hiding itself shows in a browser.
    it('lets only Advanced, beside the curve, carry the classes that drop a history under 108px', () => {
        render(<GlutenPanel deviceId={DEVICE_ID} />);
        const box = history().parentElement!.parentElement!;
        const measured = '@[46rem]/panel:[container:gluten-history/size]';
        const dropped = '@[46rem]/panel:*:[@container_gluten-history_(height<108px)]:hidden';

        chooseTab('Advanced');

        expect(box).toHaveClass('@[46rem]/panel:min-h-0', measured, dropped, 'h-[222px]');
        expect(box).not.toHaveClass('@[46rem]/panel:min-h-[108px]');

        for (const name of ['Detector', 'Sidechain', 'Routing', 'Dynamics']) {
            chooseTab(name);

            expect(box).toHaveClass('@[46rem]/panel:min-h-[108px]');
            expect(box).not.toHaveClass('@[46rem]/panel:min-h-0', measured, dropped);
        }
    });

    it('scrolls to the top of the panel for a chosen tab, and to the top for Dynamics', () => {
        render(<GlutenPanel deviceId={DEVICE_ID} />);
        const workspace = screen.getByRole('region', { name: 'Gluten workspace' });
        const panel = screen.getByRole('tabpanel', { name: 'Dynamics' });
        vi.spyOn(workspace, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 100, 300, 200));
        vi.spyOn(panel, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 350, 300, 400));
        workspace.scrollTop = 30;

        chooseTab('Routing');

        expect(workspace.scrollTop).toBe(280);

        chooseTab('Routing');

        expect(workspace.scrollTop).toBe(530);

        chooseTab('Dynamics');

        expect(workspace.scrollTop).toBe(0);
    });

    // The readings stick over the foot of the workspace only while it sets a scroll padding for them.
    it.each([
        ['66px', 250, 180],
        ['66px', 187, 117],
        ['66px', 186, 30],
        ['', 250, 30],
        ['auto', 252, 30],
        ['auto', 253, 183],
    ])('with a scroll padding of "%s", a panel at %s leaves the scroll at %s', (padding, panelTop, scrollTop) => {
        render(<GlutenPanel deviceId={DEVICE_ID} />);
        const workspace = screen.getByRole('region', { name: 'Gluten workspace' });
        chooseTab('Routing');
        const panel = screen.getByRole('tabpanel', { name: 'Routing' });
        vi.spyOn(workspace, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 100, 300, 200));
        vi.spyOn(panel, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, panelTop, 300, 400));
        workspace.scrollTop = 30;
        // jsdom does not resolve the stylesheet, so the padding stands on the element.
        workspace.style.setProperty('scroll-padding-bottom', padding);

        chooseTab('Routing');

        expect(workspace.scrollTop).toBe(scrollTop);
    });
});
