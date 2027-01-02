import {
    type Dispatch,
    type ReactElement,
    type ReactNode,
    type RefObject,
    type SetStateAction,
    useEffect,
    useLayoutEffect,
    useRef,
    useState,
} from 'react';

import { ExternalLink } from 'lucide-react';

import { DawHeaderBand } from '#/components/daw/DawHeaderBand';
import { DawMoreTabStrip } from '#/components/daw/DawMoreTabStrip';
import { DawPanelSurface } from '#/components/daw/DawPanelSurface';
import { getDawTabId, type DawTabStripItem } from '#/components/daw/DawTabStrip';
import { Button } from '#/components/ui/button';
import { DragResizeHandle } from '#/components/ui/DragResizeHandle';
import { TakeLanesView } from '#/modules/Arrangement/presentations/views';
import { trackStore } from '#/modules/Arrangement/stores';
import { detectVariationLaneEnabling } from '#/modules/Arrangement/useCases';
import { ModulationMatrix } from '#/modules/Automation/presentations/views';
import { ElasticEditorPanel } from '#/modules/ElasticAudio/presentations/views';
import { AnalysisPanel } from '#/modules/Metering/presentations/views';
import { MixerDockActions, MixerPanel } from '#/modules/MixerConsole/presentations/views';
import { RoutingMatrix } from '#/modules/Routing/presentations/views';
import { LoopStationPanel, SessionView } from '#/modules/SessionLauncher/presentations/views';
import { SetlistPanel } from '#/modules/Setlist/presentations/views';
import { AutomationBottomPanel, ClipView } from '#/modules/TimelineEditor/presentations/views';
import { VIRTUAL_KEYBOARD_HEIGHT_BOUNDS } from '#/utils/Layout/panelDimensionBounds';
import { clamp } from '#/utils/Math/clamp';

import { onShowBottomDockAgent } from '../../../useCases/panels/bottomDock/onShowBottomDockAgent';
import { onShowBottomDockEditor } from '../../../useCases/panels/bottomDock/onShowBottomDockEditor';
import { onShowDevicePanel } from '../../../useCases/panels/devicePanels/onShowDevicePanel';
import { openMixer } from '../../../useCases/togglePanel/panelToggles/openMixer';
import { toggleVirtualKeyboard } from '../../../useCases/togglePanel/panelToggles/toggleVirtualKeyboard';
import { updateWorkspaceState } from '../../../useCases/workspaceState';
import { ErrorBoundary } from '../../components/ErrorBoundary';
import { useDockPressOrigin } from '../../hooks/useDockPressOrigin';
import { AgentWorkspace } from '../AgentWorkspace';
import { VirtualKeyboard } from '../VirtualKeyboard';

import { DetachedPanelPlaceholder } from './DetachedPanelWindow';
import { SHELL_ROW_HANDLE_CLASS_NAME } from './shellResizeHandle';

import type { DetachedPanelId } from '../../../models/DetachedPanel';
import type { WorkspaceState } from '../../../models/WorkspaceState';
import type { useBottomDockResize } from '../../hooks/useBottomDockResize';

export type BottomTabValue =
    | 'editor'
    | 'mixer'
    | 'session'
    | 'routing'
    | 'analysis'
    | 'automation'
    | 'setlist'
    | 'loopStation'
    | 'modulation'
    | 'elastic'
    | 'takes'
    | 'agent';

type BottomTabState = {
    value: BottomTabValue;
    selectedClipId: string | null;
};

// The dock tabs in display order. Elastic and Takes are conditional; see `isBottomTabVisible`.
const BOTTOM_TABS: readonly DawTabStripItem<BottomTabValue>[] = [
    { id: 'mixer', label: 'Mixer', attributes: { 'data-onboarding': 'mixer-tab' } },
    { id: 'editor', label: 'Editor' },
    { id: 'automation', label: 'Automation' },
    { id: 'session', label: 'Session' },
    { id: 'routing', label: 'Routing' },
    { id: 'analysis', label: 'Analysis' },
    {
        id: 'setlist',
        label: 'Setlist',
        attributes: { 'data-onboarding': 'setlist-tab' },
    },
    {
        id: 'loopStation',
        label: 'Loop Station',
        attributes: { 'data-onboarding': 'loop-station-tab' },
    },
    {
        id: 'modulation',
        label: 'Modulation',
        attributes: { 'data-onboarding': 'modulation-tab' },
    },
    {
        id: 'agent',
        label: 'Agent',
        attributes: { 'data-testid': 'agent-tab-button' },
    },
    {
        id: 'elastic',
        label: 'Elastic',
        attributes: { 'data-testid': 'elastic-tab-button' },
    },
    {
        id: 'takes',
        label: 'Takes',
        attributes: { 'data-testid': 'takes-tab-button' },
    },
];
const BOTTOM_TAB_ID_PREFIX = 'bottom-dock-tab';
const BOTTOM_TABPANEL_ID = 'bottom-dock-tabpanel';

type BottomTabAvailability = {
    isAudioClipSelected: boolean;
    takesTabAvailable: boolean;
};

const isBottomTabVisible = (value: BottomTabValue, availability: BottomTabAvailability): boolean => {
    if (value === 'elastic') {
        return availability.isAudioClipSelected;
    }
    if (value === 'takes') {
        return availability.takesTabAvailable;
    }
    return true;
};

type BottomDockTabsInput = {
    selectedClipId: string | null;
    isAudioClipSelected: boolean;
    takesTabAvailable: boolean;
    variationLanesShown: ReadonlyMap<string, boolean>;
    mixerOpen: boolean;
};

export type BottomDockTabs = {
    activeBottomTab: BottomTabValue;
    visibleBottomTabs: readonly DawTabStripItem<BottomTabValue>[];
    setBottomTab: (value: BottomTabValue) => void;
    requestedAgentRun: { runId: string } | null;
    reviewAgentRun: (runId: string) => void;
};

const useShowAgentTabRequest = (
    selectedClipId: string | null,
    setBottomTabState: Dispatch<SetStateAction<BottomTabState>>
): void => {
    useEffect(() => {
        return onShowBottomDockAgent(() => {
            setBottomTabState({ value: 'agent', selectedClipId });
            updateWorkspaceState({ mixerOpen: true });
        });
    }, [selectedClipId, setBottomTabState]);
};

export const useBottomDockTabs = ({
    selectedClipId,
    isAudioClipSelected,
    takesTabAvailable,
    variationLanesShown,
    mixerOpen,
}: BottomDockTabsInput): BottomDockTabs => {
    const [bottomTabState, setBottomTabState] = useState<BottomTabState>({ value: 'mixer', selectedClipId: null });
    const selectedClipChanged = bottomTabState.selectedClipId !== selectedClipId;
    const selectedClipBottomTab = selectedClipChanged && selectedClipId !== null ? 'editor' : bottomTabState.value;
    const elasticBottomTabUnavailable = selectedClipBottomTab === 'elastic' && !isAudioClipSelected;
    const takesBottomTabUnavailable = selectedClipBottomTab === 'takes' && !takesTabAvailable;
    let activeBottomTab: BottomTabValue = selectedClipBottomTab;
    if (elasticBottomTabUnavailable) {
        activeBottomTab = 'editor';
    } else if (takesBottomTabUnavailable) {
        activeBottomTab = 'mixer';
    }

    if (selectedClipChanged || elasticBottomTabUnavailable || takesBottomTabUnavailable) {
        setBottomTabState({
            value: activeBottomTab,
            selectedClipId,
        });
    }

    const setBottomTab = (value: BottomTabValue): void => {
        setBottomTabState({ value, selectedClipId });
    };

    const [requestedAgentRun, setRequestedAgentRun] = useState<{ runId: string } | null>(null);
    const reviewAgentRun = (runId: string): void => {
        setRequestedAgentRun({ runId });
        setBottomTab('agent');
        updateWorkspaceState({ mixerOpen: true });
    };

    // Switching a track's variation lanes on reveals the take panel, which lives
    // in the Takes tab. It acts on that edge only: a project loading with lanes
    // already on, or lanes switching off, must not move the dock, and the user
    // can leave the tab while lanes stay on. The first observation only seeds
    // the comparison.
    const variationLanesShownRef = useRef<ReadonlyMap<string, boolean> | null>(null);
    useEffect(() => {
        const { shown, enabledTrackIds } = detectVariationLaneEnabling(
            variationLanesShownRef.current,
            trackStore.value?.tracks ?? []
        );
        variationLanesShownRef.current = shown;
        if (enabledTrackIds.length === 0) {
            return;
        }
        setBottomTabState({ value: 'takes', selectedClipId });
        openMixer();
    }, [variationLanesShown, selectedClipId]);

    // Auto-switch bottom tab when clip selected
    useEffect(() => {
        if (selectedClipId) {
            openMixer();
        }
    }, [selectedClipId]);

    // Listen for automation tab activation (from 'A' key). Automation is not a
    // device panel — it rides the same generic `panel.showDevice` event, and
    // this subscriber is the only consumer of its `automation` device type.
    useEffect(() => {
        return onShowDevicePanel(({ deviceType }) => {
            if (deviceType !== 'automation') {
                return;
            }
            setBottomTabState({ value: 'automation', selectedClipId });
            if (!mixerOpen) {
                openMixer();
            }
        });
    }, [mixerOpen, selectedClipId]);

    // An explicit editor request (clip double-click) reopens the Editor even
    // when the selected clip did not change, so a closed dock responds to it.
    useEffect(() => {
        return onShowBottomDockEditor(() => {
            setBottomTabState({ value: 'editor', selectedClipId });
            if (!mixerOpen) {
                openMixer();
            }
        });
    }, [mixerOpen, selectedClipId]);

    useShowAgentTabRequest(selectedClipId, setBottomTabState);

    const visibleBottomTabs = BOTTOM_TABS.filter((tab) =>
        isBottomTabVisible(tab.id, { isAudioClipSelected, takesTabAvailable })
    );

    return { activeBottomTab, visibleBottomTabs, setBottomTab, requestedAgentRun, reviewAgentRun };
};

type RenderTabContent = (activeBottomTab: BottomTabValue, requestedAgentRun: { runId: string } | null) => ReactNode;

type TabRenderer = (requestedAgentRun: { runId: string } | null) => ReactNode;

const renderRoutingTab: TabRenderer = () => <RoutingMatrix />;

const TAB_RENDERERS: Partial<Record<BottomTabValue, TabRenderer>> = {
    editor: () => <ClipView />,
    mixer: () => <MixerPanel style={{ height: '100%' }} />,
    routing: renderRoutingTab,
    automation: () => <AutomationBottomPanel />,
    session: () => <SessionView />,
    analysis: () => <AnalysisPanel />,
    setlist: () => <SetlistPanel />,
    loopStation: () => <LoopStationPanel />,
    modulation: () => <ModulationMatrix />,
    elastic: () => <ElasticEditorPanel />,
    takes: () => <TakeLanesView />,
    agent: (requestedAgentRun) => <AgentWorkspace requestedRun={requestedAgentRun} />,
};

const renderBottomTabContent: RenderTabContent = (activeBottomTab, requestedAgentRun) => {
    const renderTab = TAB_RENDERERS[activeBottomTab] ?? renderRoutingTab;
    return renderTab(requestedAgentRun);
};

type BottomDockActionsProps = {
    activeBottomTab: BottomTabValue;
    detachableTabId: 'mixer' | 'editor' | null;
    isActiveTabDetached: boolean;
    onDetachPanel?: (panelId: DetachedPanelId) => void;
};

function BottomDockActions({
    activeBottomTab,
    detachableTabId,
    isActiveTabDetached,
    onDetachPanel,
}: BottomDockActionsProps): ReactElement {
    const label = detachableTabId === 'mixer' ? 'Open Mixer in separate window' : 'Open Editor in separate window';
    return (
        <>
            {activeBottomTab === 'mixer' && !isActiveTabDetached ? <MixerDockActions /> : null}
            {detachableTabId !== null && !isActiveTabDetached && onDetachPanel !== undefined ? (
                <Button
                    type="button"
                    variant="ghost"
                    size="icon-transport"
                    aria-label={label}
                    title={label}
                    data-testid={`detach-panel-${detachableTabId}`}
                    onClick={() => onDetachPanel(detachableTabId)}
                >
                    <ExternalLink className="size-3.5" aria-hidden="true" />
                </Button>
            ) : null}
        </>
    );
}

type BottomDockProps = {
    workspaceState: WorkspaceState;
    bottomTabs: BottomDockTabs;
    bottomDock: ReturnType<typeof useBottomDockResize>;
    separatorRef: RefObject<HTMLDivElement | null>;
    detachedPanels?: ReadonlySet<DetachedPanelId>;
    onDetachPanel?: (panelId: DetachedPanelId) => void;
    onRedockPanel?: (panelId: DetachedPanelId) => void;
};

export const BottomDock = ({
    workspaceState,
    bottomTabs,
    bottomDock,
    separatorRef,
    detachedPanels,
    onDetachPanel,
    onRedockPanel,
}: BottomDockProps): ReactElement | null => {
    const surfaceRef = useRef<HTMLDivElement>(null);
    useDockPressOrigin(surfaceRef);
    if (!workspaceState.mixerOpen) {
        return null;
    }
    const { activeBottomTab, visibleBottomTabs, setBottomTab, requestedAgentRun } = bottomTabs;
    const detachableTabId = activeBottomTab === 'mixer' || activeBottomTab === 'editor' ? activeBottomTab : null;
    const isActiveTabDetached = detachableTabId !== null && detachedPanels?.has(detachableTabId) === true;
    return (
        <>
            <DragResizeHandle
                ref={separatorRef}
                side="top"
                className={SHELL_ROW_HANDLE_CLASS_NAME}
                {...bottomDock.separatorProps}
            />
            <DawPanelSurface
                ref={surfaceRef}
                tone="dock"
                className="shrink contain-strict overflow-hidden"
                style={bottomDock.style}
            >
                <DawHeaderBand
                    compact
                    className="flex h-(--spacing-dock-tab-row) items-center gap-2 px-1.5 py-0"
                    data-onboarding="dock-tabs"
                >
                    <DawMoreTabStrip
                        label="Bottom dock"
                        idPrefix={BOTTOM_TAB_ID_PREFIX}
                        items={visibleBottomTabs}
                        activeId={activeBottomTab}
                        panelId={BOTTOM_TABPANEL_ID}
                        onChange={setBottomTab}
                        className="flex-1"
                    />
                    <BottomDockActions
                        activeBottomTab={activeBottomTab}
                        detachableTabId={detachableTabId}
                        isActiveTabDetached={isActiveTabDetached}
                        onDetachPanel={onDetachPanel}
                    />
                </DawHeaderBand>
                <div
                    role="tabpanel"
                    id={BOTTOM_TABPANEL_ID}
                    aria-labelledby={getDawTabId(BOTTOM_TAB_ID_PREFIX, activeBottomTab)}
                    tabIndex={0}
                    className="flex-1 overflow-hidden"
                >
                    <ErrorBoundary variant="inline">
                        {detachableTabId !== null && isActiveTabDetached ? (
                            <DetachedPanelPlaceholder
                                panelId={detachableTabId}
                                onRedock={() => {
                                    onRedockPanel?.(detachableTabId);
                                }}
                            />
                        ) : (
                            renderBottomTabContent(activeBottomTab, requestedAgentRun)
                        )}
                    </ErrorBoundary>
                </div>
            </DawPanelSurface>
        </>
    );
};

type VirtualKeyboardDockProps = {
    workspaceState: WorkspaceState;
    separatorRef: RefObject<HTMLDivElement | null>;
};

const VirtualKeyboardDockContent = ({ workspaceState, separatorRef }: VirtualKeyboardDockProps): ReactElement => {
    const dockRef = useRef<HTMLDivElement>(null);
    const [measuredHeight, setMeasuredHeight] = useState<number>();

    useLayoutEffect(() => {
        const dock = dockRef.current;
        if (dock === null) {
            return undefined;
        }

        const measure = (): void => {
            if (dock.getClientRects().length === 0) {
                return;
            }

            setMeasuredHeight(dock.getBoundingClientRect().height);
        };
        measure();
        const observer = new ResizeObserver(measure);
        observer.observe(dock, { box: 'border-box' });
        return () => observer.disconnect();
    }, []);

    const { min, max } = VIRTUAL_KEYBOARD_HEIGHT_BOUNDS;
    const preferredHeight = clamp(workspaceState.virtualKeyboardHeight, min, max);
    const valueNow = Math.round(clamp(measuredHeight ?? preferredHeight, min, max));

    return (
        <>
            <DragResizeHandle
                ref={separatorRef}
                side="top"
                className={SHELL_ROW_HANDLE_CLASS_NAME}
                aria-label="Resize virtual keyboard"
                aria-valuenow={valueNow}
                aria-valuemin={min}
                aria-valuemax={max}
                onResize={(d) => {
                    const next = clamp(preferredHeight + d, min, max);
                    updateWorkspaceState({ virtualKeyboardHeight: next });
                }}
                onSetSize={(size) => updateWorkspaceState({ virtualKeyboardHeight: clamp(size, min, max) })}
            />
            <div
                ref={dockRef}
                className="overflow-hidden"
                data-testid="virtual-keyboard-dock"
                style={{
                    height: preferredHeight,
                    minHeight: min,
                }}
            >
                <VirtualKeyboard onClose={toggleVirtualKeyboard} />
            </div>
        </>
    );
};

export const VirtualKeyboardDock = ({
    workspaceState,
    separatorRef,
}: VirtualKeyboardDockProps): ReactElement | null => {
    if (!workspaceState.virtualKeyboardOpen) {
        return null;
    }
    return <VirtualKeyboardDockContent workspaceState={workspaceState} separatorRef={separatorRef} />;
};
