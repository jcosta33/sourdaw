import type { ReactNode } from 'react';

import { act, cleanup, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';
import { Container } from '#/infra/di/Container';
import { injectDependencies } from '#/infra/di/testing/injectDependencies';
import { createEventBus } from '#/infra/events/createEventBus';
import { useStore } from '#/infra/store/useStore';
import { voiceInputAvailabilityStore, voiceStatusStore } from '#/modules/AiRuntime/stores';
import { type TrackRemovedPayload, type TrackSelectionChangedPayload } from '#/modules/Arrangement/events';
import { type Clip, type Track, clipSelectionStore, trackStore } from '#/modules/Arrangement/stores';
import {
    clearClipSelection,
    hydrateTracksForProject,
    selectTrack,
    setMarqueeSelection,
    setTrackState,
} from '#/modules/Arrangement/useCases';
import { autoSaveHealthStore, type AutoSaveHealthState } from '#/modules/CrdtDocument/stores';
import { togglePlayback } from '#/modules/Transport/useCases';
import { selectorDeclaring, stylesheetRules } from '#/styles/testing/mainStylesheetRules';

import { defaultWorkspaceState } from '../../../models/WorkspaceState';
import { workspaceStore } from '../../../stores/workspaceStore';
import { TransportBar } from '../TransportBar';

const voiceRuntimeMocks = vi.hoisted(() => ({
    isVoiceInputAvailable: vi.fn<() => boolean>(),
    toggleVoiceInput: vi.fn<() => void>(),
    downloadWhisperModel: vi.fn<(options?: { downloadConsent?: boolean }) => Promise<void>>(),
}));

// Mock hooks
vi.mock('#/infra/store/useStore', () => ({
    useStore: vi.fn<typeof useStore>(),
}));

vi.mock('#/modules/AiRuntime/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AiRuntime/useCases')>()),
    isVoiceInputAvailable: voiceRuntimeMocks.isVoiceInputAvailable,
    toggleVoiceInput: voiceRuntimeMocks.toggleVoiceInput,
    downloadWhisperModel: voiceRuntimeMocks.downloadWhisperModel,
}));

const transportState = vi.hoisted(() => ({
    isPlaying: false,
    isRecording: false,
    isLooping: false,
    overdubEnabled: false,
    metronomeEnabled: false,
    metronomeVolume: 0.5,
    punchInEnabled: false,
    countInEnabled: false,
    countInBars: 1,
    tempo: 120,
    timeSignatureNumerator: 4,
    playheadPosition: 0,
}));
const transportMock = vi.hoisted(() => vi.fn());

vi.mock('../../hooks/useTransportState', () => ({
    useTransportState: transportMock.mockReturnValue(transportState),
}));

const audioState = vi.hoisted(() => ({ isRecording: false }));
const audioMock = vi.hoisted(() => vi.fn());
vi.mock('../../hooks/useAudioRecordingState', () => ({
    useAudioRecordingState: audioMock.mockReturnValue(audioState),
}));

const undoState = vi.hoisted(() => ({ canUndo: false, canRedo: false }));
const undoMock = vi.hoisted(() => vi.fn());
vi.mock('../../hooks/useUndoState', () => ({
    useUndoAvailability: undoMock.mockReturnValue(undoState),
    useUndoState: () => ({ lastAction: undefined }),
}));

const projectState = vi.hoisted(() => ({ name: 'Test', dirty: false, initialized: true, loading: false }));
const projectMock = vi.hoisted(() => vi.fn());
vi.mock('../../hooks/useProjectState', () => ({
    useProjectState: projectMock.mockReturnValue(projectState),
}));

vi.mock('#/modules/Transport/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Transport/useCases')>()),
    togglePlayback: vi.fn<typeof togglePlayback>(),
}));

// Mock child components
vi.mock('../Transport/PlayheadDisplay', () => ({
    PlayheadDisplay: () => <div data-testid="playhead-display">0:0:0</div>,
}));

vi.mock('../Transport/TransportOutputMeter', () => ({
    TransportOutputMeter: () => <div data-testid="transport-output-meter" />,
}));

vi.mock('../Transport/AutoScrollToggle', () => ({
    AutoScrollToggle: () => <button data-testid="autoscroll-toggle">AutoScroll</button>,
}));

vi.mock('../Transport/PanelToggles', () => ({
    PanelToggles: ({ keysInMenu = false }: { keysInMenu?: boolean }) => (
        <div data-testid="panel-toggles" role="group" aria-label="Panel toggles">
            <button data-testid="panel-toggle-button">
                <svg data-testid="panel-toggle-icon" />
                Toggle
            </button>
            {keysInMenu ? null : <button type="button">Panel key</button>}
            <button type="button" aria-label="View" />
        </div>
    ),
}));

vi.mock('../Transport/WindowControls', () => ({
    WindowControls: () => <div data-testid="window-controls" />,
}));

const windowChromeMocks = vi.hoisted(() => ({
    frameless: false,
    windowControlsOverlay: false,
    minimize: vi.fn<() => Promise<void>>(),
    toggleMaximize: vi.fn<() => Promise<boolean>>(),
    close: vi.fn<() => Promise<void>>(),
    isMaximized: vi.fn<() => Promise<boolean>>(),
    listenMaximized: vi.fn<(callback: (maximized: boolean) => void) => () => void>(),
    isFullScreen: vi.fn<() => Promise<boolean>>(),
    listenFullScreen: vi.fn<(callback: (fullScreen: boolean) => void) => () => void>(),
}));

vi.mock('#/modules/WorkspaceShell/useCases/windowChrome', () => ({
    windowChromeControls: () => ({
        frameless: windowChromeMocks.frameless,
        windowControlsOverlay: windowChromeMocks.windowControlsOverlay,
        minimize: windowChromeMocks.minimize,
        toggleMaximize: windowChromeMocks.toggleMaximize,
        close: windowChromeMocks.close,
        isMaximized: windowChromeMocks.isMaximized,
        listenMaximized: windowChromeMocks.listenMaximized,
        isFullScreen: windowChromeMocks.isFullScreen,
        listenFullScreen: windowChromeMocks.listenFullScreen,
    }),
}));

/** A case that turns this on gets a first control with a tooltip, as the real Tempo field has. */
const tempoEditorMock = vi.hoisted(() => ({ hasField: false }));
const readoutPopover = vi.hoisted(() => ({ open: false, triggerClicked: vi.fn() }));
vi.mock('#/modules/TimelineEditor/presentations/views', async () => {
    const { Tooltip, TooltipContent, TooltipTrigger } = await import('#/components/ui/tooltip');
    return {
        TempoEditor: () => (
            <div data-testid="tempo-editor">
                Tempo
                {tempoEditorMock.hasField ? (
                    <Tooltip>
                        <TooltipTrigger asChild>
                            <button type="button">Tempo field</button>
                        </TooltipTrigger>
                        <TooltipContent>Tempo tooltip</TooltipContent>
                    </Tooltip>
                ) : null}
                {readoutPopover.open ? (
                    <>
                        <button
                            type="button"
                            aria-haspopup="dialog"
                            aria-expanded
                            onClick={readoutPopover.triggerClicked}
                        >
                            4/4
                        </button>
                        <div role="dialog" aria-label="Time signature" />
                    </>
                ) : null}
            </div>
        ),
    };
});

// Spread `importOriginal` first: an exhaustive factory resolves any export added
// to the barrel later to `undefined`, and the transport bar renders these, so the
// whole file fails.
vi.mock('#/modules/Project/presentations/views', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Project/presentations/views')>()),
    RecentProjectsMenu: ({ name }: { name: string }) => (
        <button type="button" data-testid="project-name">
            {name}
        </button>
    ),
    // Shaped like the inline popups this row really hosts: an open surface that
    // announces itself by ARIA role, whose rows and labels are plain divs. That
    // shape is what the row's drag region has to leave clickable.
    MissingMediaPanel: () => (
        <div data-testid="missing-media-panel">
            <div role="menu" aria-label="Arrangement menu">
                <div data-testid="arrangement-menu-label">Arrangements</div>
            </div>
        </div>
    ),
}));

vi.mock('../PromptBar', () => ({
    PromptBar: ({ voiceControl }: { voiceControl?: ReactNode }) => <div data-testid="prompt-bar">{voiceControl}</div>,
}));

vi.mock('#/components/daw/DawInlineHint', () => ({
    DawInlineHint: ({ children }: { children: ReactNode }) => <div data-testid="inline-hint">{children}</div>,
}));

let voiceStatus = { isListening: false, transcribing: false };
let voiceInputAvailable = false;
let autoSaveHealthState: AutoSaveHealthState = { status: 'healthy' };

// jsdom applies no CSS, so a rendered class name proves nothing about the drag
// region; match the element against the selector declared for the property.
const STYLESHEET_DRAG_REGION_SELECTOR = selectorDeclaring('app-region', 'drag');
// The window buttons keep their size when the page is zoomed, so the room left for them is divided by the zoom.
const STYLESHEET_TITLEBAR_BUTTONS_SELECTOR = selectorDeclaring(
    '--window-buttons-inset',
    'calc(80px / var(--display-scale, 1))'
);
const STYLESHEET_TITLEBAR_INSET_SELECTOR = selectorDeclaring('margin-left', 'var(--window-buttons-inset)');
const STYLESHEET_TITLEBAR_WIDTH_SELECTOR = selectorDeclaring(
    'width',
    'calc(min(env(titlebar-area-x, 0px) + env(titlebar-area-width, 100%), 100%) - var(--window-buttons-inset))'
);
const VIEWPORT_FULL_WIDTH = 1440;
const VIEWPORT_COMPACT_WIDTH = 1024;
const VIEWPORT_NARROW_WIDTH = 819;

const setViewportWidth = (width: number): void => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: width });
};

const makeBrowseTrack = (id: string, name: string, clipId: string, clipName: string): Track => {
    const clip: Clip = {
        id: clipId,
        trackId: id,
        name: clipName,
        type: 'midi',
        startBeat: 0,
        endBeat: 4,
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#ffffff',
        locked: false,
        muted: false,
    };
    return {
        id,
        name,
        kind: 'midi',
        muted: false,
        soloed: false,
        armed: false,
        gain: 1,
        pan: 0,
        color: '#ffffff',
        clips: [clip],
        devices: [],
        sends: [],
        midiFx: [],
        frozen: false,
        freezeState: { status: 'unfrozen' },
        parentId: null,
        collapsed: false,
        inputMonitoring: 'auto',
        hidden: false,
        disabled: false,
        height: 64,
        outputId: 'master',
        automationMode: 'read',
        groupId: null,
        soloSafe: false,
        notes: '',
        inputId: null,
        activeAlternativeId: `${id}-alternative`,
        alternatives: [{ id: `${id}-alternative`, name: 'Main', clips: [clip] }],
        vcaGroupId: null,
        midiOutputTrackId: null,
        followChordTrack: false,
    };
};

describe('TransportBar', () => {
    let restoreTracks: (() => void) | null = null;

    afterEach(() => {
        restoreTracks?.();
        restoreTracks = null;
    });

    beforeEach(() => {
        voiceStatus = { isListening: false, transcribing: false };
        voiceInputAvailable = false;
        voiceRuntimeMocks.isVoiceInputAvailable.mockClear();
        voiceRuntimeMocks.toggleVoiceInput.mockClear();
        voiceRuntimeMocks.downloadWhisperModel.mockClear();
        voiceRuntimeMocks.downloadWhisperModel.mockResolvedValue(undefined);
        voiceRuntimeMocks.isVoiceInputAvailable.mockReturnValue(false);
        windowChromeMocks.frameless = false;
        windowChromeMocks.windowControlsOverlay = false;
        windowChromeMocks.toggleMaximize.mockClear();
        windowChromeMocks.toggleMaximize.mockResolvedValue(true);
        windowChromeMocks.isFullScreen.mockReset();
        windowChromeMocks.isFullScreen.mockResolvedValue(false);
        windowChromeMocks.listenFullScreen.mockReset();
        windowChromeMocks.listenFullScreen.mockReturnValue(() => undefined);
        // Reset the hoisted hook return-values to defaults after clearAllMocks.
        transportState.isRecording = false;
        transportState.isPlaying = false;
        transportState.metronomeEnabled = false;
        transportState.countInEnabled = false;
        undoState.canUndo = false;
        undoState.canRedo = false;
        projectState.name = 'Test';
        projectState.dirty = false;
        projectState.initialized = true;
        projectState.loading = false;
        autoSaveHealthState = { status: 'healthy' };
        setViewportWidth(VIEWPORT_FULL_WIDTH);
        vi.mocked(useStore).mockImplementation((store, defaultValue) => {
            if (store === voiceStatusStore) {
                return voiceStatus;
            }
            if (store === voiceInputAvailabilityStore) {
                return { hasVerifiedLocalModel: voiceInputAvailable };
            }
            if (store === autoSaveHealthStore) {
                return autoSaveHealthState;
            }
            // Return the caller's defaultValue so workspaceState/undo/etc. get
            // their proper defaults; override per-test via the trackStore check.
            return defaultValue ?? {};
        });
    });

    const renderTransportBar = () =>
        render(
            <TooltipProvider delayDuration={0}>
                <TransportBar onReviewRun={() => undefined} />
            </TooltipProvider>
        );

    // The position's text colours are measured against the recess floor, so this is the surface it needs.
    it.each([VIEWPORT_FULL_WIDTH, VIEWPORT_COMPACT_WIDTH])(
        'draws the position in a recessed well at %i wide',
        (width) => {
            setViewportWidth(width);
            renderTransportBar();

            expect(screen.getByTestId('playhead-display').closest('.daw-recess')).not.toBeNull();
        }
    );

    it('holds the output meter from 1296 wide and not below', () => {
        setViewportWidth(1296);
        renderTransportBar();
        expect(screen.getAllByTestId('transport-output-meter')).toHaveLength(1);

        setViewportWidth(1295);
        act(() => {
            window.dispatchEvent(new Event('resize'));
        });

        expect(screen.queryByTestId('transport-output-meter')).not.toBeInTheDocument();
    });

    describe('timeline clip browsing', () => {
        let restoreBrowseFixture: (() => void) | null = null;

        beforeEach(() => {
            const eventBus = createEventBus<{
                'track.removed': TrackRemovedPayload;
                'track.selectionChanged': TrackSelectionChangedPayload;
            }>();
            injectDependencies(selectTrack, { eventBus });

            const originalTracks = trackStore.value;
            const originalSelection = clipSelectionStore.value;
            const originalWorkspace = workspaceStore.value;
            if (originalTracks === null || originalSelection === null) {
                throw new Error('Browse fixtures require initialized Arrangement stores');
            }
            expect(originalSelection.selectedClipId).toBeNull();
            expect(originalSelection.selectedClipIds).toEqual([]);
            restoreBrowseFixture = () => {
                setTrackState(originalTracks);
                clearClipSelection();
                setMarqueeSelection(originalSelection.marqueeSelection);
                workspaceStore.set(originalWorkspace);
            };
            hydrateTracksForProject({
                tracks: [
                    makeBrowseTrack('voice', 'Voice', 'verse', 'Verse'),
                    makeBrowseTrack('drums', 'Drums', 'fill', 'Fill'),
                ],
            });
            clearClipSelection();
            setMarqueeSelection(null);
            workspaceStore.set({ ...defaultWorkspaceState, mode: 'arrange', trackListOpen: true });
            vi.mocked(useStore).mockImplementation((store, defaultValue) => {
                if (store === trackStore) {
                    return trackStore.value;
                }
                if (store === workspaceStore) {
                    return workspaceStore.value;
                }
                if (store === voiceStatusStore) {
                    return voiceStatus;
                }
                if (store === voiceInputAvailabilityStore) {
                    return { hasVerifiedLocalModel: voiceInputAvailable };
                }
                return defaultValue ?? {};
            });
        });

        afterEach(() => {
            cleanup();
            restoreBrowseFixture?.();
            restoreBrowseFixture = null;
            Container.clear();
        });

        const optionsKey = (): HTMLElement => screen.getByRole('button', { name: 'Playback options' });
        const clipsRow = (): HTMLElement => screen.getByRole('button', { name: 'Clips in the Timeline' });
        const openClips = (): void => {
            fireEvent.click(optionsKey());
            fireEvent.click(clipsRow());
        };
        /** The first Escape returns from the browser to the options, the second closes them. */
        const escapeOutOfClips = async (listbox: HTMLElement): Promise<void> => {
            fireEvent.keyDown(listbox, { key: 'Escape' });
            expect(screen.queryByRole('listbox', { name: 'Timeline clips' })).not.toBeInTheDocument();
            await waitFor(() => expect(clipsRow()).toHaveFocus());
            fireEvent.keyDown(clipsRow(), { key: 'Escape' });
            await waitFor(() => expect(optionsKey()).toHaveFocus());
            expect(screen.queryByRole('dialog', { name: 'Playback options' })).not.toBeInTheDocument();
        };

        it.each([VIEWPORT_FULL_WIDTH, VIEWPORT_COMPACT_WIDTH, VIEWPORT_NARROW_WIDTH])(
            'opens a real clip listbox for named clips on distinct visible tracks at width %s',
            async (width) => {
                setViewportWidth(width);
                workspaceStore.set({ ...defaultWorkspaceState, trackListOpen: false });
                renderTransportBar();
                openClips();

                const listbox = screen.getByRole('listbox', { name: 'Timeline clips' });
                expect(listbox).toBeVisible();
                expect(within(listbox).getByRole('option', { name: /Verse, Voice/ })).toBeInTheDocument();
                expect(within(listbox).getByRole('option', { name: /Fill, Drums/ })).toBeInTheDocument();
                await waitFor(() => expect(screen.getByRole('searchbox', { name: 'Search clips' })).toHaveFocus());
                act(() => listbox.focus());
                fireEvent.keyDown(listbox, { key: ' ' });
                expect(clipSelectionStore.value?.selectedClipIds).toEqual(['verse']);
                expect(within(listbox).getByRole('option', { name: /Verse, Voice/ })).toHaveAttribute(
                    'aria-selected',
                    'true'
                );
                const selectedClipStatuses = screen
                    .getAllByRole('status')
                    .filter((status) => status.textContent?.startsWith('Selected Verse, Voice'));
                expect(selectedClipStatuses).toHaveLength(1);
                expect(selectedClipStatuses[0]).toHaveTextContent('Selected Verse, Voice');
                await escapeOutOfClips(listbox);
            }
        );

        it('selects the active clip on Enter and keeps the clip browser open and focused', async () => {
            renderTransportBar();
            openClips();

            const listbox = screen.getByRole('listbox', { name: 'Timeline clips' });
            await waitFor(() => expect(screen.getByRole('searchbox', { name: 'Search clips' })).toHaveFocus());
            act(() => listbox.focus());
            fireEvent.keyDown(listbox, { key: 'ArrowDown' });
            fireEvent.keyDown(listbox, { key: 'Enter' });

            expect(trackStore.value?.selectedTrackId).toBe('drums');
            expect(clipSelectionStore.value?.selectedClipIds).toEqual(['fill']);
            expect(screen.getByRole('listbox', { name: 'Timeline clips' })).toBe(listbox);
            expect(listbox).toHaveFocus();
            expect(screen.getByRole('dialog', { name: 'Playback options' })).toBeInTheDocument();
        });

        it('leaves the browser through its Back row', async () => {
            renderTransportBar();
            openClips();

            fireEvent.click(screen.getByRole('button', { name: 'Back' }));

            expect(screen.queryByRole('listbox', { name: 'Timeline clips' })).not.toBeInTheDocument();
            await waitFor(() => expect(clipsRow()).toHaveFocus());
        });

        it('keeps the same options key, active option and focused listbox across layout changes', async () => {
            renderTransportBar();
            const key = optionsKey();
            openClips();
            const listbox = screen.getByRole('listbox', { name: 'Timeline clips' });
            await waitFor(() => expect(screen.getByRole('searchbox', { name: 'Search clips' })).toHaveFocus());
            act(() => listbox.focus());
            fireEvent.keyDown(listbox, { key: 'End' });
            fireEvent.keyDown(listbox, { key: ' ' });
            const activeId = listbox.getAttribute('aria-activedescendant');
            expect(activeId).toBeTruthy();
            expect(clipSelectionStore.value?.selectedClipIds).toEqual(['fill']);

            setViewportWidth(VIEWPORT_COMPACT_WIDTH);
            act(() => {
                window.dispatchEvent(new Event('resize'));
            });
            expect(optionsKey()).toBe(key);
            expect(screen.getByRole('listbox', { name: 'Timeline clips' })).toBe(listbox);
            expect(listbox).toHaveAttribute('aria-activedescendant', activeId);
            expect(listbox).toHaveFocus();
            expect(clipSelectionStore.value?.selectedClipIds).toEqual(['fill']);
            await escapeOutOfClips(listbox);
            setViewportWidth(VIEWPORT_FULL_WIDTH);
            act(() => {
                window.dispatchEvent(new Event('resize'));
            });
            expect(optionsKey()).toBe(key);
            expect(key).toHaveFocus();
        });

        it('claims options key activation locally while leaving native activation and other keys intact', () => {
            renderTransportBar();
            const key = optionsKey();
            const windowKeydown = vi.fn<(event: KeyboardEvent) => void>();
            window.addEventListener('keydown', windowKeydown);
            try {
                expect(fireEvent.keyDown(key, { key: 'Enter' })).toBe(true);
                expect(fireEvent.keyDown(key, { key: ' ' })).toBe(true);
                expect(windowKeydown).not.toHaveBeenCalled();
                fireEvent.keyDown(key, { key: 'Tab' });
                expect(windowKeydown).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ key: 'Tab' }));
            } finally {
                window.removeEventListener('keydown', windowKeydown);
            }
        });

        it('keeps Playback options and More as sibling disclosures with their own Escape focus return', async () => {
            setViewportWidth(VIEWPORT_NARROW_WIDTH);
            renderTransportBar();
            const key = optionsKey();
            const more = screen.getByRole('button', { name: 'More transport controls' });
            fireEvent.click(more);
            expect(screen.getByRole('dialog', { name: 'More transport controls' })).toBeInTheDocument();
            act(() => key.focus());
            fireEvent.click(key);
            await waitFor(() => expect(more).toHaveAttribute('aria-expanded', 'false'));
            expect(screen.queryByRole('dialog', { name: 'More transport controls' })).not.toBeInTheDocument();
            const options = screen.getByRole('dialog', { name: 'Playback options' });
            fireEvent.keyDown(options, { key: 'Escape' });
            await waitFor(() => expect(key).toHaveFocus());

            fireEvent.click(key);
            act(() => more.focus());
            fireEvent.click(more);
            await waitFor(() =>
                expect(screen.queryByRole('dialog', { name: 'Playback options' })).not.toBeInTheDocument()
            );
            const moreDialog = screen.getByRole('dialog', { name: 'More transport controls' });
            await waitFor(() => expect(moreDialog.contains(document.activeElement)).toBe(true));
            fireEvent.keyDown(moreDialog, { key: 'Escape' });
            await waitFor(() => expect(more).toHaveFocus());
            expect(key).toHaveAttribute('aria-expanded', 'false');
        });

        it('preserves outside focus when the clip browser dismisses', async () => {
            renderTransportBar();
            openClips();
            await waitFor(() => expect(screen.getByRole('searchbox', { name: 'Search clips' })).toHaveFocus());
            const outside = document.createElement('button');
            outside.textContent = 'Outside action';
            document.body.appendChild(outside);
            try {
                act(() => outside.focus());
                await waitFor(() =>
                    expect(screen.queryByRole('listbox', { name: 'Timeline clips' })).not.toBeInTheDocument()
                );
                expect(outside).toHaveFocus();
            } finally {
                outside.remove();
            }
        });

        it('disposes the clip browser when the timeline becomes unavailable rather than reopening stale state', async () => {
            const rendered = renderTransportBar();
            openClips();
            await waitFor(() => expect(screen.getByRole('searchbox', { name: 'Search clips' })).toHaveFocus());
            workspaceStore.set({ ...defaultWorkspaceState, mode: 'automation' });
            rendered.rerender(
                <TooltipProvider>
                    <TransportBar onReviewRun={() => undefined} />
                </TooltipProvider>
            );
            expect(clipsRow()).toBeDisabled();
            expect(screen.queryByRole('listbox', { name: 'Timeline clips' })).not.toBeInTheDocument();
            expect(screen.getByRole('dialog', { name: 'Playback options' })).toHaveFocus();
            workspaceStore.set({ ...defaultWorkspaceState, mode: 'clip' });
            rendered.rerender(
                <TooltipProvider>
                    <TransportBar onReviewRun={() => undefined} />
                </TooltipProvider>
            );
            expect(clipsRow()).toBeEnabled();
            expect(screen.queryByRole('listbox', { name: 'Timeline clips' })).not.toBeInTheDocument();
            hydrateTracksForProject({ tracks: [] });
            rendered.rerender(
                <TooltipProvider>
                    <TransportBar onReviewRun={() => undefined} />
                </TooltipProvider>
            );
            expect(clipsRow()).toBeDisabled();
        });
    });

    it('should render correctly', () => {
        const { container } = render(<TransportBar onReviewRun={() => undefined} />);
        expect(container.firstChild).toBeTruthy();
    });

    it('provides the integrated desktop title-bar drag region', () => {
        renderTransportBar();

        expect(screen.getByTestId('window-titlebar-region')).toHaveClass('desktop-titlebar-region');
    });

    it('leaves the titlebar row draggable by nothing when the shell runs neither desktop chrome', () => {
        renderTransportBar();

        const region = screen.getByTestId('window-titlebar-region');
        expect(region.matches(STYLESHEET_DRAG_REGION_SELECTOR)).toBe(false);
        expect(region.matches(STYLESHEET_TITLEBAR_INSET_SELECTOR)).toBe(false);
    });

    it('marks the titlebar row as the frameless drag region and mounts the window controls', () => {
        windowChromeMocks.frameless = true;
        renderTransportBar();

        const region = screen.getByTestId('window-titlebar-region');
        expect(region).toHaveClass('desktop-titlebar-region--frameless');
        expect(region.matches(STYLESHEET_DRAG_REGION_SELECTOR)).toBe(true);
        // Linux draws its own controls inside the row, so nothing insets it.
        expect(region.matches(STYLESHEET_TITLEBAR_INSET_SELECTOR)).toBe(false);
        expect(screen.getByTestId('window-controls')).toBeInTheDocument();
    });

    it('insets the titlebar row past the overlaid native controls and mounts none of its own', () => {
        windowChromeMocks.windowControlsOverlay = true;
        renderTransportBar();

        const region = screen.getByTestId('window-titlebar-region');
        expect(region.matches(STYLESHEET_TITLEBAR_BUTTONS_SELECTOR)).toBe(true);
        expect(region.matches(STYLESHEET_TITLEBAR_INSET_SELECTOR)).toBe(true);
        expect(region.matches(STYLESHEET_TITLEBAR_WIDTH_SELECTOR)).toBe(true);
        expect(region.matches(STYLESHEET_DRAG_REGION_SELECTOR)).toBe(true);
        // The traffic lights are the platform's own; the app draws none.
        expect(screen.queryByTestId('window-controls')).not.toBeInTheDocument();
    });

    it('leaves no room for the window buttons in a window that is already in full screen', async () => {
        windowChromeMocks.windowControlsOverlay = true;
        windowChromeMocks.isFullScreen.mockResolvedValue(true);
        renderTransportBar();

        const region = screen.getByTestId('window-titlebar-region');
        await waitFor(() => expect(region).not.toHaveClass('desktop-titlebar-region--overlay'));
        expect(region.matches(STYLESHEET_TITLEBAR_INSET_SELECTOR)).toBe(false);
    });

    it('gives the room up on entering full screen and takes it back on leaving', async () => {
        const unsubscribe = vi.fn<() => void>();
        let report: ((fullScreen: boolean) => void) | undefined;
        windowChromeMocks.windowControlsOverlay = true;
        windowChromeMocks.listenFullScreen.mockImplementation((callback) => {
            report = callback;
            return unsubscribe;
        });
        const { unmount } = renderTransportBar();
        await act(async () => {});
        const region = screen.getByTestId('window-titlebar-region');
        expect(region).toHaveClass('desktop-titlebar-region--overlay');

        act(() => report?.(true));
        expect(region).not.toHaveClass('desktop-titlebar-region--overlay');

        act(() => report?.(false));
        expect(region).toHaveClass('desktop-titlebar-region--overlay');

        expect(unsubscribe).not.toHaveBeenCalled();
        unmount();
        expect(unsubscribe).toHaveBeenCalledTimes(1);
    });

    it('asks the shell nothing about full screen where no window buttons overlay the page', () => {
        renderTransportBar();

        expect(windowChromeMocks.isFullScreen).not.toHaveBeenCalled();
        expect(windowChromeMocks.listenFullScreen).not.toHaveBeenCalled();
    });

    it('asks the tooltips of the transport row, and not of the project bar, to hang below it', () => {
        renderTransportBar();

        const askingBar = screen.getByTestId('transport-stop').closest('[data-tooltips-below]');

        expect(askingBar).toHaveClass('transport-bar__action-row');
        expect(screen.getByTestId('window-titlebar-region').closest('[data-tooltips-below]')).toBeNull();
    });

    it('draws no window margin strip when the shell runs neither desktop chrome', () => {
        renderTransportBar();

        expect(screen.queryByTestId('window-titlebar-strip')).not.toBeInTheDocument();
    });

    it('drags the frameless window by the margin above the project plate and maximizes on a double-click', () => {
        windowChromeMocks.frameless = true;
        renderTransportBar();

        const strip = screen.getByTestId('window-titlebar-strip');
        expect(strip.matches(STYLESHEET_DRAG_REGION_SELECTOR)).toBe(true);
        expect(strip.matches(STYLESHEET_TITLEBAR_INSET_SELECTOR)).toBe(false);
        fireEvent.doubleClick(strip);
        expect(windowChromeMocks.toggleMaximize).toHaveBeenCalledTimes(1);
    });

    it('drags the overlaid window by the margin above the project plate and leaves its double-click to the system', () => {
        windowChromeMocks.windowControlsOverlay = true;
        renderTransportBar();

        const strip = screen.getByTestId('window-titlebar-strip');
        expect(strip.matches(STYLESHEET_DRAG_REGION_SELECTOR)).toBe(true);
        expect(strip.matches(STYLESHEET_TITLEBAR_INSET_SELECTOR)).toBe(false);
        fireEvent.doubleClick(strip);
        expect(windowChromeMocks.toggleMaximize).not.toHaveBeenCalled();
    });

    it('lays the drag strip in the 6px margin above the header', () => {
        windowChromeMocks.frameless = true;
        renderTransportBar();
        const strip = screen.getByTestId('window-titlebar-strip');

        const rules = stylesheetRules().filter(
            ({ selector, declarations }) =>
                declarations.some(({ property, value }) => property === 'bottom' && value === '100%') &&
                strip.matches(selector)
        );

        expect(rules).toHaveLength(1);
        expect(rules[0]?.declarations).toContainEqual({ property: 'position', value: 'absolute' });
        expect(rules[0]?.declarations).toContainEqual({ property: 'height', value: '6px' });
        expect(rules[0]?.conditional).toEqual([]);
    });

    it('leaves a double-click on the overlaid titlebar row to the operating system', () => {
        windowChromeMocks.windowControlsOverlay = true;
        renderTransportBar();

        fireEvent.doubleClick(screen.getByTestId('window-titlebar-region'));

        expect(windowChromeMocks.toggleMaximize).not.toHaveBeenCalled();
    });

    it('toggles maximize on a double-click on the titlebar row itself', () => {
        windowChromeMocks.frameless = true;
        renderTransportBar();

        fireEvent.doubleClick(screen.getByTestId('window-titlebar-region'));

        expect(windowChromeMocks.toggleMaximize).toHaveBeenCalledTimes(1);
    });

    it('keeps the whole Undo/Redo group out of the drag region while both keys are unavailable', () => {
        windowChromeMocks.frameless = true;
        renderTransportBar();
        expect(screen.getByRole('button', { name: 'Undo' })).toBeDisabled();
        expect(screen.getByRole('button', { name: 'Redo' })).toBeDisabled();

        fireEvent.doubleClick(screen.getByRole('group', { name: 'Undo/Redo' }));
        expect(windowChromeMocks.toggleMaximize).not.toHaveBeenCalled();

        fireEvent.doubleClick(screen.getByTestId('window-titlebar-region'));
        expect(windowChromeMocks.toggleMaximize).toHaveBeenCalledTimes(1);
    });

    it('does not toggle maximize when the double-click lands on an interactive element', () => {
        windowChromeMocks.frameless = true;
        renderTransportBar();

        fireEvent.doubleClick(screen.getByTestId('panel-toggle-button'));

        expect(windowChromeMocks.toggleMaximize).not.toHaveBeenCalled();
    });

    it('does not toggle maximize when the double-click lands on an interactive SVG child', () => {
        windowChromeMocks.frameless = true;
        renderTransportBar();

        fireEvent.doubleClick(screen.getByTestId('panel-toggle-icon'));

        expect(windowChromeMocks.toggleMaximize).not.toHaveBeenCalled();
    });

    it('does not toggle maximize when the double-click lands inside an open popup in the row', () => {
        windowChromeMocks.frameless = true;
        renderTransportBar();

        // A menu label is a plain div: only the surface around it marks the
        // click as the menu's rather than the window's, so resizing the window
        // out from under an open menu is the regression this pins.
        fireEvent.doubleClick(screen.getByTestId('arrangement-menu-label'));

        expect(windowChromeMocks.toggleMaximize).not.toHaveBeenCalled();
    });

    it('should show play button', () => {
        render(<TransportBar onReviewRun={() => undefined} />);
        expect(screen.getByRole('button', { name: 'Play' })).toBeInTheDocument();
    });

    it('should call togglePlay when play button is clicked', () => {
        render(<TransportBar onReviewRun={() => undefined} />);
        const playButton = screen.getByRole('button', { name: 'Play' });
        fireEvent.click(playButton);
        expect(togglePlayback).toHaveBeenCalled();
    });

    it('hides VoiceButton before AiRuntime verifies a local model', () => {
        renderTransportBar();

        expect(screen.queryByRole('button', { name: /Voice command/ })).not.toBeInTheDocument();
    });

    it('offers the enable-voice setup on the desktop runtime and turns its confirmation into consent', async () => {
        // The desktop marker the preload publishes; the affordance exists only there.
        Reflect.set(window, 'sourdaw', {});
        try {
            renderTransportBar();

            fireEvent.click(screen.getByTestId('voice-setup-button'));
            fireEvent.click(await screen.findByTestId('voice-setup-download-button'));

            expect(voiceRuntimeMocks.downloadWhisperModel).toHaveBeenCalledWith({ downloadConsent: true });
        } finally {
            Reflect.deleteProperty(window, 'sourdaw');
        }
    });

    it('offers no enable-voice setup off the desktop runtime', () => {
        renderTransportBar();

        expect(screen.queryByTestId('voice-setup-button')).not.toBeInTheDocument();
    });

    it('passes the native browser event through the voice-button admission seam', () => {
        voiceInputAvailable = true;
        voiceStatus = { isListening: false, transcribing: true };

        renderTransportBar();

        const voiceButton = screen.getByRole('button', { name: 'Stop voice command' });
        expect(voiceButton).toHaveAttribute('aria-pressed', 'true');

        fireEvent.click(voiceButton);

        expect(voiceRuntimeMocks.toggleVoiceInput).toHaveBeenCalledWith(expect.any(Event));
    });

    it.each([false, true])('paints the header and both plates from the shared sheet alone (recording: %s)', (on) => {
        transportState.isRecording = on;
        renderTransportBar();

        const header = screen.getByRole('toolbar', { name: 'Transport controls' });
        const plates = Array.from(header.children);
        expect(plates).toHaveLength(2);
        for (const plate of plates) {
            expect(plate).toHaveClass('daw-panel-surface', 'rounded-lg');
        }
        for (const surface of [header, ...plates]) {
            expect(surface).not.toHaveAttribute('style');
            expect(surface.className).not.toMatch(/black|bg-|shadow/u);
        }
        expect(header.outerHTML).not.toContain('rgba(10');
    });

    it('marks recording with the pressed Record key, its bright disc and the status text', () => {
        transportState.isRecording = true;
        renderTransportBar();

        const record = screen.getByRole('button', { name: 'Stop recording', pressed: true });
        expect(record).toHaveClass('daw-key-on');
        expect(record.querySelector('svg')).toHaveClass('fill-lamp-record');
        expect(screen.getByText('Recording')).toHaveAttribute('role', 'status');
    });

    it('puts undo and redo in the project row', () => {
        renderTransportBar();

        const row = within(screen.getByTestId('window-titlebar-region'));
        expect(row.getByRole('button', { name: 'Undo' })).toBeInTheDocument();
        expect(row.getByRole('button', { name: 'Redo' })).toBeInTheDocument();
    });

    it.each([
        { width: 1000, shown: true },
        { width: 999, shown: false },
    ])('keeps the four toggles in the row from 1000px up (width: $width)', ({ width, shown }) => {
        setViewportWidth(width);
        renderTransportBar();

        expect(screen.getByTestId('transport-loop')).toBeInTheDocument();
        for (const testId of ['transport-metronome', 'transport-punch', 'transport-countin']) {
            expect(screen.queryAllByTestId(testId)).toHaveLength(shown ? 1 : 0);
        }
    });

    it('derives showOverdub from armed midi tracks and surfaces the overdub control', () => {
        // An armed MIDI track must make the overdub control visible (showOverdub=true).
        const originalTracks = trackStore.value;
        if (originalTracks === null) {
            throw new Error('Arrangement trackStore must be initialized');
        }
        restoreTracks = () => setTrackState(originalTracks);
        setTrackState({
            tracks: [{ ...makeBrowseTrack('t1', 'T1', 'c1', 'C1'), armed: true, kind: 'midi' }],
            selectedTrackId: null,
        });

        renderTransportBar();
        fireEvent.click(screen.getByRole('button', { name: 'Playback options' }));

        expect(screen.getByRole('button', { name: 'Overdub' })).not.toHaveAttribute('aria-disabled');
    });

    it('keeps the overdub option unavailable when only audio tracks are armed', () => {
        const originalTracks = trackStore.value;
        if (originalTracks === null) {
            throw new Error('Arrangement trackStore must be initialized');
        }
        restoreTracks = () => setTrackState(originalTracks);
        setTrackState({
            tracks: [{ ...makeBrowseTrack('t1', 'T1', 'c1', 'C1'), armed: true, kind: 'audio' }],
            selectedTrackId: null,
        });

        renderTransportBar();

        // showOverdub requires an armed MIDI track.
        fireEvent.click(screen.getByRole('button', { name: 'Playback options' }));
        expect(screen.getByRole('button', { name: 'Overdub' })).toHaveAttribute('aria-disabled', 'true');
    });

    it('keeps the overdub option unavailable when no tracks are armed', () => {
        renderTransportBar();

        fireEvent.click(screen.getByRole('button', { name: 'Playback options' }));
        expect(screen.getByRole('button', { name: 'Overdub' })).toHaveAttribute('aria-disabled', 'true');
    });

    it('opens Playback options on its own surface with no tooltip, and one Escape returns to the key', async () => {
        renderTransportBar();
        const key = screen.getByRole('button', { name: 'Playback options' });
        act(() => key.focus());

        fireEvent.click(key);

        const options = screen.getByRole('dialog', { name: 'Playback options' });
        expect(options).toHaveFocus();
        expect(within(options).queryByRole('tooltip')).not.toBeInTheDocument();
        await waitFor(() => expect(screen.queryByRole('tooltip')).not.toBeInTheDocument());

        fireEvent.keyDown(options, { key: 'Escape' });

        expect(options).not.toBeInTheDocument();
        await waitFor(() => expect(key).toHaveFocus());
    });

    it('lets the first Escape give up a typed punch position and the second close Playback options', () => {
        renderTransportBar();
        fireEvent.click(screen.getByRole('button', { name: 'Playback options' }));
        const options = screen.getByRole('dialog', { name: 'Playback options' });
        const punchIn = within(options).getByLabelText('Punch-in position in bars and beats');
        const stored = punchIn.getAttribute('value');
        act(() => punchIn.focus());
        fireEvent.change(punchIn, { target: { value: '9.3' } });

        fireEvent.keyDown(punchIn, { key: 'Escape' });

        expect(options).toBeInTheDocument();
        expect(punchIn).toHaveAttribute('value', stored);

        fireEvent.keyDown(punchIn, { key: 'Escape' });

        expect(options).not.toBeInTheDocument();
    });

    it.each([
        { width: 1180, inRow: true },
        { width: 1179, inRow: false },
        { width: 1000, inRow: false },
    ])('holds Ripple and Follow in the row or in Playback options (width: $width)', ({ width, inRow }) => {
        setViewportWidth(width);
        renderTransportBar();

        expect(screen.queryAllByTestId('tool-ripple')).toHaveLength(inRow ? 1 : 0);
        expect(screen.queryAllByTestId('autoscroll-toggle')).toHaveLength(inRow ? 1 : 0);
        expect(screen.getByRole('button', { name: 'Undo' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Redo' })).toBeInTheDocument();
        expect(screen.getByTestId('tempo-editor')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'More transport controls' })).not.toBeInTheDocument();

        fireEvent.click(screen.getByRole('button', { name: 'Playback options' }));
        const options = within(screen.getByRole('dialog', { name: 'Playback options' }));
        expect(options.queryAllByRole('button', { name: 'Ripple' })).toHaveLength(inRow ? 0 : 1);
        expect(options.queryAllByRole('button', { name: 'Follow Playhead' })).toHaveLength(inRow ? 0 : 1);
        expect(options.queryByRole('button', { name: 'Metronome' })).not.toBeInTheDocument();
    });

    it('moves the three toggles into Playback options and leaves punch and solo out of More below 1000px', () => {
        setViewportWidth(999);
        renderTransportBar();
        fireEvent.click(screen.getByRole('button', { name: 'More transport controls' }));
        const more = within(screen.getByRole('dialog', { name: 'More transport controls' }));
        expect(more.queryByRole('group', { name: 'Punch recording controls' })).not.toBeInTheDocument();
        expect(more.queryByRole('radiogroup', { name: 'Solo mode' })).not.toBeInTheDocument();

        const key = screen.getByRole('button', { name: 'Playback options' });
        act(() => key.focus());
        fireEvent.click(key);
        const options = within(screen.getByRole('dialog', { name: 'Playback options' }));
        for (const name of ['Metronome', 'Punch', 'Count-in', 'Ripple', 'Follow Playhead']) {
            expect(options.getByRole('button', { name })).toBeInTheDocument();
        }
    });

    it('forwards undo availability into the undo button (disabled when nothing to undo)', () => {
        undoState.canUndo = false;

        renderTransportBar();

        // The undo button is present but disabled when canUndo is false.
        const undoButton = screen.getByRole('button', { name: /undo/i });
        expect(undoButton).toBeDisabled();
    });

    it('enables the undo button when canUndo is true', () => {
        undoState.canUndo = true;

        renderTransportBar();

        const undoButton = screen.getByRole('button', { name: /undo/i });
        expect(undoButton).not.toBeDisabled();
    });

    it('forwards project name and dirty state into ProjectName', () => {
        projectState.name = 'Custom Song';
        projectState.dirty = true;

        renderTransportBar();

        expect(screen.getByText('Custom Song')).toBeInTheDocument();
        expect(screen.getByTitle('Unsaved changes')).toBeInTheDocument();
    });

    it.each([VIEWPORT_FULL_WIDTH, VIEWPORT_COMPACT_WIDTH])(
        'keeps the project key, missing media, Undo and Redo in the title row at width %i',
        (width) => {
            setViewportWidth(width);
            renderTransportBar();

            const titleRow = within(screen.getByTestId('window-titlebar-region'));
            expect(titleRow.getByTestId('project-name')).toBeInTheDocument();
            expect(titleRow.getByTestId('missing-media-panel')).toBeInTheDocument();
            expect(titleRow.getByRole('group', { name: 'Undo/Redo' })).toBeInTheDocument();
        }
    );

    it('admits compact controls from the viewport width rather than the header contents', () => {
        setViewportWidth(VIEWPORT_COMPACT_WIDTH);
        renderTransportBar();

        expect(screen.queryByTestId('autoscroll-toggle')).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'More transport controls' })).not.toBeInTheDocument();
    });

    it('switches into compact mode when the viewport shrinks across the compact boundaries', () => {
        renderTransportBar();

        expect(screen.getByTestId('autoscroll-toggle')).toBeInTheDocument();

        setViewportWidth(VIEWPORT_COMPACT_WIDTH);
        act(() => {
            window.dispatchEvent(new Event('resize'));
        });

        expect(screen.queryByTestId('autoscroll-toggle')).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'More transport controls' })).not.toBeInTheDocument();

        setViewportWidth(VIEWPORT_NARROW_WIDTH);
        act(() => {
            window.dispatchEvent(new Event('resize'));
        });

        expect(screen.getByRole('button', { name: 'More transport controls' })).toBeInTheDocument();
    });

    it('keeps focus on Undo through a mode change', () => {
        undoState.canUndo = true;
        renderTransportBar();
        act(() => screen.getByTestId('transport-undo').focus());

        setViewportWidth(VIEWPORT_COMPACT_WIDTH);
        act(() => {
            window.dispatchEvent(new Event('resize'));
        });

        expect(screen.getByTestId('transport-undo')).toHaveFocus();
    });

    it.each([{ testId: 'transport-metronome', width: VIEWPORT_NARROW_WIDTH }])(
        'restores focus when the focused $testId unmounts at width $width',
        ({ testId, width }) => {
            renderTransportBar();
            screen.getByRole('menu', { name: 'Arrangement menu' }).remove();
            screen.getByTestId(testId).focus();

            setViewportWidth(width);
            act(() => {
                window.dispatchEvent(new Event('resize'));
            });

            expect(screen.getByRole('button', { name: 'Stop' })).toHaveFocus();
        }
    );

    it('restores focus when the panel keys move into the View menu', () => {
        setViewportWidth(VIEWPORT_COMPACT_WIDTH);
        renderTransportBar();
        act(() => screen.getByRole('button', { name: 'Panel key' }).focus());

        setViewportWidth(VIEWPORT_NARROW_WIDTH);
        act(() => {
            window.dispatchEvent(new Event('resize'));
        });

        expect(screen.queryByRole('button', { name: 'Panel key' })).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'View' })).toHaveFocus();
    });

    it('restores focus when a toggle unmounts between the two compact widths', () => {
        setViewportWidth(VIEWPORT_COMPACT_WIDTH);
        renderTransportBar();
        screen.getByTestId('transport-metronome').focus();

        setViewportWidth(VIEWPORT_NARROW_WIDTH);
        act(() => {
            window.dispatchEvent(new Event('resize'));
        });

        expect(screen.getByRole('button', { name: 'Stop' })).toHaveFocus();
    });

    it('does not steal focus to Stop when an external control was focused and unmounts during a mode change', () => {
        renderTransportBar();
        const externalButton = document.createElement('button');
        externalButton.setAttribute('aria-label', 'External footer action');
        document.body.appendChild(externalButton);
        externalButton.focus();

        setViewportWidth(VIEWPORT_COMPACT_WIDTH);
        act(() => {
            externalButton.remove();
            window.dispatchEvent(new Event('resize'));
        });

        expect(screen.getByRole('button', { name: 'Stop' })).not.toHaveFocus();
    });

    it('keeps focus on a transport control that remains mounted during a mode change', () => {
        renderTransportBar();
        screen.getByRole('button', { name: 'Play' }).focus();

        setViewportWidth(VIEWPORT_COMPACT_WIDTH);
        act(() => {
            window.dispatchEvent(new Event('resize'));
        });

        expect(screen.getByRole('button', { name: 'Play' })).toHaveFocus();
    });

    it('keeps focus in the portaled Playback options during a mode change', () => {
        renderTransportBar();
        screen.getByRole('menu', { name: 'Arrangement menu' }).remove();
        fireEvent.click(screen.getByRole('button', { name: 'Playback options' }));

        const options = screen.getByRole('dialog', { name: 'Playback options' });
        expect(options).toBeInTheDocument();

        setViewportWidth(VIEWPORT_COMPACT_WIDTH);
        act(() => {
            window.dispatchEvent(new Event('resize'));
        });

        expect(options).toBeInTheDocument();
        expect(options.contains(document.activeElement)).toBe(true);
        expect(screen.getByRole('button', { name: 'Stop' })).not.toHaveFocus();
    });

    it.each([
        { name: 'Ripple', width: VIEWPORT_COMPACT_WIDTH },
        { name: 'Metronome', width: VIEWPORT_NARROW_WIDTH },
    ])('moves focus within open Playback options when the $name row leaves them', ({ name, width }) => {
        setViewportWidth(width);
        renderTransportBar();
        screen.queryByRole('menu', { name: 'Arrangement menu' })?.remove();
        fireEvent.click(screen.getByRole('button', { name: 'Playback options' }));
        const options = screen.getByRole('dialog', { name: 'Playback options' });
        const leaving = within(options).getByRole('button', { name });
        act(() => leaving.focus());

        setViewportWidth(VIEWPORT_FULL_WIDTH);
        act(() => {
            window.dispatchEvent(new Event('resize'));
        });

        expect(leaving).not.toBeInTheDocument();
        expect(options).toBeInTheDocument();
        expect(within(options).getByRole('button', { name: 'Overdub' })).toHaveFocus();
    });

    it.each(['Tempo map editor'])('returns focus to Stop when the portaled %s closes with a mode change', (label) => {
        renderTransportBar();
        screen.getByRole('menu', { name: 'Arrangement menu' }).remove();
        const surface = document.createElement('div');
        surface.setAttribute('aria-label', label);
        const control = document.createElement('button');
        surface.appendChild(control);
        document.body.appendChild(surface);
        control.focus();

        setViewportWidth(VIEWPORT_COMPACT_WIDTH);
        act(() => {
            window.dispatchEvent(new Event('resize'));
            surface.remove();
        });

        expect(screen.getByRole('button', { name: 'Stop' })).toHaveFocus();
    });

    it('opens More on its own surface, so one Escape closes it and returns to its key', async () => {
        tempoEditorMock.hasField = true;
        try {
            setViewportWidth(VIEWPORT_NARROW_WIDTH);
            renderTransportBar();
            const moreTrigger = screen.getByRole('button', { name: 'More transport controls' });
            act(() => moreTrigger.focus());

            // A key that activates a button reaches it as a click.
            fireEvent.click(moreTrigger);

            const surface = screen.getByRole('dialog', { name: 'More transport controls' });
            expect(surface).toHaveFocus();
            expect(screen.queryByRole('tooltip', { name: 'Tempo tooltip' })).not.toBeInTheDocument();

            fireEvent.keyDown(surface, { key: 'Escape' });

            expect(surface).not.toBeInTheDocument();
            await waitFor(() => expect(moreTrigger).toHaveFocus());
        } finally {
            tempoEditorMock.hasField = false;
        }
    });

    it('is reached by a keyboard focus outline inside the More sheet edge', () => {
        setViewportWidth(VIEWPORT_NARROW_WIDTH);
        renderTransportBar();
        const moreTrigger = screen.getByRole('button', { name: 'More transport controls' });
        act(() => moreTrigger.focus());
        fireEvent.click(moreTrigger);
        const surface = screen.getByRole('dialog', { name: 'More transport controls' });
        expect(surface).toHaveFocus();

        const outlineRules = (outline: string) =>
            stylesheetRules().filter(
                ({ selector, declarations }) =>
                    declarations.some(({ property, value }) => property === 'outline' && value === outline) &&
                    surface.matches(selector)
            );
        const focusRules = outlineRules('1px solid var(--color-ring)');
        const forcedRules = outlineRules('2px solid Highlight');

        expect(focusRules).toHaveLength(1);
        // jsdom cannot tell keyboard focus from mouse focus, so this pins the pseudo-class.
        expect(focusRules[0]?.selector).toContain(':focus-visible');
        expect(focusRules[0]?.declarations).toContainEqual({ property: 'outline-offset', value: '-1px' });
        expect(focusRules[0]?.conditional).toEqual([]);

        // The sheet's own border takes a system colour there, so the outline must lie inside it.
        expect(forcedRules).toHaveLength(1);
        expect(forcedRules[0]?.selector).toContain(':focus-visible');
        expect(forcedRules[0]?.declarations).toContainEqual({ property: 'outline-offset', value: '-4px' });
        expect(forcedRules[0]?.conditional).toEqual(['@media (forced-colors: active)']);
    });

    it('drops the open More when the window grows from 819 to 1024 and leaves focus on Stop', () => {
        setViewportWidth(VIEWPORT_NARROW_WIDTH);
        renderTransportBar();
        fireEvent.click(screen.getByRole('button', { name: 'More transport controls' }));
        expect(screen.getByRole('dialog', { name: 'More transport controls' })).toHaveFocus();

        setViewportWidth(VIEWPORT_COMPACT_WIDTH);
        act(() => {
            window.dispatchEvent(new Event('resize'));
        });

        expect(screen.queryByRole('dialog', { name: 'More transport controls' })).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Stop' })).toHaveFocus();
    });

    it('holds overdub, volume, bars, punch and solo in Playback options', () => {
        const originalTracks = trackStore.value;
        if (originalTracks === null) {
            throw new Error('Arrangement trackStore must be initialized');
        }
        restoreTracks = () => setTrackState(originalTracks);
        setTrackState({
            tracks: [{ ...makeBrowseTrack('t1', 'T1', 'c1', 'C1'), armed: true, kind: 'midi' }],
            selectedTrackId: null,
        });
        transportState.metronomeEnabled = true;
        transportState.countInEnabled = true;
        renderTransportBar();

        expect(screen.queryByRole('button', { name: 'More transport controls' })).not.toBeInTheDocument();
        expect(screen.queryByRole('group', { name: 'Punch recording controls' })).not.toBeInTheDocument();
        expect(screen.queryByRole('radiogroup', { name: 'Solo mode' })).not.toBeInTheDocument();

        fireEvent.click(screen.getByRole('button', { name: 'Playback options' }));
        const options = within(screen.getByRole('dialog', { name: 'Playback options' }));
        expect(options.getByRole('button', { name: 'Overdub' })).toBeInTheDocument();
        const volume = options.getByRole('slider', { name: 'Metronome volume' });
        expect(volume).toHaveAttribute('aria-label', 'Metronome volume');
        expect(volume).toHaveAttribute('aria-valuemin', '0');
        expect(volume).toHaveAttribute('aria-valuemax', '100');
        expect(volume).toHaveAttribute('aria-valuenow', '50');
        expect(volume).toHaveAttribute('aria-valuetext', '50%');
        expect(options.getByRole('radiogroup', { name: 'Count-in bars' })).toBeInTheDocument();
        expect(options.getByRole('group', { name: 'Punch recording controls' })).toBeInTheDocument();
        expect(options.getByRole('radiogroup', { name: 'Solo mode' })).toBeInTheDocument();
        expect(options.getByRole('radiogroup', { name: 'Position display' })).toBeInTheDocument();
    });

    it('leaves Escape to an open readout popover when the focus is outside it', () => {
        setViewportWidth(VIEWPORT_NARROW_WIDTH);
        readoutPopover.open = true;
        renderTransportBar();
        fireEvent.click(screen.getByRole('button', { name: 'More transport controls' }));
        const reachedDocument = vi.fn();
        document.addEventListener('keydown', reachedDocument, true);

        fireEvent.keyDown(document.body, { key: 'Escape' });

        document.removeEventListener('keydown', reachedDocument, true);
        readoutPopover.open = false;
        expect(readoutPopover.triggerClicked).not.toHaveBeenCalled();
        expect(reachedDocument).toHaveBeenCalledOnce();
    });

    it('closes nested editing tools on the first Escape and More on the second', async () => {
        setViewportWidth(VIEWPORT_NARROW_WIDTH);
        renderTransportBar();

        const moreTrigger = screen.getByRole('button', { name: 'More transport controls' });
        fireEvent.click(moreTrigger);
        expect(moreTrigger).toHaveAttribute('aria-expanded', 'true');

        const toolsTrigger = screen.getByRole('button', { name: /^Editing tools:/ });
        fireEvent.click(toolsTrigger);
        const toolsDialog = screen.getByRole('dialog', { name: 'Editing tools' });
        expect(toolsDialog).toBeInTheDocument();
        expect(moreTrigger).toHaveAttribute('aria-expanded', 'true');

        // Playwright sends Escape to the focused portaled surface, not the trigger.
        toolsDialog.focus();
        fireEvent.keyDown(toolsDialog, { key: 'Escape' });
        expect(screen.queryByRole('dialog', { name: 'Editing tools' })).not.toBeInTheDocument();
        expect(moreTrigger).toHaveAttribute('aria-expanded', 'true');

        await act(async () => {
            fireEvent.keyDown(toolsTrigger, { key: 'Escape' });
            await new Promise<void>((resolve) => {
                requestAnimationFrame(() => resolve());
            });
        });
        expect(moreTrigger).toHaveAttribute('aria-expanded', 'false');
        expect(moreTrigger).toHaveFocus();
    });

    it('closes nested editing tools on Escape when a capture listener preventDefaults', () => {
        setViewportWidth(VIEWPORT_NARROW_WIDTH);
        renderTransportBar();

        const addEventListener = vi.spyOn(window, 'addEventListener');
        try {
            const moreTrigger = screen.getByRole('button', { name: 'More transport controls' });
            fireEvent.click(moreTrigger);
            expect(addEventListener).toHaveBeenCalledWith('keydown', expect.any(Function), true);

            fireEvent.click(screen.getByRole('button', { name: /^Editing tools:/ }));
            const toolsDialog = screen.getByRole('dialog', { name: 'Editing tools' });

            const swallowEscape = (event: KeyboardEvent): void => {
                if (event.key === 'Escape') {
                    event.preventDefault();
                }
            };
            window.addEventListener('keydown', swallowEscape, true);
            try {
                toolsDialog.focus();
                fireEvent.keyDown(toolsDialog, { key: 'Escape' });
            } finally {
                window.removeEventListener('keydown', swallowEscape, true);
            }

            expect(screen.queryByRole('dialog', { name: 'Editing tools' })).not.toBeInTheDocument();
            expect(moreTrigger).toHaveAttribute('aria-expanded', 'true');
        } finally {
            addEventListener.mockRestore();
        }
    });

    it('shows Not saving in the transport bar while background saving is failing and the project is ready', () => {
        autoSaveHealthState = {
            status: 'failing',
            consecutiveFailures: 4,
            failingSinceMs: 1_000,
            reason: 'storage',
            errorMessage: 'IndexedDB write failed',
        };
        const { rerender } = renderTransportBar();

        expect(screen.getByTestId('autosave-failing-indicator')).toHaveTextContent('Not saving');

        projectState.loading = true;
        rerender(
            <TooltipProvider delayDuration={0}>
                <TransportBar onReviewRun={() => undefined} />
            </TooltipProvider>
        );
        expect(screen.queryByTestId('autosave-failing-indicator')).not.toBeInTheDocument();

        projectState.loading = false;
        autoSaveHealthState = { status: 'healthy' };
        rerender(
            <TooltipProvider delayDuration={0}>
                <TransportBar onReviewRun={() => undefined} />
            </TooltipProvider>
        );
        expect(screen.queryByTestId('autosave-failing-indicator')).not.toBeInTheDocument();
    });
});
