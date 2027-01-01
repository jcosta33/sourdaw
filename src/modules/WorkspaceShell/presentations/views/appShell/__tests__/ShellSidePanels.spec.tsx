import { type CSSProperties, type ReactNode } from 'react';

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { defaultWorkspaceState, workspaceStore } from '../../../../stores/workspaceStore';
import { ShellSidePanels, type ShellPanelPlacements } from '../ShellSidePanels';

vi.mock('#/modules/ContentBrowser/presentations/views', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/ContentBrowser/presentations/views')>()),
    Sidebar: ({ style }: { style?: CSSProperties }) => <div data-testid="sidebar" style={style} />,
}));

vi.mock('#/modules/TimelineEditor/presentations/views', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/TimelineEditor/presentations/views')>()),
    InspectorPanel: ({ style }: { style?: CSSProperties }) => <div data-testid="inspector" style={style} />,
}));

vi.mock('#/modules/AiRuntime/presentations/views', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AiRuntime/presentations/views')>()),
    ChatPanel: ({ style, modelSlot }: { style?: CSSProperties; modelSlot?: ReactNode }) => (
        <div data-testid="chat" style={style}>
            {modelSlot}
        </div>
    ),
    GenerativeAiPanel: () => <div data-testid="ai-panel" />,
}));

vi.mock('../deviceEditors', () => ({ SIDEBAR_PANEL_ACTIONS: {} }));
vi.mock('../../Prompt/ModelSlot', () => ({ ModelSlot: () => <span data-testid="model-slot" /> }));

const PLACEMENTS: ShellPanelPlacements = {
    panelPlacementSidebar: 'left',
    panelPlacementInspector: 'right',
    panelPlacementChat: 'right',
    panelPlacementAi: 'left',
};

const renderShellSides = ({ viewportWidth, aiPanelOpen }: { viewportWidth: number; aiPanelOpen: boolean }): void => {
    const sides = {
        workspaceState: { ...defaultWorkspaceState, sidebarOpen: true, inspectorOpen: true, chatPanelOpen: true },
        placements: PLACEMENTS,
        aiPanelOpen,
        viewportWidth,
    };
    render(
        <>
            <ShellSidePanels side="left" {...sides} />
            <ShellSidePanels side="right" {...sides} />
        </>
    );
};

const shownWidth = (testId: string): number => Number.parseFloat(screen.getByTestId(testId).style.width);

afterEach(() => {
    cleanup();
    workspaceStore.set(defaultWorkspaceState);
});

describe('ShellSidePanels', () => {
    // Browser, inspector and chat open: what is left for the centre once the 6px margins and the three
    // 6px handles are off the window. The centre never goes below 220.
    it.each([
        { viewportWidth: 1440, sidebar: 222, inspector: 252, chat: 320, centre: 616 },
        { viewportWidth: 1280, sidebar: 222, inspector: 252, chat: 320, centre: 456 },
        { viewportWidth: 1024, sidebar: 218.07, inspector: 247.14, chat: 308.79, centre: 220 },
        { viewportWidth: 819, sidebar: 176.59, inspector: 196.21, chat: 196.21, centre: 220 },
        { viewportWidth: 512, sidebar: 81.31, inspector: 90.34, chat: 90.34, centre: 220 },
        { viewportWidth: 256, sidebar: 1.86, inspector: 2.07, chat: 2.07, centre: 220 },
    ])(
        'fits the panels, handles, centre and margins into $viewportWidth px',
        ({ viewportWidth, sidebar, inspector, chat, centre }) => {
            renderShellSides({ viewportWidth, aiPanelOpen: false });

            expect(shownWidth('sidebar')).toBeCloseTo(sidebar, 2);
            expect(shownWidth('inspector')).toBeCloseTo(inspector, 2);
            expect(shownWidth('chat')).toBeCloseTo(chat, 2);
            const panels = shownWidth('sidebar') + shownWidth('inspector') + shownWidth('chat');
            const handles = screen.getAllByRole('separator');
            expect(handles).toHaveLength(3);
            // The style serialises each width to about six figures, so the remainder is exact to 0.001px.
            expect(viewportWidth - 2 * 6 - handles.length * 6 - panels).toBeCloseTo(centre, 3);
        }
    );

    it('hands the model slot to the chat panel', () => {
        renderShellSides({ viewportWidth: 2400, aiPanelOpen: false });

        expect(screen.getByTestId('chat')).toContainElement(screen.getByTestId('model-slot'));
    });

    it('draws each handle as a 6px gap that shows its edges only under the pointer or focus', () => {
        renderShellSides({ viewportWidth: 2400, aiPanelOpen: true });

        const handles = screen.getAllByRole('separator');
        expect(handles).toHaveLength(4);
        for (const handle of handles) {
            expect(handle).toHaveClass('w-[6px]', 'bg-transparent', 'border-transparent', 'after:bg-transparent');
            expect(handle).toHaveClass('hover:bg-surface-raised', 'hover:after:bg-border-soft');
            expect(handle).toHaveClass('focus-visible:ring-1', 'focus-visible:after:bg-border-soft');
            expect(handle).toHaveClass('hover:border-border-hairline', 'focus-visible:border-border-hairline');
            expect(handle).not.toHaveClass('w-[5px]', 'bg-surface-tray', 'border-border-hairline');
        }
    });

    it('draws no border of its own round the AI panel beside its gap', () => {
        renderShellSides({ viewportWidth: 2400, aiPanelOpen: true });

        const wrapper = screen.getByTestId('ai-panel').parentElement;
        expect(wrapper).not.toHaveClass('border-r');
        expect(wrapper).not.toHaveClass('border-l');
    });

    it.each([
        { name: 'Resize sidebar', key: 'ArrowRight', stored: 'sidebarWidth', width: 232 },
        { name: 'Resize inspector', key: 'ArrowLeft', stored: 'inspectorWidth', width: 262 },
        { name: 'Resize chat panel', key: 'ArrowLeft', stored: 'chatPanelWidth', width: 330 },
        { name: 'Resize AI panel', key: 'ArrowRight', stored: 'aiPanelWidth', width: 350 },
    ] as const)('widens the panel from the keyboard: $name', ({ name, key, stored, width }) => {
        renderShellSides({ viewportWidth: 2400, aiPanelOpen: true });

        fireEvent.keyDown(screen.getByRole('separator', { name }), { key });

        expect(workspaceStore.value?.[stored]).toBe(width);
    });
});
