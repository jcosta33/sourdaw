import { type CSSProperties, type ReactElement, type ReactNode } from 'react';

import { DragResizeHandle } from '#/components/ui/DragResizeHandle';
import { useStoreSelector } from '#/infra/store/useStoreSelector';
import { ChatPanel, GenerativeAiPanel } from '#/modules/AiRuntime/presentations/views';
import { Sidebar } from '#/modules/ContentBrowser/presentations/views';
import { InspectorPanel } from '#/modules/TimelineEditor/presentations/views';
import {
    allocateMainFirstWidths,
    MIN_ARRANGE_COLUMN_WIDTH,
    SHELL_RESIZE_HANDLE_WIDTH,
    SHELL_WINDOW_PADDING,
} from '#/utils/Layout/allocateMainFirstWidths';
import { INSPECTOR_WIDTH_BOUNDS, SIDEBAR_WIDTH_BOUNDS } from '#/utils/Layout/panelDimensionBounds';
import { clamp } from '#/utils/Math/clamp';

import { browserTabRequestStore } from '../../../stores/browserTabRequestStore';
import { clearBrowserTabRequest } from '../../../useCases/togglePanel/panelToggles/clearBrowserTabRequest';
import { toggleSidebar } from '../../../useCases/togglePanel/panelToggles/toggleSidebar';
import { updateWorkspaceState } from '../../../useCases/workspaceState';
import { ConnectedLlmStatusBadge } from '../Prompt/ConnectedLlmStatusBadge';

import { SIDEBAR_PANEL_ACTIONS } from './deviceEditors';
import { SHELL_COLUMN_HANDLE_CLASS_NAME } from './shellResizeHandle';

import type { WorkspaceState } from '../../../models/WorkspaceState';

type PanelPlacement = 'left' | 'right';

export type ShellPanelPlacements = {
    panelPlacementSidebar: PanelPlacement;
    panelPlacementInspector: PanelPlacement;
    panelPlacementChat: PanelPlacement;
    panelPlacementAi: PanelPlacement;
};

type ShellSideId = 'sidebar' | 'inspector' | 'chat' | 'ai';

type SidePanelResize = {
    label: string;
    value: number;
    min: number;
    max: number;
    onResize: (delta: number) => void;
    onSetSize: (size: number) => void;
};

export type ShellSidePanelsProps = {
    side: PanelPlacement;
    workspaceState: WorkspaceState;
    placements: ShellPanelPlacements;
    aiPanelOpen: boolean;
    viewportWidth: number;
};

const computeDisplayedWidths = ({
    workspaceState,
    aiPanelOpen,
    viewportWidth,
}: Pick<ShellSidePanelsProps, 'workspaceState' | 'aiPanelOpen' | 'viewportWidth'>): Record<ShellSideId, number> => {
    const sides: { id: ShellSideId; preferred: number; min: number }[] = [];
    if (workspaceState.sidebarOpen) {
        sides.push({ id: 'sidebar', preferred: workspaceState.sidebarWidth, min: SIDEBAR_WIDTH_BOUNDS.min });
    }
    if (workspaceState.inspectorOpen) {
        sides.push({ id: 'inspector', preferred: workspaceState.inspectorWidth, min: INSPECTOR_WIDTH_BOUNDS.min });
    }
    if (workspaceState.chatPanelOpen) {
        sides.push({ id: 'chat', preferred: workspaceState.chatPanelWidth, min: 200 });
    }
    if (aiPanelOpen) {
        sides.push({ id: 'ai', preferred: workspaceState.aiPanelWidth, min: 200 });
    }
    const allocated = allocateMainFirstWidths({
        available: viewportWidth - 2 * SHELL_WINDOW_PADDING - sides.length * SHELL_RESIZE_HANDLE_WIDTH,
        minMain: MIN_ARRANGE_COLUMN_WIDTH,
        sides,
    });
    const widthOf = (id: ShellSideId, fallback: number): number => {
        const index = sides.findIndex((side) => side.id === id);
        if (index < 0) {
            return fallback;
        }
        return allocated.sides[index] ?? fallback;
    };
    return {
        sidebar: widthOf('sidebar', workspaceState.sidebarWidth),
        inspector: widthOf('inspector', workspaceState.inspectorWidth),
        chat: widthOf('chat', workspaceState.chatPanelWidth),
        ai: widthOf('ai', workspaceState.aiPanelWidth),
    };
};

const shellSlotStyle = (displayed: number, preferred: number, comfortMin: number): CSSProperties => {
    const squeezed = displayed < preferred || displayed < comfortMin;
    return {
        width: displayed,
        minWidth: squeezed ? displayed : comfortMin,
    };
};

type DimKey = 'sidebarWidth' | 'inspectorWidth' | 'chatPanelWidth' | 'aiPanelWidth';

type SideResizeConfig = {
    label: string;
    value: number;
    min: number;
    max: number;
    current: number;
    key: DimKey;
};

const createSideResize = (config: SideResizeConfig): SidePanelResize => {
    const setWidth = (next: number): void => {
        updateWorkspaceState({ [config.key]: next });
    };
    return {
        label: config.label,
        value: config.value,
        min: config.min,
        max: config.max,
        onResize: (delta) => setWidth(clamp(config.current + delta, config.min, config.max)),
        onSetSize: (size) => setWidth(clamp(size, config.min, config.max)),
    };
};

type SidePanelSlotProps = {
    side: PanelPlacement;
    placement: PanelPlacement;
    open: boolean;
    resize: SidePanelResize;
    children: ReactNode;
};

const SidePanelSlot = ({ side, placement, open, resize, children }: SidePanelSlotProps): ReactElement | null => {
    if (!open || placement !== side) {
        return null;
    }
    const handle = (
        <DragResizeHandle
            side={side === 'left' ? 'right' : 'left'}
            onResize={resize.onResize}
            onSetSize={resize.onSetSize}
            aria-label={resize.label}
            aria-valuenow={resize.value}
            aria-valuemin={resize.min}
            aria-valuemax={resize.max}
            className={SHELL_COLUMN_HANDLE_CLASS_NAME}
        />
    );
    if (side === 'left') {
        return (
            <>
                {children}
                {handle}
            </>
        );
    }
    return (
        <>
            {handle}
            {children}
        </>
    );
};

type ShellPanelSlotProps = ShellSidePanelsProps & {
    widths: Record<ShellSideId, number>;
};

const SidebarSlot = ({ side, workspaceState, placements, widths }: ShellPanelSlotProps): ReactElement | null => {
    const requestedTab = useStoreSelector(browserTabRequestStore, (state) => state?.tab ?? null);

    return (
        <SidePanelSlot
            side={side}
            placement={placements.panelPlacementSidebar}
            open={workspaceState.sidebarOpen}
            resize={createSideResize({
                key: 'sidebarWidth',
                label: 'Resize sidebar',
                value: widths.sidebar,
                min: SIDEBAR_WIDTH_BOUNDS.min,
                max: SIDEBAR_WIDTH_BOUNDS.max,
                current: workspaceState.sidebarWidth,
            })}
        >
            <Sidebar
                style={shellSlotStyle(widths.sidebar, workspaceState.sidebarWidth, SIDEBAR_WIDTH_BOUNDS.min)}
                onClose={toggleSidebar}
                panelActions={SIDEBAR_PANEL_ACTIONS}
                requestedTab={requestedTab}
                onRequestedTabShown={clearBrowserTabRequest}
            />
        </SidePanelSlot>
    );
};

const InspectorSlot = ({ side, workspaceState, placements, widths }: ShellPanelSlotProps): ReactElement | null => (
    <SidePanelSlot
        side={side}
        placement={placements.panelPlacementInspector}
        open={workspaceState.inspectorOpen}
        resize={createSideResize({
            key: 'inspectorWidth',
            label: 'Resize inspector',
            value: widths.inspector,
            min: INSPECTOR_WIDTH_BOUNDS.min,
            max: INSPECTOR_WIDTH_BOUNDS.max,
            current: workspaceState.inspectorWidth,
        })}
    >
        <InspectorPanel
            style={shellSlotStyle(widths.inspector, workspaceState.inspectorWidth, INSPECTOR_WIDTH_BOUNDS.min)}
        />
    </SidePanelSlot>
);

const ChatSlot = ({ side, workspaceState, placements, widths }: ShellPanelSlotProps): ReactElement | null => (
    <SidePanelSlot
        side={side}
        placement={placements.panelPlacementChat}
        open={workspaceState.chatPanelOpen}
        resize={createSideResize({
            key: 'chatPanelWidth',
            label: 'Resize chat panel',
            value: widths.chat,
            min: 200,
            max: 600,
            current: workspaceState.chatPanelWidth,
        })}
    >
        <ChatPanel
            style={shellSlotStyle(widths.chat, workspaceState.chatPanelWidth, 200)}
            routeBadge={<ConnectedLlmStatusBadge />}
        />
    </SidePanelSlot>
);

const AiSlot = ({
    side,
    workspaceState,
    placements,
    aiPanelOpen,
    widths,
}: ShellPanelSlotProps): ReactElement | null => {
    return (
        <SidePanelSlot
            side={side}
            placement={placements.panelPlacementAi}
            open={aiPanelOpen}
            resize={createSideResize({
                key: 'aiPanelWidth',
                label: 'Resize AI panel',
                value: widths.ai,
                min: 200,
                max: 500,
                current: workspaceState.aiPanelWidth,
            })}
        >
            <div
                className="flex flex-col bg-surface-tray overflow-hidden"
                style={shellSlotStyle(widths.ai, workspaceState.aiPanelWidth, 200)}
            >
                <GenerativeAiPanel />
            </div>
        </SidePanelSlot>
    );
};

export const ShellSidePanels = ({
    side,
    workspaceState,
    placements,
    aiPanelOpen,
    viewportWidth,
}: ShellSidePanelsProps): ReactElement => {
    const widths = computeDisplayedWidths({ workspaceState, aiPanelOpen, viewportWidth });
    const slotProps = { side, workspaceState, placements, aiPanelOpen, viewportWidth, widths };
    return (
        <>
            <SidebarSlot {...slotProps} />
            <InspectorSlot {...slotProps} />
            <ChatSlot {...slotProps} />
            <AiSlot {...slotProps} />
        </>
    );
};
