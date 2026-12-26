import { type MouseEvent, type ReactElement, useEffect, useRef, useState } from 'react';

import { Ellipsis, List } from 'lucide-react';

import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '#/components/ui/popover';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';
import { useStore } from '#/infra/store/useStore';
import { useStoreSelector } from '#/infra/store/useStoreSelector';
import { voiceInputAvailabilityStore, voiceModelSetupStore, voiceStatusStore } from '#/modules/AiRuntime/stores';
import { downloadWhisperModel, toggleVoiceInput } from '#/modules/AiRuntime/useCases';
import { TimelineClipNavigator } from '#/modules/Arrangement/presentations/views';
import {
    defaultSoloModeState,
    defaultTimelineEditingState,
    soloModeStore,
    timelineEditingStore,
    trackStore,
} from '#/modules/Arrangement/stores';
import { RecentProjectsMenu, ArrangementSelector, MissingMediaPanel } from '#/modules/Project/presentations/views';
import { PunchRecordingControls } from '#/modules/PunchRecording/presentations/views';
import { TempoEditor } from '#/modules/TimelineEditor/presentations/views';
import { isDesktopRuntime } from '#/utils/desktopRuntime';
import { cn } from '#/utils/Styles/cn';

import { toggleRippleEditing } from '../../useCases/rippleEditing';
import { windowChromeControls } from '../../useCases/windowChrome';
import { VoiceButton } from '../components/Transport/VoiceButton';
import { TITLEBAR_NO_DRAG_SELECTOR } from '../helpers/titlebarDragRegion';
import { readTransportLayout } from '../helpers/transportLayout';
import { useAudioRecordingState } from '../hooks/useAudioRecordingState';
import { useHasTransportMeter } from '../hooks/useHasTransportMeter';
import { useProjectState } from '../hooks/useProjectState';
import { useTransportState } from '../hooks/useTransportState';
import { useUndoAvailability } from '../hooks/useUndoState';
import { useWorkspaceState } from '../hooks/useWorkspaceState';

import { PromptBar } from './PromptBar';
import { ToolSelector } from './ToolSelector';
import { AutoScrollToggle } from './Transport/AutoScrollToggle';
import { PanelToggles } from './Transport/PanelToggles';
import { PlayheadDisplay } from './Transport/PlayheadDisplay';
import { ProjectName } from './Transport/ProjectName';
import { SoloModeSelector } from './Transport/SoloModeSelector';
import { TitlebarStrip } from './Transport/TitlebarStrip';
import { TransportControls } from './Transport/TransportControls';
import { TransportOutputMeter } from './Transport/TransportOutputMeter';
import { TransportReadoutWell } from './Transport/TransportReadoutWell';
import { UndoRedoButtons } from './Transport/UndoRedoButtons';
import { WindowControls } from './Transport/WindowControls';

/** Lit-edge separator that follows the NW light source model from the design system */
const Sep = (): ReactElement => <div className="mx-0.5 h-5 w-px shrink-0 daw-seam" />;

const findOpenNestedTrigger = (surface: HTMLElement): HTMLElement | null => {
    const trigger = surface.querySelector('button[aria-haspopup][aria-expanded="true"]');
    return trigger instanceof HTMLElement ? trigger : null;
};

/** Focus that fell with a control of the old layout stays in open transport settings; otherwise Stop takes it. */
const restoreTransportFocus = (bar: HTMLElement | null): void => {
    const settings = document.querySelector('[role="dialog"][aria-label="Transport settings"]');
    if (settings !== null) {
        settings.querySelector<HTMLElement>('button:not(:disabled)')?.focus();
        return;
    }
    bar?.querySelector<HTMLElement>('[aria-label="Stop"]')?.focus();
};

export const TransportBar = ({ onReviewRun }: { onReviewRun: (runId: string) => void }): ReactElement => {
    const moreContainerRef = useRef<HTMLElement>(null);
    const moreTriggerRef = useRef<HTMLButtonElement>(null);
    const moreSurfaceRef = useRef<HTMLDivElement>(null);
    const moreOpenRef = useRef(false);
    const browseButtonRef = useRef<HTMLButtonElement>(null);
    const clipNavigatorOpenRef = useRef(false);
    const restoreFocusAfterModeChangeRef = useRef(false);
    const [moreOpen, setMoreOpen] = useState(false);
    const [isClipNavigatorOpen, setIsClipNavigatorOpen] = useState(false);
    const [layout, setLayout] = useState(readTransportLayout);
    const layoutRef = useRef(layout);
    const compactMode = layout !== 'wide';
    const hasTransportMeter = useHasTransportMeter();
    const {
        mode,
        sidebarOpen,
        inspectorOpen,
        mixerOpen,
        chatPanelOpen,
        trackListOpen,
        timeDisplayMode,
        virtualKeyboardOpen,
        dualViewOpen,
    } = useWorkspaceState();
    const { soloMode } = useStore(soloModeStore, defaultSoloModeState);
    const { rippleEditing } = useStore(timelineEditingStore, defaultTimelineEditingState);
    const transport = useTransportState();
    const audioState = useAudioRecordingState();
    const undoState = useUndoAvailability();
    const project = useProjectState();

    // The bar shows only these three facts about the tracks, so a clip edit that changes none of
    // them must not render it again.
    const hasTrackWithTimeline = useStoreSelector(trackStore, (state) =>
        (state?.tracks ?? []).some((track) => track.kind !== 'master' && track.kind !== 'folder')
    );
    const hasTimelineSurface = mode !== 'automation' && hasTrackWithTimeline;
    const anyTrackArmed = useStoreSelector(trackStore, (state) => (state?.tracks ?? []).some((track) => track.armed));
    const anyMidiTrackArmed = useStoreSelector(trackStore, (state) =>
        (state?.tracks ?? []).some((track) => track.armed && track.kind === 'midi')
    );

    useEffect(() => {
        if (!hasTimelineSurface) {
            clipNavigatorOpenRef.current = false;
            setIsClipNavigatorOpen(false);
        }
    }, [hasTimelineSurface]);

    const voice = useStore(voiceStatusStore, { isListening: false, transcribing: false });
    const voiceInputAvailable = useStore(voiceInputAvailabilityStore, {
        hasVerifiedLocalModel: false,
    }).hasVerifiedLocalModel;
    const voiceSetupStatus = useStore(voiceModelSetupStore, { state: 'missing' });
    // The enable-voice affordance exists only on the desktop runtime, where a
    // verified download is possible; everywhere else an unavailable voice
    // input renders nothing, as before.
    const enableVoiceSetupStatus = isDesktopRuntime() ? voiceSetupStatus : null;
    const handleEnableVoice = (): void => {
        // The confirmation click in the setup popover IS the consent gesture.
        void downloadWhisperModel({ downloadConsent: true });
    };

    // Frameless chrome (Linux): the title row is the drag region, so a
    // double-click on its empty stretches toggles maximize — unless it landed
    // on something the row hands its clicks back to, which keeps its own
    // double-click meaning. Overlay chrome (macOS): the native traffic lights
    // sit over the same band, so the row is inset past them by the modifier
    // class, and the OS itself answers a double-click on what remains.
    const { frameless: framelessChrome, windowControlsOverlay: overlayChrome } = windowChromeControls();
    const toggleMaximizeOnTitlebarDoubleClick = (event: MouseEvent<HTMLElement>): void => {
        if (!framelessChrome) {
            return;
        }
        const target = event.target;
        if (target instanceof Element && target.closest(TITLEBAR_NO_DRAG_SELECTOR) !== null) {
            return;
        }
        void windowChromeControls().toggleMaximize();
    };

    useEffect(() => {
        if (typeof window === 'undefined') {
            return undefined;
        }
        const syncLayout = (): void => {
            const nextLayout = readTransportLayout();
            if (nextLayout === layoutRef.current) {
                return;
            }
            const compactChanged = (nextLayout === 'wide') !== (layoutRef.current === 'wide');
            const activeElement = document.activeElement;
            const transportOwnsFocus =
                activeElement instanceof Node &&
                (moreContainerRef.current?.contains(activeElement) === true ||
                    moreSurfaceRef.current?.contains(activeElement) === true ||
                    (activeElement instanceof Element &&
                        activeElement.closest(
                            '[aria-label="Transport controls"], [aria-label="More transport controls"], [aria-label="Transport settings"], [aria-label="Project controls"], [aria-label="View and panel controls"], [aria-label="Punch recording settings"], [aria-label="Editing tools"], [aria-label="Solo mode"], [aria-label="Arrangement menu"], [aria-label="Tempo map editor"], [aria-label="Tempo"], [aria-label="Time signature"]'
                        ) !== null));
            layoutRef.current = nextLayout;
            if (compactChanged && moreOpenRef.current) {
                moreOpenRef.current = false;
                setMoreOpen(false);
            }
            restoreFocusAfterModeChangeRef.current = transportOwnsFocus;
            setLayout(nextLayout);
        };
        window.addEventListener('resize', syncLayout);
        syncLayout();
        return () => {
            window.removeEventListener('resize', syncLayout);
        };
    }, []);

    useEffect(() => {
        if (!restoreFocusAfterModeChangeRef.current) {
            return;
        }
        restoreFocusAfterModeChangeRef.current = false;
        if (document.activeElement !== document.body) {
            return;
        }
        restoreTransportFocus(moreContainerRef.current);
    }, [layout]);

    const setMorePopoverOpen = (open: boolean): void => {
        if (open) {
            clipNavigatorOpenRef.current = false;
            setIsClipNavigatorOpen(false);
        }
        moreOpenRef.current = open;
        setMoreOpen(open);
    };

    const setClipNavigatorOpen = (open: boolean): void => {
        if (open) {
            setMorePopoverOpen(false);
        }
        clipNavigatorOpenRef.current = open;
        setIsClipNavigatorOpen(open);
    };

    const closeClipNavigator = (): void => {
        setClipNavigatorOpen(false);
        browseButtonRef.current?.focus();
    };

    const playheadDisplay = <PlayheadDisplay tempo={transport.tempo} timeDisplayMode={timeDisplayMode} />;

    useEffect(() => {
        if (!moreOpen) {
            return undefined;
        }
        const closeNestedDisclosureOrMoreOnEscape = (event: KeyboardEvent): void => {
            if (event.key !== 'Escape' || !(event.target instanceof Element)) {
                return;
            }
            const moreSurface = moreSurfaceRef.current;
            if (moreSurface === null) {
                return;
            }
            // An open readout popover decides for itself what Escape cancels, wherever the focus is.
            // Clicking its trigger shut from here would commit the time signature instead.
            const readoutPopover = '[role="dialog"][aria-label="Tempo"], [role="dialog"][aria-label="Time signature"]';
            if (document.querySelector(readoutPopover) !== null) {
                return;
            }
            const openNestedTrigger = findOpenNestedTrigger(moreSurface);
            if (openNestedTrigger !== null) {
                event.preventDefault();
                event.stopPropagation();
                openNestedTrigger.click();
                openNestedTrigger.focus();
                return;
            }
            const nestedTrigger = event.target.closest('button[aria-haspopup]');
            if (nestedTrigger === null || !moreSurface.contains(nestedTrigger)) {
                return;
            }
            event.preventDefault();
            event.stopPropagation();
            moreOpenRef.current = false;
            setMoreOpen(false);
            window.requestAnimationFrame(() => moreTriggerRef.current?.focus());
        };
        window.addEventListener('keydown', closeNestedDisclosureOrMoreOnEscape, true);
        return () => {
            window.removeEventListener('keydown', closeNestedDisclosureOrMoreOnEscape, true);
        };
    }, [moreOpen]);

    return (
        <Stack
            as="header"
            ref={moreContainerRef}
            shrink={false}
            className={cn(
                'transport-bar h-(--spacing-transport-height) gap-1.5 relative z-50',
                compactMode && 'transport-bar--compact'
            )}
            role="toolbar"
            aria-label="Transport controls"
        >
            <TitlebarStrip
                frameless={framelessChrome}
                overlay={overlayChrome}
                onDoubleClick={toggleMaximizeOnTitlebarDoubleClick}
            />
            {/* The plate keeps the full width while the overlaid window controls inset the drag region in it. */}
            <div className="transport-bar__project-plate daw-panel-surface rounded-lg">
                <div
                    className={cn(
                        'transport-bar__title-row desktop-titlebar-region px-2',
                        framelessChrome && 'desktop-titlebar-region--frameless',
                        overlayChrome && 'desktop-titlebar-region--overlay'
                    )}
                    data-testid="window-titlebar-region"
                    onDoubleClick={toggleMaximizeOnTitlebarDoubleClick}
                >
                    <Row gap={1} className="transport-bar__title-project min-w-0">
                        <Row gap={0} className="transport-bar__project-menu-control" data-testid="project-menu-control">
                            <ProjectName name={project.name} dirty={project.dirty} />
                            <RecentProjectsMenu />
                            {compactMode ? (
                                <Popover>
                                    <PopoverTrigger asChild>
                                        <Button variant="ghost" size="icon-sm" aria-label="Project controls">
                                            <Ellipsis className="size-3.5" aria-hidden="true" />
                                        </Button>
                                    </PopoverTrigger>
                                    <PopoverContent align="start" aria-label="Project controls">
                                        <div className="space-y-2">
                                            <ArrangementSelector />
                                            <MissingMediaPanel />
                                        </div>
                                    </PopoverContent>
                                </Popover>
                            ) : null}
                        </Row>
                        {!compactMode ? (
                            <>
                                <Sep />
                                <ArrangementSelector />
                                <MissingMediaPanel />
                                <UndoRedoButtons canUndo={undoState.canUndo} canRedo={undoState.canRedo} />
                            </>
                        ) : null}
                    </Row>

                    <Row justify="center" gap={1} className="transport-bar__title-prompt min-w-0">
                        <PromptBar onReviewRun={onReviewRun} />
                        <VoiceButton
                            isAvailable={voiceInputAvailable}
                            isListening={voice.isListening}
                            isTranscribing={voice.transcribing}
                            onToggle={toggleVoiceInput}
                            setupStatus={enableVoiceSetupStatus}
                            onEnableVoice={handleEnableVoice}
                        />
                    </Row>

                    <Row justify="end" gap={1} className="transport-bar__title-panels">
                        <PanelToggles
                            sidebarOpen={sidebarOpen}
                            inspectorOpen={inspectorOpen}
                            mixerOpen={mixerOpen}
                            chatPanelOpen={chatPanelOpen}
                            trackListOpen={trackListOpen}
                            virtualKeyboardOpen={virtualKeyboardOpen}
                            dualViewOpen={dualViewOpen}
                            compact={compactMode}
                        />
                        {framelessChrome ? (
                            <>
                                <Sep />
                                <WindowControls />
                            </>
                        ) : null}
                    </Row>
                </div>
            </div>

            <div className="transport-bar__action-row daw-panel-surface rounded-lg">
                <Row className="transport-bar__action-left min-w-0">
                    {compactMode ? (
                        <div className="transport-bar__playhead">
                            <TransportReadoutWell>{playheadDisplay}</TransportReadoutWell>
                        </div>
                    ) : (
                        <ToolSelector rippleEditing={rippleEditing} onToggleRipple={toggleRippleEditing} />
                    )}
                </Row>

                <TransportControls
                    isPlaying={transport.isPlaying}
                    isRecording={transport.isRecording}
                    isAudioRecording={audioState.isRecording}
                    isLooping={transport.isLooping}
                    overdubEnabled={transport.overdubEnabled}
                    showOverdub={anyMidiTrackArmed}
                    anyTrackArmed={anyTrackArmed}
                    metronomeEnabled={transport.metronomeEnabled}
                    metronomeVolume={transport.metronomeVolume}
                    punchInEnabled={transport.punchInEnabled}
                    countInEnabled={transport.countInEnabled}
                    countInBars={transport.countInBars}
                    loopOnly={layout === 'narrow'}
                    readouts={
                        compactMode ? null : (
                            <TransportReadoutWell>
                                {playheadDisplay}
                                <TempoEditor />
                            </TransportReadoutWell>
                        )
                    }
                    settingsExtras={
                        compactMode ? null : (
                            <>
                                <PunchRecordingControls compact />
                                <SoloModeSelector soloMode={soloMode} />
                            </>
                        )
                    }
                />

                <Row justify="end" gap={3} className="transport-bar__action-right">
                    {hasTimelineSurface ? (
                        <Popover open={isClipNavigatorOpen} onOpenChange={setClipNavigatorOpen}>
                            <Tooltip>
                                <TooltipTrigger asChild>
                                    <PopoverTrigger asChild>
                                        <Button
                                            ref={browseButtonRef}
                                            variant="ghost"
                                            size="icon-sm"
                                            aria-label="Browse timeline clips"
                                            onKeyDown={(event) => {
                                                if (event.key === 'Enter' || event.key === ' ') {
                                                    event.stopPropagation();
                                                }
                                            }}
                                        >
                                            <List className="size-3.5" aria-hidden="true" />
                                        </Button>
                                    </PopoverTrigger>
                                </TooltipTrigger>
                                <TooltipContent>Browse timeline clips</TooltipContent>
                            </Tooltip>
                            <PopoverContent
                                align="end"
                                aria-label="Timeline clip browser"
                                onCloseAutoFocus={(event) => {
                                    if (moreOpenRef.current) {
                                        event.preventDefault();
                                    }
                                }}
                            >
                                <TimelineClipNavigator onClose={closeClipNavigator} />
                            </PopoverContent>
                        </Popover>
                    ) : null}
                    {!compactMode ? (
                        <AutoScrollToggle />
                    ) : (
                        <div className="transport-bar__action-more">
                            <Popover open={moreOpen} onOpenChange={setMorePopoverOpen}>
                                <PopoverTrigger asChild>
                                    <Button
                                        ref={moreTriggerRef}
                                        variant="ghost"
                                        size="icon-sm"
                                        aria-label="More transport controls"
                                    >
                                        <Ellipsis className="size-3.5" aria-hidden="true" />
                                    </Button>
                                </PopoverTrigger>
                                <PopoverContent
                                    ref={moreSurfaceRef}
                                    align="end"
                                    aria-label="More transport controls"
                                    className="daw-sheet-focus"
                                    // The first control's tooltip would open with focus and take the first Escape.
                                    onOpenAutoFocus={(event) => {
                                        event.preventDefault();
                                        moreSurfaceRef.current?.focus();
                                    }}
                                    onCloseAutoFocus={(event) => {
                                        if (clipNavigatorOpenRef.current) {
                                            event.preventDefault();
                                        }
                                    }}
                                >
                                    <div className="space-y-2">
                                        <TempoEditor />
                                        <PunchRecordingControls compact />
                                        <div className="flex items-center gap-1 border-t border-border-soft pt-2">
                                            <AutoScrollToggle />
                                            <ToolSelector
                                                rippleEditing={rippleEditing}
                                                onToggleRipple={toggleRippleEditing}
                                                compact
                                            />
                                            <SoloModeSelector soloMode={soloMode} compact />
                                            <UndoRedoButtons canUndo={undoState.canUndo} canRedo={undoState.canRedo} />
                                        </div>
                                    </div>
                                </PopoverContent>
                            </Popover>
                        </div>
                    )}
                    {hasTransportMeter ? <TransportOutputMeter /> : null}
                </Row>
            </div>
        </Stack>
    );
};
