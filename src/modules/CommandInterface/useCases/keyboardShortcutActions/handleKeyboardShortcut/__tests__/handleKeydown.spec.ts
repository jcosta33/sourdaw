import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { injectDependencies } from '#/infra/di/testing/injectDependencies';
import {
    zoomTimelineBy,
    acceptGhostClip,
    cancelActiveTimelineGesture,
    clearClipSelection,
    deleteClips,
    deleteTimeRange,
    dismissGhostClip,
    executeUndoableDuplicateTimeRange,
    executeUndoableInsertTime,
    removeClip,
    selectAllClips,
    selectClipWithFocus,
    setMarqueeSelection,
} from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import { executeUserAppAction, executeUserRedo, executeUserUndo, pushUndoEntry } from '#/modules/Command/useCases';
import { agentProjectRepairStateStore } from '#/modules/CrdtDocument/stores';
import { stopAllSlots, triggerPad } from '#/modules/SessionLauncher/useCases';
import { seekPlayhead, setLoopRegion } from '#/modules/Transport/useCases';
import { workspaceStore } from '#/modules/WorkspaceShell/stores';
import {
    closeCollaborationPanel,
    cycleAutomationVisibility,
    openExportDialog,
    openPreferencesDialog,
    setEditingTool,
    showDevicePanel,
    startToolSwap,
    toggleCommandPalette,
    toggleMixer,
    toggleTrackList,
    toggleVirtualKeyboard,
    toggleWorkspaceMode,
} from '#/modules/WorkspaceShell/useCases';
import { setNotificationEventBus } from '#/utils/Notification/notificationEventBus';
import { beginDragGesture } from '#/utils/UI/activeDragGesture';

import { parseLoopStationPadCallbackId, type ShortcutAction } from '../../../../stores/shortcutStore';
import { resolveShortcutKey } from '../../../resolveShortcutKey';
import { getAllClipIds } from '../../../selectionHelpers/getAllClipIds';
import { enqueueClipDuplicate } from '../../clipShortcuts/enqueueClipDuplicate';
import { handleKeydown, type KeyDescriptor } from '../handleKeydown';

type MinimalDefinition = { id: string; defaultKeys: string[]; action: ShortcutAction };
type MockClip = { id: string; startBeat: number; endBeat: number; isGhost?: boolean };
type MockTrack = { id: string; clips: MockClip[] };
type MockGhostClip = { id: string; trackId: string };
type MockMarqueeSelection = { startBeat: number; endBeat: number; trackIds: string[] };

const {
    getLastClipEndBeatMock,
    goToNextMarkerMock,
    goToPreviousMarkerMock,
    loggerMock,
    shortcutStoreMock,
    stopPlaybackMock,
    panicAllNotesMock,
    trackStoreMock,
    clipSelectionStoreMock,
    loopStationStoreMock,
} = vi.hoisted(() => ({
    getLastClipEndBeatMock: vi.fn(() => 42),
    goToNextMarkerMock: vi.fn(),
    goToPreviousMarkerMock: vi.fn(),
    loggerMock: { error: vi.fn() },
    shortcutStoreMock: {
        value: {
            definitions: [] as MinimalDefinition[],
            customMappings: {},
        },
    },
    stopPlaybackMock: vi.fn(() => Promise.resolve()),
    panicAllNotesMock: vi.fn(() => Promise.resolve()),
    trackStoreMock: {
        value: {
            selectedTrackId: null as string | null,
            tracks: [] as MockTrack[],
            ghostClips: [] as MockGhostClip[],
        },
    },
    clipSelectionStoreMock: {
        value: {
            selectedClipId: null as string | null,
            selectedClipIds: [] as string[],
            marqueeSelection: null as MockMarqueeSelection | null,
        },
    },
    loopStationStoreMock: {
        value: {
            armed: false,
            slots: [] as { state: string }[],
        },
    },
}));

const eventBus = { emit: vi.fn(), on: vi.fn(() => () => undefined) };

vi.mock('#/modules/Arrangement/stores', () => ({
    trackStore: trackStoreMock,
    resolveEligibleClipWriteTarget: vi.fn<typeof import('#/modules/Arrangement/stores').resolveEligibleClipWriteTarget>(
        () => ({ status: 'ineligible' })
    ),
    clipSelectionStore: clipSelectionStoreMock,
}));

vi.mock('#/modules/Arrangement/useCases', () => ({
    zoomTimelineBy: vi.fn(),
    acceptGhostClip: vi.fn(),
    cancelActiveTimelineGesture: vi.fn(() => false),
    dismissGhostClip: vi.fn(),
    deleteTimeRange: vi.fn(() => Promise.resolve(true)),
    executeUndoableInsertTime: vi.fn(),
    executeUndoableDuplicateTimeRange: vi.fn(),
    removeClip: vi.fn(),
    addClip: vi.fn(),
    clearClipSelection: vi.fn(),
    deleteClips: vi.fn(() => Promise.resolve(true)),
    duplicateSelectedClipsForward: vi.fn(() => Promise.resolve(true)),
    selectAllClips: vi.fn(),
    selectClipWithFocus: vi.fn(),
    prepareDuplicateClipTargetId: vi.fn(() => 'copy-1'),
    setMarqueeSelection: vi.fn(),
    getLastClipEndBeat: getLastClipEndBeatMock,
}));

vi.mock('#/modules/SessionLauncher/stores', () => ({
    loopStationStore: loopStationStoreMock,
}));

vi.mock('#/modules/SessionLauncher/useCases', () => ({
    stopAllSlots: vi.fn(),
    triggerPad: vi.fn(),
}));

vi.mock('#/modules/Transport/useCases', () => ({
    stopPlayback: stopPlaybackMock,
    panicAllNotes: panicAllNotesMock,
    seekPlayhead: vi.fn(),
    setLoopRegion: vi.fn(),
}));

vi.mock('#/modules/WorkspaceShell/stores', () => ({
    workspaceStore: {
        value: { activeTool: 'select', selectedClipIds: [], selectedClipId: null, collaborationPanelOpen: false },
    },
}));

vi.mock('#/modules/WorkspaceShell/useCases', () => ({
    closeCollaborationPanel: vi.fn(),
    cycleAutomationVisibility: vi.fn(),
    openExportDialog: vi.fn(),
    openPreferencesDialog: vi.fn(),
    setEditingTool: vi.fn(),
    showDevicePanel: vi.fn(),
    startToolSwap: vi.fn(),
    toggleCommandPalette: vi.fn(),
    toggleMixer: vi.fn(),
    toggleTrackList: vi.fn(),
    toggleVirtualKeyboard: vi.fn(),
    toggleWorkspaceMode: vi.fn(),
    getToolForKeyPress: vi.fn(({ key }: { key: string }) => ({ d: 'draw', '1': 'select' })[key] ?? null),
}));

vi.mock('../../../../stores/shortcutStore', () => ({
    parseLoopStationPadCallbackId: vi.fn(() => null),
    shortcutStore: shortcutStoreMock,
}));
vi.mock('#/infra/logger/appLogger', () => ({ logger: loggerMock }));

vi.mock('#/modules/Command/useCases', async (importOriginal) => {
    const actual: typeof import('#/modules/Command/useCases') = await importOriginal();
    return {
        ...actual,
        executeUserAppAction: vi.fn(),
        executeUserRedo: vi.fn(),
        executeUserUndo: vi.fn(),
        pushUndoEntry: vi.fn(),
    };
});
vi.mock('../../../selectionHelpers/getAllClipIds', () => ({ getAllClipIds: vi.fn(() => []) }));
vi.mock('../../../selectionHelpers/goToNextMarker', () => ({ goToNextMarker: goToNextMarkerMock }));
vi.mock('../../../selectionHelpers/goToPreviousMarker', () => ({ goToPreviousMarker: goToPreviousMarkerMock }));
vi.mock('../../clipShortcuts/enqueueClipDuplicate', () => ({ enqueueClipDuplicate: vi.fn(() => Promise.resolve()) }));

// The refusal test drives the real wrapper over the real admission gate, so it
// observes what the user gets rather than the mocked dispatch seam.
const realDuplicateIntents = await vi.importActual<typeof import('../../clipShortcuts/enqueueClipDuplicate')>(
    '../../clipShortcuts/enqueueClipDuplicate'
);

const realCommandUseCases =
    await vi.importActual<typeof import('#/modules/Command/useCases')>('#/modules/Command/useCases');

// The default-binding test drives the shipped `defaultKeys` — this file mocks
// the shortcut store — so the real combo meets the same `matches()` scan
// production runs.
const realShortcutStoreModule = await vi.importActual<typeof import('../../../../stores/shortcutStore')>(
    '../../../../stores/shortcutStore'
);

const notificationEventBusMock = {
    emit: vi.fn().mockResolvedValue(undefined),
    on: vi.fn(() => () => undefined),
};

function descriptor(overrides: Partial<KeyDescriptor> & { key: string }): KeyDescriptor {
    return { mod: false, shift: false, alt: false, repeat: false, keyTarget: 'workspace', ...overrides };
}

function callbackDefinition(input: { id: string; key: string; callbackId: string }): MinimalDefinition {
    return {
        id: input.id,
        defaultKeys: [input.key],
        action: { type: 'callback', id: input.callbackId },
    };
}

describe('handleKeydown', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        shortcutStoreMock.value.definitions = [];
        shortcutStoreMock.value.customMappings = {};
        trackStoreMock.value = { selectedTrackId: null, tracks: [], ghostClips: [] };
        clipSelectionStoreMock.value = { selectedClipId: null, selectedClipIds: [], marqueeSelection: null };
        loopStationStoreMock.value = { armed: false, slots: [] };
        injectDependencies(handleKeydown, { eventBus });
        setNotificationEventBus(notificationEventBusMock);
    });

    afterEach(() => {
        clearHandlerRegistry();
        agentProjectRepairStateStore.set(null);
    });

    it('does not turn a bare v into a microphone start', () => {
        const prevent = handleKeydown(descriptor({ key: 'v' }));

        expect(prevent).toBe(false);
        expect(eventBus.emit).not.toHaveBeenCalled();
    });

    it('does not toggle voice when v is pressed inside an input field', () => {
        const prevent = handleKeydown(descriptor({ key: 'v', keyTarget: 'textEntry' }));

        expect(prevent).toBe(false);
        expect(eventBus.emit).not.toHaveBeenCalled();
    });

    it('admits a shortcut custom-mapped to bare v when Loop Station is unarmed', () => {
        loopStationStoreMock.value.armed = false;
        shortcutStoreMock.value.definitions = [
            {
                id: 'transport.toggleMetronome',
                defaultKeys: ['m'],
                action: { type: 'appAction', action: { type: 'toggleMetronome' } },
            },
        ];
        shortcutStoreMock.value.customMappings = {
            'transport.toggleMetronome': ['v'],
        };

        const prevent = handleKeydown(descriptor({ key: 'v' }));

        expect(prevent).toBe(true);
        expect(executeUserAppAction).toHaveBeenCalledWith({ type: 'toggleMetronome' });
    });

    it('seeks the playhead to the start on Home', () => {
        const prevent = handleKeydown(descriptor({ key: 'Home' }));

        expect(prevent).toBe(true);
        expect(seekPlayhead).toHaveBeenCalledWith(0);
    });

    it('seeks the playhead to the last clip end on End', () => {
        const prevent = handleKeydown(descriptor({ key: 'End' }));

        expect(prevent).toBe(true);
        expect(getLastClipEndBeatMock).toHaveBeenCalled();
        expect(seekPlayhead).toHaveBeenCalledWith(42);
    });

    it('scrolls to the playhead on L without preventing default', () => {
        const prevent = handleKeydown(descriptor({ key: 'L' }));

        expect(prevent).toBe(false);
        expect(eventBus.emit).toHaveBeenCalledWith('zoom.scrollToPlayhead', undefined);
    });

    it('navigates to the next marker on ] and does not prevent default', () => {
        const prevent = handleKeydown(descriptor({ key: ']' }));

        expect(prevent).toBe(false);
        expect(goToNextMarkerMock).toHaveBeenCalledTimes(1);
    });

    it('navigates to the previous marker on [', () => {
        handleKeydown(descriptor({ key: '[' }));

        expect(goToPreviousMarkerMock).toHaveBeenCalledTimes(1);
    });

    it('blocks plain keys while typing in an input field', () => {
        const prevent = handleKeydown(descriptor({ key: 'Home', keyTarget: 'textEntry' }));

        expect(prevent).toBe(false);
        expect(seekPlayhead).not.toHaveBeenCalled();
    });

    it('asks Workspace to start a held tool swap before selecting the requested tool', () => {
        const performanceNow = vi.spyOn(performance, 'now').mockReturnValue(1234);

        const prevent = handleKeydown(descriptor({ key: 'd' }));

        expect(prevent).toBe(false);
        expect(startToolSwap).toHaveBeenCalledWith({
            key: 'd',
            timestamp: 1234,
            tool: 'draw',
        });
        expect(setEditingTool).toHaveBeenCalledWith('draw');
        const [startOrder] = vi.mocked(startToolSwap).mock.invocationCallOrder;
        const [selectOrder] = vi.mocked(setEditingTool).mock.invocationCallOrder;
        if (startOrder === undefined || selectOrder === undefined) {
            throw new Error('expected tool-swap and tool-selection calls to be recorded');
        }
        expect(startOrder).toBeLessThan(selectOrder);

        performanceNow.mockRestore();
    });

    // audit MD-6 — a stuck note previously had no user-triggered recovery at all.
    describe('MIDI panic shortcut', () => {
        function bindPanic(): void {
            shortcutStoreMock.value.definitions = [
                callbackDefinition({ id: 'transport.panicAllNotes', key: 'shift+Escape', callbackId: 'panicAllNotes' }),
                callbackDefinition({ id: 'transport.stopPlayback', key: 'Escape', callbackId: 'stopPlayback' }),
            ];
        }

        it('panics on shift+Escape and consumes the key', () => {
            bindPanic();

            const prevent = handleKeydown(descriptor({ key: 'Escape', shift: true }));

            expect(prevent).toBe(true);
            expect(panicAllNotesMock).toHaveBeenCalledTimes(1);
            expect(stopPlaybackMock).not.toHaveBeenCalled();
        });

        it('fires even with a clip selected, which swallows the plain Escape stop', () => {
            bindPanic();
            clipSelectionStoreMock.value = {
                selectedClipId: 'clip-1',
                selectedClipIds: ['clip-1'],
                marqueeSelection: null,
            };

            handleKeydown(descriptor({ key: 'Escape', shift: true }));

            expect(panicAllNotesMock).toHaveBeenCalledTimes(1);
        });

        it('leaves a bare Escape as stop, not panic', () => {
            bindPanic();

            handleKeydown(descriptor({ key: 'Escape' }));

            expect(panicAllNotesMock).not.toHaveBeenCalled();
            expect(stopPlaybackMock).toHaveBeenCalledTimes(1);
        });

        it('reports a failed panic rather than silently reporting success', async () => {
            const panicError = new Error('worker gone');
            panicAllNotesMock.mockRejectedValueOnce(panicError);
            bindPanic();

            handleKeydown(descriptor({ key: 'Escape', shift: true }));

            await vi.waitFor(() => expect(loggerMock.error).toHaveBeenCalledTimes(1));
            expect(loggerMock.error).toHaveBeenCalledWith(
                expect.objectContaining({
                    message: 'Keyboard shortcut MIDI panic failed',
                    cause: panicError,
                })
            );
        });
    });

    describe('Escape ordering', () => {
        function bindEscape(): void {
            shortcutStoreMock.value.definitions = [
                callbackDefinition({ id: 'transport.stopPlayback', key: 'Escape', callbackId: 'stopPlayback' }),
            ];
        }

        it('cancels an active timeline gesture instead of clearing selection or stopping playback', () => {
            bindEscape();
            vi.mocked(cancelActiveTimelineGesture).mockReturnValueOnce(true);
            clipSelectionStoreMock.value = {
                selectedClipId: 'clip-1',
                selectedClipIds: ['clip-1'],
                marqueeSelection: null,
            };

            const prevent = handleKeydown(descriptor({ key: 'Escape' }));

            expect(prevent).toBe(true);
            expect(cancelActiveTimelineGesture).toHaveBeenCalledTimes(1);
            expect(vi.mocked(clearClipSelection)).not.toHaveBeenCalled();
            expect(stopPlaybackMock).not.toHaveBeenCalled();
        });

        describe('with a drag marked', () => {
            let endDrag: () => void = () => undefined;

            beforeEach(() => {
                endDrag = beginDragGesture();
            });

            afterEach(() => {
                endDrag();
            });

            it.each([
                {
                    step: 'dismissing the selected ghost clip',
                    arm: (): void => {
                        trackStoreMock.value.ghostClips = [{ id: 'ghost-1', trackId: 't1' }];
                        clipSelectionStoreMock.value.selectedClipId = 'ghost-1';
                    },
                },
                {
                    step: 'clearing the marquee',
                    arm: (): void => {
                        clipSelectionStoreMock.value.marqueeSelection = { startBeat: 0, endBeat: 4, trackIds: ['t1'] };
                    },
                },
                {
                    step: 'clearing the clip selection',
                    arm: (): void => {
                        clipSelectionStoreMock.value.selectedClipId = 'clip-1';
                        clipSelectionStoreMock.value.selectedClipIds = ['clip-1'];
                    },
                },
                {
                    step: 'stopping loop-station slots',
                    arm: (): void => {
                        loopStationStoreMock.value.slots = [{ state: 'playing' }];
                    },
                },
                {
                    step: 'stopping the transport',
                    arm: (): void => undefined,
                },
            ])('leaves Escape to the drag instead of $step', ({ arm }) => {
                bindEscape();
                arm();

                const prevent = handleKeydown(descriptor({ key: 'Escape' }));

                expect(prevent).toBe(true);
                expect(dismissGhostClip).not.toHaveBeenCalled();
                expect(setMarqueeSelection).not.toHaveBeenCalled();
                expect(clearClipSelection).not.toHaveBeenCalled();
                expect(stopAllSlots).not.toHaveBeenCalled();
                expect(stopPlaybackMock).not.toHaveBeenCalled();
            });

            it('still lets Enter stop the transport it is bound to', () => {
                shortcutStoreMock.value.definitions = [
                    {
                        id: 'transport.stopPlayback',
                        defaultKeys: ['Escape', 'Enter'],
                        action: { type: 'callback', id: 'stopPlayback' },
                    },
                ];

                handleKeydown(descriptor({ key: 'Enter' }));

                expect(stopPlaybackMock).toHaveBeenCalledTimes(1);
            });
        });

        describe('with the Collaborate panel open', () => {
            beforeEach(() => {
                workspaceStore.value!.collaborationPanelOpen = true;
            });

            afterEach(() => {
                workspaceStore.value!.collaborationPanelOpen = false;
            });

            it('closes the panel and leaves transport and the clip selection alone', () => {
                bindEscape();
                clipSelectionStoreMock.value = {
                    selectedClipId: 'clip-1',
                    selectedClipIds: ['clip-1'],
                    marqueeSelection: null,
                };

                const prevent = handleKeydown(descriptor({ key: 'Escape' }));

                expect(prevent).toBe(true);
                expect(closeCollaborationPanel).toHaveBeenCalledTimes(1);
                expect(stopPlaybackMock).not.toHaveBeenCalled();
                expect(vi.mocked(clearClipSelection)).not.toHaveBeenCalled();
            });

            it('cancels an active timeline gesture first and keeps the panel open', () => {
                bindEscape();
                vi.mocked(cancelActiveTimelineGesture).mockReturnValueOnce(true);

                const prevent = handleKeydown(descriptor({ key: 'Escape' }));

                expect(prevent).toBe(true);
                expect(cancelActiveTimelineGesture).toHaveBeenCalledTimes(1);
                expect(closeCollaborationPanel).not.toHaveBeenCalled();
            });

            it('leaves Enter to the transport stop it is bound to and keeps the panel open', () => {
                shortcutStoreMock.value.definitions = [
                    {
                        id: 'transport.stopPlayback',
                        defaultKeys: ['Escape', 'Enter'],
                        action: { type: 'callback', id: 'stopPlayback' },
                    },
                ];

                handleKeydown(descriptor({ key: 'Enter' }));

                expect(stopPlaybackMock).toHaveBeenCalledTimes(1);
                expect(closeCollaborationPanel).not.toHaveBeenCalled();
            });

            it('leaves Escape to a mouse drag that cancels itself and keeps the panel open', () => {
                bindEscape();
                const endDrag = beginDragGesture();
                try {
                    handleKeydown(descriptor({ key: 'Escape' }));
                } finally {
                    endDrag();
                }

                expect(closeCollaborationPanel).not.toHaveBeenCalled();
            });

            it('runs the MIDI panic on shift+Escape and keeps the panel open', () => {
                shortcutStoreMock.value.definitions = [
                    callbackDefinition({
                        id: 'transport.panicAllNotes',
                        key: 'shift+Escape',
                        callbackId: 'panicAllNotes',
                    }),
                    callbackDefinition({ id: 'transport.stopPlayback', key: 'Escape', callbackId: 'stopPlayback' }),
                ];

                handleKeydown(descriptor({ key: 'Escape', shift: true }));

                expect(panicAllNotesMock).toHaveBeenCalledTimes(1);
                expect(closeCollaborationPanel).not.toHaveBeenCalled();
            });

            it('does not close the panel from a text field', () => {
                bindEscape();

                handleKeydown(descriptor({ key: 'Escape', keyTarget: 'textEntry' }));

                expect(closeCollaborationPanel).not.toHaveBeenCalled();
            });
        });

        it('clears an active marquee (time-range) selection before the clip selection', () => {
            bindEscape();
            clipSelectionStoreMock.value = {
                selectedClipId: 'clip-1',
                selectedClipIds: ['clip-1'],
                marqueeSelection: { startBeat: 1, endBeat: 3, trackIds: ['t1'] },
            };

            handleKeydown(descriptor({ key: 'Escape' }));

            expect(vi.mocked(setMarqueeSelection)).toHaveBeenCalledWith(null);
            expect(vi.mocked(clearClipSelection)).not.toHaveBeenCalled();
            expect(stopPlaybackMock).not.toHaveBeenCalled();

            // With the marquee gone, the next Escape reaches the clip selection.
            clipSelectionStoreMock.value = {
                selectedClipId: 'clip-1',
                selectedClipIds: ['clip-1'],
                marqueeSelection: null,
            };
            handleKeydown(descriptor({ key: 'Escape' }));
            expect(vi.mocked(clearClipSelection)).toHaveBeenCalledTimes(1);
            expect(stopPlaybackMock).not.toHaveBeenCalled();
        });
    });

    it('reports a rejected stopPlayback promise from the shortcut', async () => {
        const flushError = new Error('recording flush failed');
        stopPlaybackMock.mockRejectedValueOnce(flushError);
        shortcutStoreMock.value.definitions = [
            {
                id: 'transport.stopPlayback',
                defaultKeys: ['Escape'],
                action: { type: 'callback', id: 'stopPlayback' },
            },
        ];

        const prevent = handleKeydown(descriptor({ key: 'Escape' }));

        expect(prevent).toBe(false);
        await vi.waitFor(() => expect(loggerMock.error).toHaveBeenCalledTimes(1));

        expect(loggerMock.error).toHaveBeenCalledWith(expect.any(Error));
        expect(loggerMock.error).toHaveBeenCalledWith(
            expect.objectContaining({
                message: 'Keyboard shortcut stop request failed',
                cause: flushError,
            })
        );
    });

    describe('matches() key/modifier resolution', () => {
        it('matches both the mod++ and bare + combos bound to zoomIn', () => {
            shortcutStoreMock.value.definitions = [
                callbackDefinition({ id: 'view.zoomIn', key: 'mod++', callbackId: 'zoomIn' }),
            ];
            const viaModPlus = handleKeydown(descriptor({ key: '+', mod: true }));
            expect(viaModPlus).toBe(true);
            expect(zoomTimelineBy).toHaveBeenCalledWith(4);

            shortcutStoreMock.value.definitions = [
                callbackDefinition({ id: 'view.zoomIn', key: '+', callbackId: 'zoomIn' }),
            ];
            vi.mocked(zoomTimelineBy).mockClear();
            const viaBarePlus = handleKeydown(descriptor({ key: '+' }));
            expect(viaBarePlus).toBe(true);
            expect(zoomTimelineBy).toHaveBeenCalledWith(4);
        });

        it('normalizes the Space combo to a literal space character', () => {
            shortcutStoreMock.value.definitions = [
                {
                    id: 'transport.togglePlayback',
                    defaultKeys: ['Space'],
                    action: { type: 'appAction', action: { type: 'togglePlayback' } },
                },
            ];

            const prevent = handleKeydown(descriptor({ key: ' ' }));

            expect(prevent).toBe(true);
            expect(executeUserAppAction).toHaveBeenCalledWith({ type: 'togglePlayback' });
        });

        it('matches a single-character combo case-insensitively', () => {
            shortcutStoreMock.value.definitions = [
                callbackDefinition({ id: 'test.case', key: 'p', callbackId: 'toggleCommandPalette' }),
            ];

            // Deliberately synthetic: an uppercase key with no shift modifier isolates
            // matches()'s case-fold branch from real Shift-key semantics.
            const prevent = handleKeydown(descriptor({ key: 'P' }));

            expect(prevent).toBe(true);
            expect(toggleCommandPalette).toHaveBeenCalledTimes(1);
        });

        it('fires deleteTimeRange from its shipped default keys on mod+Backspace', () => {
            // #3619 — the shipped combo once read `mod+backspace`, which the
            // case-sensitive multi-char match can never hit: the browser
            // reports the key as `Backspace`.
            const realState = realShortcutStoreModule.shortcutStore.value;
            if (!realState) {
                throw new Error('expected the shipped shortcut definitions');
            }
            const realDefinition = realState.definitions.find((def) => def.id === 'arrangement.deleteTimeRange');
            if (!realDefinition) {
                throw new Error('expected the shipped arrangement.deleteTimeRange definition');
            }
            shortcutStoreMock.value.definitions = [realDefinition];
            clipSelectionStoreMock.value.marqueeSelection = { startBeat: 1, endBeat: 5, trackIds: ['t1'] };

            const prevent = handleKeydown(descriptor({ key: 'Backspace', mod: true }));

            expect(prevent).toBe(true);
            expect(deleteTimeRange).toHaveBeenCalledWith(1, 5, ['t1']);
        });
    });

    describe('input-field and loop-station guards', () => {
        it('blocks an ordinary matched shortcut in an input field but still allows the command palette', () => {
            shortcutStoreMock.value.definitions = [
                callbackDefinition({ id: 'test.blocked', key: 'F1', callbackId: 'toggleMixer' }),
                callbackDefinition({
                    id: 'workspace.toggleCommandPalette',
                    key: 'F2',
                    callbackId: 'toggleCommandPalette',
                }),
            ];

            const blocked = handleKeydown(descriptor({ key: 'F1', keyTarget: 'textEntry' }));
            expect(blocked).toBe(false);
            expect(toggleMixer).not.toHaveBeenCalled();

            const allowed = handleKeydown(descriptor({ key: 'F2', keyTarget: 'textEntry' }));
            expect(allowed).toBe(true);
            expect(toggleCommandPalette).toHaveBeenCalledTimes(1);
        });

        it('skips loop-station play-pad shortcuts until Loop Station is armed', () => {
            shortcutStoreMock.value.definitions = [
                {
                    id: 'loopStation.pad.r0c0.play',
                    defaultKeys: ['1'],
                    action: { type: 'callback', id: 'loopStationPad.play.r0c0' },
                },
            ];

            loopStationStoreMock.value.armed = false;
            const whileUnarmed = handleKeydown(descriptor({ key: '1' }));
            expect(triggerPad).not.toHaveBeenCalled();
            expect(setEditingTool).toHaveBeenCalledWith('select');
            expect(whileUnarmed).toBe(false);

            loopStationStoreMock.value.armed = true;
            vi.mocked(parseLoopStationPadCallbackId).mockReturnValueOnce({
                rowIndex: 0,
                columnIndex: 0,
                record: false,
            });
            const whileArmed = handleKeydown(descriptor({ key: '1' }));
            expect(triggerPad).toHaveBeenCalledWith({ row: 0, column: 0, record: false });
            expect(whileArmed).toBe(true);
        });
    });

    describe('shipped bindings under Alt, Shift and an armed Loop Station', () => {
        function useShippedDefinitions(): void {
            const realState = realShortcutStoreModule.shortcutStore.value;
            if (!realState) {
                throw new Error('expected the shipped shortcut definitions');
            }
            shortcutStoreMock.value.definitions = realState.definitions;
            vi.mocked(parseLoopStationPadCallbackId).mockImplementation(
                realShortcutStoreModule.parseLoopStationPadCallbackId
            );
        }

        // The descriptor the keyboard adapter builds for a real keydown.
        function pressed(
            init: {
                key: string;
                code: string;
                mod?: boolean;
                shift?: boolean;
                alt?: boolean;
                keyTarget?: KeyDescriptor['keyTarget'];
            },
            layoutMap: ReadonlyMap<string, string> | null = null
        ): KeyDescriptor {
            const mod = init.mod ?? false;
            const shift = init.shift ?? false;
            const alt = init.alt ?? false;
            const key = resolveShortcutKey({ key: init.key, code: init.code, shiftKey: shift, altKey: alt }, layoutMap);
            return descriptor({
                key,
                code: init.code,
                mod,
                shift,
                alt,
                keyTarget: init.keyTarget ?? 'workspace',
            });
        }

        beforeEach(useShippedDefinitions);
        afterEach(() => {
            vi.mocked(parseLoopStationPadCallbackId).mockImplementation(() => null);
        });

        it('runs the alt+d duplicate-to-next-bar binding from macOS Option+D, which reports ∂', () => {
            clipSelectionStoreMock.value.selectedClipId = 'clip-3';

            const prevent = handleKeydown(pressed({ key: '∂', code: 'KeyD', alt: true }));

            expect(prevent).toBe(true);
            expect(enqueueClipDuplicate).toHaveBeenCalledExactlyOnceWith('duplicateClipToNextBar');
        });

        it('records Loop Station pad r0c0 from Shift+1, which reports !', () => {
            loopStationStoreMock.value.armed = true;

            const prevent = handleKeydown(pressed({ key: '!', code: 'Digit1', shift: true }));

            expect(prevent).toBe(true);
            expect(triggerPad).toHaveBeenCalledWith({ row: 0, column: 0, record: true });
        });

        it('plays pad r1c3 on an armed R, and toggles recording on an unarmed R', () => {
            loopStationStoreMock.value.armed = true;
            handleKeydown(pressed({ key: 'r', code: 'KeyR' }));

            expect(triggerPad).toHaveBeenCalledWith({ row: 1, column: 3, record: false });
            expect(executeUserAppAction).not.toHaveBeenCalled();

            vi.mocked(triggerPad).mockClear();
            loopStationStoreMock.value.armed = false;
            handleKeydown(pressed({ key: 'r', code: 'KeyR' }));

            expect(executeUserAppAction).toHaveBeenCalledWith({ type: 'toggleRecording' });
            expect(triggerPad).not.toHaveBeenCalled();
        });

        it('records pad r3c5 on an armed Shift+N instead of adding an audio track', () => {
            loopStationStoreMock.value.armed = true;

            handleKeydown(pressed({ key: 'N', code: 'KeyN', shift: true }));

            expect(triggerPad).toHaveBeenCalledWith({ row: 3, column: 5, record: true });
            expect(executeUserAppAction).not.toHaveBeenCalled();
        });

        it('plays pad r3c3 on an armed V, and leaves an unarmed V unhandled', () => {
            loopStationStoreMock.value.armed = true;
            expect(handleKeydown(pressed({ key: 'v', code: 'KeyV' }))).toBe(true);
            expect(triggerPad).toHaveBeenCalledWith({ row: 3, column: 3, record: false });

            vi.mocked(triggerPad).mockClear();
            loopStationStoreMock.value.armed = false;
            expect(handleKeydown(pressed({ key: 'v', code: 'KeyV' }))).toBe(false);
            expect(triggerPad).not.toHaveBeenCalled();
        });

        it('does not select the tool a digit selects when that digit is pressed with Shift', () => {
            shortcutStoreMock.value.definitions = [];

            handleKeydown(pressed({ key: '!', code: 'Digit1', shift: true }));

            expect(setEditingTool).not.toHaveBeenCalled();
        });

        describe('non-US top-row digit pads', () => {
            const azertyLayoutMap = new Map([
                ['Digit1', '&'],
                ['Digit6', '-'],
                ['KeyQ', 'a'],
            ]);

            it('plays pad r0c0 from unshifted AZERTY Digit1 (&) when armed', () => {
                loopStationStoreMock.value.armed = true;

                const prevent = handleKeydown(pressed({ key: '&', code: 'Digit1' }, azertyLayoutMap));

                expect(prevent).toBe(true);
                expect(triggerPad).toHaveBeenCalledWith({ row: 0, column: 0, record: false });
            });

            it('plays pad r0c5 from unshifted AZERTY Digit6 (-) when armed instead of zooming out', () => {
                loopStationStoreMock.value.armed = true;

                const prevent = handleKeydown(pressed({ key: '-', code: 'Digit6' }, azertyLayoutMap));

                expect(prevent).toBe(true);
                expect(triggerPad).toHaveBeenCalledWith({ row: 0, column: 5, record: false });
                expect(zoomTimelineBy).not.toHaveBeenCalled();
            });

            it('does not trigger pad r0c0 from unshifted AZERTY Digit1 (&) when unarmed', () => {
                loopStationStoreMock.value.armed = false;

                const prevent = handleKeydown(pressed({ key: '&', code: 'Digit1' }, azertyLayoutMap));

                expect(prevent).toBe(false);
                expect(triggerPad).not.toHaveBeenCalled();
            });

            it('records pad r0c0 from AZERTY Shift+Digit1 both when armed and when unarmed', () => {
                loopStationStoreMock.value.armed = true;
                const armedPrevent = handleKeydown(pressed({ key: '1', code: 'Digit1', shift: true }, azertyLayoutMap));

                expect(armedPrevent).toBe(true);
                expect(triggerPad).toHaveBeenCalledWith({ row: 0, column: 0, record: true });

                vi.mocked(triggerPad).mockClear();
                loopStationStoreMock.value.armed = false;
                const unarmedPrevent = handleKeydown(
                    pressed({ key: '1', code: 'Digit1', shift: true }, azertyLayoutMap)
                );

                expect(unarmedPrevent).toBe(true);
                expect(triggerPad).toHaveBeenCalledWith({ row: 0, column: 0, record: true });
            });

            it('runs a custom-bound shift+& global shortcut instead of recording pad r0c0 when unarmed', () => {
                loopStationStoreMock.value.armed = false;
                shortcutStoreMock.value.customMappings = { 'transport.toggleLoop': ['shift+&'] };

                const prevent = handleKeydown(pressed({ key: '1', code: 'Digit1', shift: true }, azertyLayoutMap));

                expect(prevent).toBe(true);
                expect(executeUserAppAction).toHaveBeenCalledWith({ type: 'toggleLoop' });
                expect(triggerPad).not.toHaveBeenCalled();
            });

            it('does not trigger a rebound or cleared row-0 play pad from AZERTY Digit1', () => {
                loopStationStoreMock.value.armed = true;
                shortcutStoreMock.value.customMappings = { 'loopStation.pad.r0c0.play': ['p'] };

                expect(handleKeydown(pressed({ key: '&', code: 'Digit1' }, azertyLayoutMap))).toBe(false);
                expect(triggerPad).not.toHaveBeenCalled();

                shortcutStoreMock.value.customMappings = { 'loopStation.pad.r0c0.play': [] };

                expect(handleKeydown(pressed({ key: '&', code: 'Digit1' }, azertyLayoutMap))).toBe(false);
                expect(triggerPad).not.toHaveBeenCalled();
            });

            it('triggers a row-0 play pad from AZERTY Digit1 when explicitly rebound to 1', () => {
                loopStationStoreMock.value.armed = true;
                shortcutStoreMock.value.customMappings = { 'loopStation.pad.r0c0.play': ['1'] };

                const prevent = handleKeydown(pressed({ key: '&', code: 'Digit1' }, azertyLayoutMap));

                expect(prevent).toBe(true);
                expect(triggerPad).toHaveBeenCalledWith({ row: 0, column: 0, record: false });
            });

            it('does not trigger row-0 pads for modified Digit1, Digit9/Digit0, or textEntry targets', () => {
                loopStationStoreMock.value.armed = true;

                expect(handleKeydown(pressed({ key: '&', code: 'Digit1', mod: true }, azertyLayoutMap))).toBe(false);
                expect(handleKeydown(pressed({ key: '&', code: 'Digit1', alt: true }, azertyLayoutMap))).toBe(false);
                expect(handleKeydown(pressed({ key: 'ç', code: 'Digit9' }, azertyLayoutMap))).toBe(false);
                expect(handleKeydown(pressed({ key: 'à', code: 'Digit0' }, azertyLayoutMap))).toBe(false);
                expect(
                    handleKeydown(pressed({ key: '&', code: 'Digit1', keyTarget: 'textEntry' }, azertyLayoutMap))
                ).toBe(false);
                expect(triggerPad).not.toHaveBeenCalled();
            });

            it('keeps Numpad1 playing and Shift+Numpad1 recording pad r0c0', () => {
                loopStationStoreMock.value.armed = true;

                expect(handleKeydown(pressed({ key: '1', code: 'Numpad1' }))).toBe(true);
                expect(triggerPad).toHaveBeenCalledWith({ row: 0, column: 0, record: false });

                vi.mocked(triggerPad).mockClear();

                expect(handleKeydown(pressed({ key: '1', code: 'Numpad1', shift: true }))).toBe(true);
                expect(triggerPad).toHaveBeenCalledWith({ row: 0, column: 0, record: true });
            });
        });
    });

    it.each([
        ['zoomIn', '+', 4],
        ['zoomOut', '-', -4],
    ] as const)('routes %s to the view owner on normal and repeated keys without history', (callbackId, key, delta) => {
        shortcutStoreMock.value.definitions = [callbackDefinition({ id: `view.${callbackId}`, key, callbackId })];

        expect(handleKeydown(descriptor({ key }))).toBe(true);
        expect(handleKeydown(descriptor({ key, repeat: true }))).toBe(true);
        expect(zoomTimelineBy).toHaveBeenCalledTimes(2);
        expect(zoomTimelineBy).toHaveBeenNthCalledWith(1, delta);
        expect(zoomTimelineBy).toHaveBeenNthCalledWith(2, delta);
        expect(executeUserAppAction).not.toHaveBeenCalled();
        expect(pushUndoEntry).not.toHaveBeenCalled();
        expect(executeUserUndo).not.toHaveBeenCalled();
        expect(executeUserRedo).not.toHaveBeenCalled();
    });

    it.each([
        ['zoomIn', '+'],
        ['zoomOut', '-'],
    ] as const)('does not route %s while the note editor owns the key', (callbackId, key) => {
        shortcutStoreMock.value.definitions = [callbackDefinition({ id: `view.${callbackId}`, key, callbackId })];

        expect(handleKeydown(descriptor({ key, keyTarget: 'noteEditor' }))).toBe(false);
        expect(zoomTimelineBy).not.toHaveBeenCalled();
    });

    describe('held-key repeat on matched shortcut definitions', () => {
        it('does not re-dispatch togglePlayback on a repeated keydown, and still consumes the key', () => {
            shortcutStoreMock.value.definitions = [
                {
                    id: 'transport.togglePlayback',
                    defaultKeys: ['Space'],
                    action: { type: 'appAction', action: { type: 'togglePlayback' } },
                },
            ];

            const prevent = handleKeydown(descriptor({ key: ' ', repeat: true }));

            expect(prevent).toBe(true);
            expect(executeUserAppAction).not.toHaveBeenCalled();
        });

        it('still dispatches togglePlayback on the first press', () => {
            shortcutStoreMock.value.definitions = [
                {
                    id: 'transport.togglePlayback',
                    defaultKeys: ['Space'],
                    action: { type: 'appAction', action: { type: 'togglePlayback' } },
                },
            ];

            const prevent = handleKeydown(descriptor({ key: ' ', repeat: false }));

            expect(prevent).toBe(true);
            expect(executeUserAppAction).toHaveBeenCalledTimes(1);
            expect(executeUserAppAction).toHaveBeenCalledWith({ type: 'togglePlayback' });
        });

        it('does not re-dispatch a one-shot such as editing.undo on a repeated keydown', () => {
            shortcutStoreMock.value.definitions = [
                callbackDefinition({ id: 'editing.undo', key: 'z', callbackId: 'undo' }),
            ];

            const prevent = handleKeydown(descriptor({ key: 'z', repeat: true }));

            expect(prevent).toBe(true);
            expect(executeUserUndo).not.toHaveBeenCalled();
        });
    });

    describe('executeShortcutAction — appAction dispatch', () => {
        it('dispatches a plain appAction shortcut unchanged', () => {
            shortcutStoreMock.value.definitions = [
                {
                    id: 'test.metronome',
                    defaultKeys: ['F1'],
                    action: { type: 'appAction', action: { type: 'toggleMetronome' } },
                },
            ];

            const prevent = handleKeydown(descriptor({ key: 'F1' }));

            expect(prevent).toBe(true);
            expect(executeUserAppAction).toHaveBeenCalledWith({ type: 'toggleMetronome' });
        });

        it('duplicates the marquee time range instead of the clip when both a marquee and a clip are selected', () => {
            shortcutStoreMock.value.definitions = [
                {
                    id: 'test.dup-clip',
                    defaultKeys: ['F1'],
                    action: { type: 'appAction', action: { type: 'duplicateClip', payload: { clipId: 'selected' } } },
                },
            ];
            clipSelectionStoreMock.value.marqueeSelection = { startBeat: 2, endBeat: 6, trackIds: ['t1'] };
            clipSelectionStoreMock.value.selectedClipId = 'clip-1';
            trackStoreMock.value.tracks = [{ id: 't1', clips: [] }];

            handleKeydown(descriptor({ key: 'F1' }));

            expect(executeUndoableDuplicateTimeRange).toHaveBeenCalledWith(2, 6);
            expect(executeUserAppAction).not.toHaveBeenCalled();
            expect(enqueueClipDuplicate).not.toHaveBeenCalled();
        });

        it('submits multi-clip duplication as an ordered intent', () => {
            shortcutStoreMock.value.definitions = [
                {
                    id: 'test.dup-clip',
                    defaultKeys: ['F1'],
                    action: { type: 'appAction', action: { type: 'duplicateClip', payload: { clipId: 'selected' } } },
                },
            ];
            clipSelectionStoreMock.value.selectedClipIds = ['clip-1', 'clip-2'];

            handleKeydown(descriptor({ key: 'F1' }));

            expect(enqueueClipDuplicate).toHaveBeenCalledExactlyOnceWith('duplicateClip');
            expect(executeUserAppAction).not.toHaveBeenCalled();
        });

        it('submits single-clip duplication as an ordered intent', () => {
            shortcutStoreMock.value.definitions = [
                {
                    id: 'test.dup-clip',
                    defaultKeys: ['F1'],
                    action: { type: 'appAction', action: { type: 'duplicateClip', payload: { clipId: 'selected' } } },
                },
            ];
            clipSelectionStoreMock.value.selectedClipId = 'clip-9';

            handleKeydown(descriptor({ key: 'F1' }));

            expect(enqueueClipDuplicate).toHaveBeenCalledExactlyOnceWith('duplicateClip');
        });

        // Source resolution, committed-copy selection and overlap belong to enqueueClipDuplicate.
        // The real handler integration covers them through Command and the CRDT stores.
        it('submits the next-bar intent through a rebound key', () => {
            shortcutStoreMock.value.definitions = [
                {
                    id: 'test.dup-next-bar',
                    defaultKeys: ['F1'],
                    action: {
                        type: 'appAction',
                        action: { type: 'duplicateClipToNextBar', payload: { clipId: 'selected' } },
                    },
                },
            ];
            handleKeydown(descriptor({ key: 'F1' }));
            expect(enqueueClipDuplicate).toHaveBeenCalledExactlyOnceWith('duplicateClipToNextBar');
            expect(executeUserAppAction).not.toHaveBeenCalled();
        });
    });

    describe('executeShortcutAction — callback dispatch', () => {
        it('dispatches each simple panel/dialog/view callback to its handler with the right arguments', () => {
            const cases: Array<{ callbackId: string; assertDispatched: () => void }> = [
                { callbackId: 'zoomIn', assertDispatched: () => expect(zoomTimelineBy).toHaveBeenCalledWith(4) },
                { callbackId: 'zoomOut', assertDispatched: () => expect(zoomTimelineBy).toHaveBeenCalledWith(-4) },
                {
                    callbackId: 'toggleCommandPalette',
                    assertDispatched: () => expect(toggleCommandPalette).toHaveBeenCalledTimes(1),
                },
                {
                    callbackId: 'selectAllClips',
                    assertDispatched: () => expect(selectAllClips).toHaveBeenCalledWith(getAllClipIds),
                },
                { callbackId: 'undo', assertDispatched: () => expect(executeUserUndo).toHaveBeenCalledTimes(1) },
                { callbackId: 'redo', assertDispatched: () => expect(executeUserRedo).toHaveBeenCalledTimes(1) },
                { callbackId: 'toggleMixer', assertDispatched: () => expect(toggleMixer).toHaveBeenCalledTimes(1) },
                {
                    callbackId: 'toggleTrackList',
                    assertDispatched: () => expect(toggleTrackList).toHaveBeenCalledTimes(1),
                },
                {
                    callbackId: 'toggleVirtualKeyboard',
                    assertDispatched: () => expect(toggleVirtualKeyboard).toHaveBeenCalledTimes(1),
                },
                {
                    callbackId: 'showAutomationPanel',
                    assertDispatched: () => expect(showDevicePanel).toHaveBeenCalledTimes(1),
                },
                {
                    callbackId: 'openExportDialog',
                    assertDispatched: () => expect(openExportDialog).toHaveBeenCalledTimes(1),
                },
                {
                    callbackId: 'openPreferencesDialog',
                    assertDispatched: () => expect(openPreferencesDialog).toHaveBeenCalledTimes(1),
                },
            ];

            for (const { callbackId, assertDispatched } of cases) {
                shortcutStoreMock.value.definitions = [callbackDefinition({ id: 'test.case', key: 'F1', callbackId })];
                const prevent = handleKeydown(descriptor({ key: 'F1' }));
                expect(prevent).toBe(true);
                assertDispatched();
            }
        });

        it('cycles automation visibility without requesting preventDefault', () => {
            shortcutStoreMock.value.definitions = [
                callbackDefinition({ id: 'test.cycle-automation', key: 'F1', callbackId: 'cycleAutomationVisibility' }),
            ];

            const prevent = handleKeydown(descriptor({ key: 'F1' }));

            expect(prevent).toBe(false);
            expect(cycleAutomationVisibility).toHaveBeenCalledTimes(1);
        });

        it('dispatches the duplicateTrack action for the selected track, and no-ops when nothing is selected', () => {
            shortcutStoreMock.value.definitions = [
                callbackDefinition({ id: 'test.dup-track', key: 'F1', callbackId: 'duplicateTrack' }),
            ];

            const preventWithoutSelection = handleKeydown(descriptor({ key: 'F1' }));
            expect(preventWithoutSelection).toBe(true);
            expect(executeUserAppAction).not.toHaveBeenCalled();

            trackStoreMock.value.selectedTrackId = 'track-1';
            handleKeydown(descriptor({ key: 'F1' }));
            expect(executeUserAppAction).toHaveBeenCalledWith({
                type: 'duplicateTrack',
                payload: { trackId: 'track-1' },
            });
        });

        it('accepts a selected ghost clip on Tab before falling back to the normal mode toggle', () => {
            shortcutStoreMock.value.definitions = [
                callbackDefinition({ id: 'test.toggle-mode', key: 'F1', callbackId: 'toggleWorkspaceMode' }),
            ];
            trackStoreMock.value.ghostClips = [{ id: 'ghost-1', trackId: 't1' }];
            clipSelectionStoreMock.value.selectedClipId = 'ghost-1';

            handleKeydown(descriptor({ key: 'F1' }));
            expect(acceptGhostClip).toHaveBeenCalledWith('ghost-1');
            expect(toggleWorkspaceMode).not.toHaveBeenCalled();

            clipSelectionStoreMock.value.selectedClipId = null;
            handleKeydown(descriptor({ key: 'F1' }));
            expect(toggleWorkspaceMode).toHaveBeenCalledTimes(1);
        });

        it('blocks rebound selection deletion in a marked panel while admitting other rebound commands', () => {
            shortcutStoreMock.value.definitions = [
                callbackDefinition({ id: 'editing.deleteSelection', key: 'Delete', callbackId: 'deleteSelection' }),
                {
                    id: 'transport.togglePlayback',
                    defaultKeys: ['Space'],
                    action: { type: 'appAction', action: { type: 'togglePlayback' } },
                },
            ];
            clipSelectionStoreMock.value.selectedClipIds = ['clip-1'];
            trackStoreMock.value.tracks = [{ id: 't1', clips: [{ id: 'clip-1', startBeat: 0, endBeat: 2 }] }];
            shortcutStoreMock.value.customMappings = {
                'editing.deleteSelection': ['mod+shift+Delete'],
                'transport.togglePlayback': ['Backspace', 'mod+shift+F6'],
            };
            const deletion = descriptor({ key: 'Delete', mod: true, shift: true });

            expect(handleKeydown({ ...deletion, blocksSelectionDeletion: true })).toBe(false);
            expect(deleteClips).not.toHaveBeenCalled();

            expect(handleKeydown(descriptor({ key: 'Backspace', blocksSelectionDeletion: true }))).toBe(true);
            expect(
                handleKeydown(descriptor({ key: 'F6', mod: true, shift: true, blocksSelectionDeletion: true }))
            ).toBe(true);
            expect(executeUserAppAction).toHaveBeenCalledTimes(2);
            expect(executeUserAppAction).toHaveBeenCalledWith({ type: 'togglePlayback' });

            expect(handleKeydown(deletion)).toBe(true);
            expect(deleteClips).toHaveBeenCalledExactlyOnceWith(['clip-1']);
        });

        it('resolves deleteSelection to a marquee delete, a clip delete, or a no-op', async () => {
            shortcutStoreMock.value.definitions = [
                callbackDefinition({ id: 'editing.deleteSelection', key: 'F1', callbackId: 'deleteSelection' }),
            ];

            clipSelectionStoreMock.value.marqueeSelection = { startBeat: 1, endBeat: 3, trackIds: ['t1'] };
            const marqueePrevent = handleKeydown(descriptor({ key: 'F1' }));
            expect(marqueePrevent).toBe(true);
            expect(deleteTimeRange).toHaveBeenCalledWith(1, 3, ['t1']);
            await vi.waitFor(() => {
                expect(setMarqueeSelection).toHaveBeenCalledWith(null);
            });

            clipSelectionStoreMock.value.marqueeSelection = null;
            clipSelectionStoreMock.value.selectedClipIds = ['clip-1'];
            trackStoreMock.value.tracks = [{ id: 't1', clips: [{ id: 'clip-1', startBeat: 0, endBeat: 2 }] }];
            const clipPrevent = handleKeydown(descriptor({ key: 'F1' }));
            expect(clipPrevent).toBe(true);
            expect(deleteClips).toHaveBeenCalledExactlyOnceWith(['clip-1']);
            expect(clearClipSelection).toHaveBeenCalled();
            expect(removeClip).not.toHaveBeenCalled();
            expect(pushUndoEntry).not.toHaveBeenCalled();

            clipSelectionStoreMock.value.selectedClipIds = [];
            vi.mocked(deleteClips).mockClear();
            const nonePrevent = handleKeydown(descriptor({ key: 'F1' }));
            expect(nonePrevent).toBe(false);
            expect(deleteClips).not.toHaveBeenCalled();
        });

        it('preserves marqueeSelection when deleteTimeRange resolves false or is replaced mid-flight, and logs rejections', async () => {
            shortcutStoreMock.value.definitions = [
                callbackDefinition({ id: 'editing.deleteSelection', key: 'F1', callbackId: 'deleteSelection' }),
                callbackDefinition({ id: 'arrangement.deleteTimeRange', key: 'F2', callbackId: 'deleteTimeRange' }),
            ];
            clipSelectionStoreMock.value.marqueeSelection = { startBeat: 1, endBeat: 3, trackIds: ['t1'] };

            const refusedDelete = Promise.withResolvers<boolean>();
            vi.mocked(deleteTimeRange).mockReturnValueOnce(refusedDelete.promise);
            expect(handleKeydown(descriptor({ key: 'F1' }))).toBe(true);
            refusedDelete.resolve(false);
            await refusedDelete.promise;
            await new Promise<void>((resolve) => {
                queueMicrotask(resolve);
            });
            expect(setMarqueeSelection).not.toHaveBeenCalled();
            expect(loggerMock.error).not.toHaveBeenCalled();

            const replacedDelete = Promise.withResolvers<boolean>();
            vi.mocked(deleteTimeRange).mockReturnValueOnce(replacedDelete.promise);
            expect(handleKeydown(descriptor({ key: 'F1' }))).toBe(true);
            clipSelectionStoreMock.value.marqueeSelection = { startBeat: 10, endBeat: 12, trackIds: ['t2'] };
            replacedDelete.resolve(true);
            await replacedDelete.promise;
            await new Promise<void>((resolve) => {
                queueMicrotask(resolve);
            });
            expect(setMarqueeSelection).not.toHaveBeenCalled();
            expect(loggerMock.error).not.toHaveBeenCalled();

            clipSelectionStoreMock.value.marqueeSelection = { startBeat: 1, endBeat: 3, trackIds: ['t1'] };
            const deleteFailure = new Error('deleteTimeRange failed');
            vi.mocked(deleteTimeRange).mockRejectedValueOnce(deleteFailure);
            expect(handleKeydown(descriptor({ key: 'F1' }))).toBe(true);
            await vi.waitFor(() => {
                expect(loggerMock.error).toHaveBeenCalledTimes(1);
            });
            expect(setMarqueeSelection).not.toHaveBeenCalled();
            expect(loggerMock.error).toHaveBeenNthCalledWith(1, expect.objectContaining({ cause: deleteFailure }));

            const callbackFailure = new Error('callback deleteTimeRange failed');
            vi.mocked(deleteTimeRange).mockRejectedValueOnce(callbackFailure);
            expect(handleKeydown(descriptor({ key: 'F2' }))).toBe(true);
            await vi.waitFor(() => {
                expect(loggerMock.error).toHaveBeenCalledTimes(2);
            });
            expect(loggerMock.error).toHaveBeenNthCalledWith(2, expect.objectContaining({ cause: callbackFailure }));
        });

        it('resolves a simultaneous marquee and clip selection to the marquee delete only', async () => {
            shortcutStoreMock.value.definitions = [
                callbackDefinition({ id: 'editing.deleteSelection', key: 'F1', callbackId: 'deleteSelection' }),
            ];
            // Both selections at once: the marquee must win, and the clip
            // deletion must not also fire behind it.
            clipSelectionStoreMock.value.marqueeSelection = { startBeat: 2, endBeat: 7, trackIds: ['t1'] };
            clipSelectionStoreMock.value.selectedClipId = 'clip-1';
            clipSelectionStoreMock.value.selectedClipIds = ['clip-1', 'clip-2'];
            trackStoreMock.value.tracks = [
                { id: 't1', clips: [{ id: 'clip-1', startBeat: 0, endBeat: 2 }] },
                { id: 't2', clips: [{ id: 'clip-2', startBeat: 4, endBeat: 6 }] },
            ];

            const prevent = handleKeydown(descriptor({ key: 'F1' }));

            expect(prevent).toBe(true);
            expect(deleteTimeRange).toHaveBeenCalledWith(2, 7, ['t1']);
            await vi.waitFor(() => {
                expect(setMarqueeSelection).toHaveBeenCalledWith(null);
            });
            expect(deleteClips).not.toHaveBeenCalled();
            expect(clearClipSelection).not.toHaveBeenCalled();
            expect(removeClip).not.toHaveBeenCalled();
        });

        it('falls back to the lone selected clip id when the multi-selection is empty', () => {
            shortcutStoreMock.value.definitions = [
                callbackDefinition({ id: 'editing.deleteSelection', key: 'F1', callbackId: 'deleteSelection' }),
            ];
            clipSelectionStoreMock.value.selectedClipId = 'clip-9';
            clipSelectionStoreMock.value.selectedClipIds = [];
            trackStoreMock.value.tracks = [{ id: 't1', clips: [{ id: 'clip-9', startBeat: 0, endBeat: 2 }] }];

            const prevent = handleKeydown(descriptor({ key: 'F1' }));

            expect(prevent).toBe(true);
            expect(deleteClips).toHaveBeenCalledExactlyOnceWith(['clip-9']);
            expect(clearClipSelection).toHaveBeenCalled();
            expect(removeClip).not.toHaveBeenCalled();
            expect(pushUndoEntry).not.toHaveBeenCalled();
        });

        it('deletes every selected clip through the shared use case, in selection order, and no raw mutation', () => {
            shortcutStoreMock.value.definitions = [
                callbackDefinition({ id: 'editing.deleteSelection', key: 'F1', callbackId: 'deleteSelection' }),
            ];
            clipSelectionStoreMock.value.selectedClipIds = ['clip-2', 'missing-clip', 'clip-1'];
            trackStoreMock.value.tracks = [
                { id: 't1', clips: [{ id: 'clip-1', startBeat: 0, endBeat: 2 }] },
                { id: 't2', clips: [{ id: 'clip-2', startBeat: 4, endBeat: 6 }] },
            ];

            const prevent = handleKeydown(descriptor({ key: 'F1' }));

            expect(prevent).toBe(true);
            expect(deleteClips).toHaveBeenCalledExactlyOnceWith(['clip-2', 'clip-1']);
            expect(executeUserAppAction).not.toHaveBeenCalled();
            expect(removeClip).not.toHaveBeenCalled();
            expect(pushUndoEntry).not.toHaveBeenCalled();
            expect(clearClipSelection).toHaveBeenCalled();
        });

        it('does nothing when the selected clip ids no longer resolve to real clips', () => {
            shortcutStoreMock.value.definitions = [
                callbackDefinition({ id: 'editing.deleteSelection', key: 'F1', callbackId: 'deleteSelection' }),
            ];
            clipSelectionStoreMock.value.selectedClipIds = ['missing-clip'];
            trackStoreMock.value.tracks = [{ id: 't1', clips: [] }];

            const prevent = handleKeydown(descriptor({ key: 'F1' }));

            expect(prevent).toBe(false);
            expect(pushUndoEntry).not.toHaveBeenCalled();
            expect(deleteClips).not.toHaveBeenCalled();
            expect(removeClip).not.toHaveBeenCalled();
        });

        it('prefers the marquee, then multi-clip span, then a single clip for the loop region', () => {
            shortcutStoreMock.value.definitions = [
                callbackDefinition({ id: 'arrangement.loopFromSelection', key: 'F1', callbackId: 'loopFromSelection' }),
            ];

            clipSelectionStoreMock.value.marqueeSelection = { startBeat: 2, endBeat: 10, trackIds: ['t1'] };
            handleKeydown(descriptor({ key: 'F1' }));

            clipSelectionStoreMock.value.marqueeSelection = null;
            clipSelectionStoreMock.value.selectedClipIds = ['c1', 'c2'];
            trackStoreMock.value.tracks = [
                {
                    id: 't1',
                    clips: [
                        { id: 'c1', startBeat: 0, endBeat: 4 },
                        { id: 'c2', startBeat: 4, endBeat: 9 },
                    ],
                },
            ];
            handleKeydown(descriptor({ key: 'F1' }));

            clipSelectionStoreMock.value.selectedClipIds = [];
            clipSelectionStoreMock.value.selectedClipId = 'c1';
            handleKeydown(descriptor({ key: 'F1' }));

            expect(setLoopRegion).toHaveBeenNthCalledWith(1, 2, 10);
            expect(setLoopRegion).toHaveBeenNthCalledWith(2, 0, 9);
            expect(setLoopRegion).toHaveBeenNthCalledWith(3, 0, 4);
        });

        it('consumes the key without moving the loop region when nothing is selected', () => {
            shortcutStoreMock.value.definitions = [
                callbackDefinition({ id: 'arrangement.loopFromSelection', key: 'F1', callbackId: 'loopFromSelection' }),
            ];

            const prevent = handleKeydown(descriptor({ key: 'F1' }));

            expect(prevent).toBe(true);
            expect(setLoopRegion).not.toHaveBeenCalled();
        });

        it('deletes the marqueed time range and no-ops without one', () => {
            shortcutStoreMock.value.definitions = [
                callbackDefinition({ id: 'arrangement.deleteTimeRange', key: 'F1', callbackId: 'deleteTimeRange' }),
            ];
            clipSelectionStoreMock.value.marqueeSelection = { startBeat: 1, endBeat: 5, trackIds: ['t1'] };

            const withMarquee = handleKeydown(descriptor({ key: 'F1' }));
            expect(withMarquee).toBe(true);
            expect(deleteTimeRange).toHaveBeenCalledWith(1, 5, ['t1']);

            clipSelectionStoreMock.value.marqueeSelection = null;
            const withoutMarquee = handleKeydown(descriptor({ key: 'F1' }));
            expect(withoutMarquee).toBe(false);
            expect(deleteTimeRange).toHaveBeenCalledTimes(1);
        });

        it('inserts silence at the marqueed range and no-ops without one', () => {
            shortcutStoreMock.value.definitions = [
                callbackDefinition({ id: 'arrangement.insertSilence', key: 'F1', callbackId: 'insertSilence' }),
            ];
            clipSelectionStoreMock.value.marqueeSelection = { startBeat: 2, endBeat: 5, trackIds: ['t1'] };
            trackStoreMock.value.tracks = [{ id: 't1', clips: [] }];
            const undoTransaction = { undo: vi.fn(), redo: vi.fn(() => true), restoresBufferIds: [] as const };
            vi.mocked(executeUndoableInsertTime).mockReturnValueOnce(undoTransaction);

            const withMarquee = handleKeydown(descriptor({ key: 'F1' }));
            expect(withMarquee).toBe(true);
            expect(executeUndoableInsertTime).toHaveBeenCalledWith(2, 3);
            expect(pushUndoEntry).toHaveBeenCalledWith(
                'Insert Silence',
                expect.any(Function),
                expect.any(Function),
                expect.objectContaining({ restoresBufferIds: expect.any(Array) })
            );
            const undoEntryCall = vi.mocked(pushUndoEntry).mock.calls[0];
            if (!undoEntryCall) {
                throw new Error('expected Insert Silence undo callback');
            }
            const [, undoEntry, redoEntry] = undoEntryCall;
            undoEntry();
            redoEntry();
            expect(undoTransaction.undo).toHaveBeenCalledOnce();
            expect(undoTransaction.redo).toHaveBeenCalledOnce();
            expect(deleteTimeRange).not.toHaveBeenCalled();

            clipSelectionStoreMock.value.marqueeSelection = null;
            const withoutMarquee = handleKeydown(descriptor({ key: 'F1' }));
            expect(withoutMarquee).toBe(false);
            expect(executeUndoableInsertTime).toHaveBeenCalledTimes(1);
        });

        it('duplicates the marqueed time range and wires an undo entry that reverses it', () => {
            shortcutStoreMock.value.definitions = [
                callbackDefinition({
                    id: 'arrangement.duplicateTimeRange',
                    key: 'F1',
                    callbackId: 'duplicateTimeRange',
                }),
            ];
            clipSelectionStoreMock.value.marqueeSelection = { startBeat: 2, endBeat: 6, trackIds: ['t1'] };
            trackStoreMock.value.tracks = [
                { id: 't1', clips: [] },
                { id: 't2', clips: [] },
            ];
            const undoTransaction = { undo: vi.fn(), redo: vi.fn(() => true), restoresBufferIds: [] as const };
            vi.mocked(executeUndoableDuplicateTimeRange).mockReturnValueOnce(undoTransaction);

            handleKeydown(descriptor({ key: 'F1' }));

            expect(executeUndoableDuplicateTimeRange).toHaveBeenCalledExactlyOnceWith(2, 6);
            const call = vi.mocked(pushUndoEntry).mock.calls[0];
            if (!call) {
                throw new Error('expected pushUndoEntry to have been called');
            }
            const [, undoEntry, redoEntry] = call;
            undoEntry();
            expect(deleteTimeRange).not.toHaveBeenCalled();
            redoEntry();
            expect(undoTransaction.undo).toHaveBeenCalledOnce();
            expect(undoTransaction.redo).toHaveBeenCalledOnce();
        });

        it('cycles selection to the next and previous ghost clip, wrapping at the ends', () => {
            shortcutStoreMock.value.definitions = [
                callbackDefinition({
                    id: 'arrangement.cycleGhostClipNext',
                    key: 'F1',
                    callbackId: 'cycleGhostClipNext',
                }),
                callbackDefinition({
                    id: 'arrangement.cycleGhostClipPrev',
                    key: 'F2',
                    callbackId: 'cycleGhostClipPrev',
                }),
            ];
            trackStoreMock.value.tracks = [
                { id: 't1', clips: [{ id: 'g1', startBeat: 0, endBeat: 1, isGhost: true }] },
            ];
            trackStoreMock.value.ghostClips = [{ id: 'g2', trackId: 't1' }];

            clipSelectionStoreMock.value.selectedClipId = 'g2';
            handleKeydown(descriptor({ key: 'F1' }));
            expect(selectClipWithFocus).toHaveBeenNthCalledWith(1, 'g1');

            clipSelectionStoreMock.value.selectedClipId = 'g1';
            handleKeydown(descriptor({ key: 'F2' }));
            expect(selectClipWithFocus).toHaveBeenNthCalledWith(2, 'g2');
        });

        it('does nothing when there are no ghost clips to cycle through', () => {
            shortcutStoreMock.value.definitions = [
                callbackDefinition({
                    id: 'arrangement.cycleGhostClipNext',
                    key: 'F1',
                    callbackId: 'cycleGhostClipNext',
                }),
            ];

            const prevent = handleKeydown(descriptor({ key: 'F1' }));

            expect(prevent).toBe(false);
            expect(selectClipWithFocus).not.toHaveBeenCalled();
        });
    });

    describe('stopPlayback callback branches', () => {
        it.each(['waiting', 'finishing'])('stops a Loop Station slot that is %s', (state) => {
            shortcutStoreMock.value.definitions = [
                callbackDefinition({ id: 'transport.stopPlayback', key: 'F1', callbackId: 'stopPlayback' }),
            ];
            loopStationStoreMock.value.slots = [{ state }];

            expect(handleKeydown(descriptor({ key: 'F1' }))).toBe(true);
            expect(stopAllSlots).toHaveBeenCalledTimes(1);
            expect(stopPlaybackMock).not.toHaveBeenCalled();
        });

        it('dismisses a selected ghost clip, then clears a clip selection, then stops loop-station slots, before falling through to transport', () => {
            shortcutStoreMock.value.definitions = [
                callbackDefinition({ id: 'transport.stopPlayback', key: 'F1', callbackId: 'stopPlayback' }),
            ];

            trackStoreMock.value.ghostClips = [{ id: 'ghost-1', trackId: 't1' }];
            clipSelectionStoreMock.value.selectedClipId = 'ghost-1';
            const dismissesGhost = handleKeydown(descriptor({ key: 'F1' }));
            expect(dismissesGhost).toBe(true);
            expect(dismissGhostClip).toHaveBeenCalledWith('ghost-1');
            expect(stopPlaybackMock).not.toHaveBeenCalled();

            trackStoreMock.value.ghostClips = [];
            clipSelectionStoreMock.value.selectedClipIds = ['clip-1'];
            const clearsSelection = handleKeydown(descriptor({ key: 'F1' }));
            expect(clearsSelection).toBe(false);
            expect(clearClipSelection).toHaveBeenCalled();
            expect(stopPlaybackMock).not.toHaveBeenCalled();

            clipSelectionStoreMock.value.selectedClipIds = [];
            clipSelectionStoreMock.value.selectedClipId = null;
            loopStationStoreMock.value.slots = [{ state: 'playing' }];
            handleKeydown(descriptor({ key: 'F1' }));
            expect(stopAllSlots).toHaveBeenCalledTimes(1);
            expect(stopPlaybackMock).not.toHaveBeenCalled();
        });
    });

    describe('AI leader chord (g, then d/m/c/b)', () => {
        const leaderKeyDefinition = callbackDefinition({ id: 'ai.leaderKey', key: 'g', callbackId: 'aiLeaderKey' });

        it('arms on g without dispatching, then resolves d/m/c to their generation actions', () => {
            shortcutStoreMock.value.definitions = [leaderKeyDefinition];
            const performanceNow = vi.spyOn(performance, 'now').mockReturnValue(1000);
            const cases = [
                { key: 'd', action: { type: 'generateDrumPattern', payload: { style: 'rock' } } },
                { key: 'm', action: { type: 'generateMelody', payload: { style: 'simple' } } },
                { key: 'c', action: { type: 'generateChordProgression', payload: { style: 'pop' } } },
            ] as const;

            for (const testCase of cases) {
                const armed = handleKeydown(descriptor({ key: 'g' }));
                expect(armed).toBe(true);
                expect(executeUserAppAction).not.toHaveBeenCalled();

                const dispatched = handleKeydown(descriptor({ key: testCase.key }));
                expect(dispatched).toBe(true);
                expect(executeUserAppAction).toHaveBeenCalledWith(testCase.action);
                vi.mocked(executeUserAppAction).mockClear();
            }

            performanceNow.mockRestore();
        });

        it('requires a selected clip before resolving the bassline chord', () => {
            shortcutStoreMock.value.definitions = [leaderKeyDefinition];
            const performanceNow = vi.spyOn(performance, 'now').mockReturnValue(1000);

            clipSelectionStoreMock.value.selectedClipId = null;
            handleKeydown(descriptor({ key: 'g' }));
            const consumedWithoutSelection = handleKeydown(descriptor({ key: 'b' }));
            expect(consumedWithoutSelection).toBe(true);
            expect(executeUserAppAction).not.toHaveBeenCalled();

            clipSelectionStoreMock.value.selectedClipId = 'clip-1';
            handleKeydown(descriptor({ key: 'g' }));
            const dispatched = handleKeydown(descriptor({ key: 'b' }));
            expect(dispatched).toBe(true);
            expect(executeUserAppAction).toHaveBeenCalledWith({
                type: 'generateBassline',
                payload: { clipId: 'clip-1', style: 'root-fifth' },
            });

            performanceNow.mockRestore();
        });

        it('expires after the timeout window and falls through to normal key handling', () => {
            shortcutStoreMock.value.definitions = [leaderKeyDefinition];
            const performanceNow = vi
                .spyOn(performance, 'now')
                .mockReturnValueOnce(1000)
                .mockReturnValueOnce(3000)
                .mockReturnValue(1000);

            handleKeydown(descriptor({ key: 'g' }));
            const prevent = handleKeydown(descriptor({ key: 'd' }));

            expect(executeUserAppAction).not.toHaveBeenCalled();
            expect(setEditingTool).toHaveBeenCalledWith('draw');
            expect(prevent).toBe(false);

            performanceNow.mockRestore();
        });

        it('disarms and falls through when the second key is not a recognized chord letter', () => {
            shortcutStoreMock.value.definitions = [leaderKeyDefinition];
            const performanceNow = vi.spyOn(performance, 'now').mockReturnValue(1000);

            handleKeydown(descriptor({ key: 'g' }));
            const prevent = handleKeydown(descriptor({ key: 'z' }));

            expect(prevent).toBe(false);
            expect(executeUserAppAction).not.toHaveBeenCalled();

            performanceNow.mockRestore();
        });
    });

    describe('mutation refusal reaches the user', () => {
        it('notifies the user instead of silently dropping a refused duplicate-clip shortcut', async () => {
            vi.mocked(enqueueClipDuplicate).mockImplementationOnce(realDuplicateIntents.enqueueClipDuplicate);
            registerHandlerMap({
                duplicateClip: {
                    describe: () => ({ label: 'Duplicate Clip' }),
                    execute: () => {},
                    undoable: false,
                },
            });
            agentProjectRepairStateStore.set({
                audioGraphValid: false,
                detectedRevision: 'revision-1',
                inspectionAvailable: true,
                projectInvariantsValid: false,
                rawProjectRetained: true,
                repairCandidates: [],
                status: 'repair-required',
            });
            vi.mocked(executeUserAppAction).mockImplementationOnce(realCommandUseCases.executeUserAppAction);
            shortcutStoreMock.value.definitions = [
                {
                    id: 'arrangement.duplicateClip',
                    defaultKeys: ['mod+d'],
                    action: { type: 'appAction', action: { type: 'duplicateClip', payload: { clipId: 'selected' } } },
                },
            ];
            clipSelectionStoreMock.value.selectedClipId = 'clip-9';

            const prevent = handleKeydown(descriptor({ key: 'd', mod: true }));

            expect(prevent).toBe(true);
            await vi.waitFor(() => {
                expect(notificationEventBusMock.emit).toHaveBeenCalledWith('ui.notify', {
                    message: 'Project repair is required before project actions can execute',
                    level: 'warning',
                });
            });
        });
    });

    it('routes the resolved loop selection binding from a device control while protecting editing and text entry', () => {
        shortcutStoreMock.value.definitions = [
            callbackDefinition({
                id: 'arrangement.loopFromSelection',
                key: 'mod+l',
                callbackId: 'loopFromSelection',
            }),
            callbackDefinition({
                id: 'arrangement.deleteTimeRange',
                key: 'mod+Backspace',
                callbackId: 'deleteTimeRange',
            }),
        ];
        clipSelectionStoreMock.value.marqueeSelection = { startBeat: 2, endBeat: 10, trackIds: ['t1'] };

        expect(handleKeydown(descriptor({ key: 'l', mod: true, keyTarget: 'deviceEditor' }))).toBe(true);
        expect(setLoopRegion).toHaveBeenCalledExactlyOnceWith(2, 10);
        expect(handleKeydown(descriptor({ key: 'l', mod: true, keyTarget: 'textEntry' }))).toBe(false);
        expect(setLoopRegion).toHaveBeenCalledTimes(1);

        shortcutStoreMock.value.customMappings = { 'arrangement.loopFromSelection': ['F7'] };
        expect(handleKeydown(descriptor({ key: 'l', mod: true, keyTarget: 'deviceEditor' }))).toBe(false);
        expect(handleKeydown(descriptor({ key: 'F7', keyTarget: 'deviceEditor' }))).toBe(true);
        expect(setLoopRegion).toHaveBeenCalledTimes(2);
        expect(handleKeydown(descriptor({ key: 'Backspace', mod: true, keyTarget: 'deviceEditor' }))).toBe(false);
        expect(deleteTimeRange).not.toHaveBeenCalled();
    });

    it('admits remapped project history and the palette from a device editor, rejecting the new holder of the Undo chord', () => {
        shortcutStoreMock.value.definitions = [
            callbackDefinition({
                id: 'arrangement.deleteTimeRange',
                key: 'mod+Backspace',
                callbackId: 'deleteTimeRange',
            }),
            callbackDefinition({ id: 'editing.undo', key: 'mod+z', callbackId: 'undo' }),
            callbackDefinition({ id: 'editing.redo', key: 'mod+shift+z', callbackId: 'redo' }),
            callbackDefinition({
                id: 'workspace.toggleCommandPalette',
                key: 'mod+k',
                callbackId: 'toggleCommandPalette',
            }),
        ];
        shortcutStoreMock.value.customMappings = {
            'arrangement.deleteTimeRange': ['mod+z'],
            'editing.undo': ['F7'],
            'editing.redo': ['F8'],
        };
        clipSelectionStoreMock.value.marqueeSelection = { startBeat: 1, endBeat: 5, trackIds: ['t1'] };
        expect(handleKeydown(descriptor({ key: 'z', mod: true, keyTarget: 'deviceEditor' }))).toBe(false);
        expect(deleteTimeRange).not.toHaveBeenCalled();
        expect(executeUserUndo).not.toHaveBeenCalled();
        expect(handleKeydown(descriptor({ key: 'F7', keyTarget: 'deviceEditor' }))).toBe(true);
        expect(executeUserUndo).toHaveBeenCalledOnce();
        expect(handleKeydown(descriptor({ key: 'F8', keyTarget: 'deviceEditor' }))).toBe(true);
        expect(executeUserRedo).toHaveBeenCalledOnce();
        expect(handleKeydown(descriptor({ key: 'k', mod: true, keyTarget: 'deviceEditor' }))).toBe(true);
        expect(toggleCommandPalette).toHaveBeenCalledOnce();
    });

    describe('note editor key target', () => {
        const loadShippedDefinitions = (): void => {
            const realState = realShortcutStoreModule.shortcutStore.value;
            if (!realState) {
                throw new Error('expected the shipped shortcut definitions');
            }
            shortcutStoreMock.value.definitions = realState.definitions;
        };

        const appAction = (type: string) => () =>
            expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type }));
        const called = (mock: unknown) => () => expect(mock).toHaveBeenCalledTimes(1);

        it.each([
            ['transport.togglePlayback', { key: ' ' }, appAction('togglePlayback')],
            ['transport.toggleMetronome', { key: 'm' }, appAction('toggleMetronome')],
            ['transport.toggleRecording', { key: 'r' }, appAction('toggleRecording')],
            ['transport.toggleLoop', { key: 'l' }, appAction('toggleLoop')],
            ['transport.panicAllNotes', { key: 'Escape', shift: true }, called(panicAllNotesMock)],
            ['editing.undo', { key: 'z', mod: true }, called(executeUserUndo)],
            ['editing.redo', { key: 'z', mod: true, shift: true }, called(executeUserRedo)],
            ['project.saveProject', { key: 's', mod: true }, appAction('saveProject')],
            ['project.openExportDialog', { key: 'e', mod: true, shift: true }, called(openExportDialog)],
            ['project.openPreferencesDialog', { key: ',', mod: true }, called(openPreferencesDialog)],
            ['workspace.toggleCommandPalette', { key: 'k', mod: true }, called(toggleCommandPalette)],
            ['workspace.toggleSidebar', { key: 'b', mod: true }, appAction('toggleSidebar')],
            ['workspace.toggleInspector', { key: 'i', mod: true }, appAction('toggleInspector')],
            ['workspace.toggleMixer', { key: 'm', mod: true }, called(toggleMixer)],
            ['workspace.toggleChatPanel', { key: 'j', mod: true }, appAction('toggleChatPanel')],
            ['workspace.toggleTrackList', { key: 't', mod: true }, called(toggleTrackList)],
            ['workspace.toggleVirtualKeyboard', { key: 'k', mod: true, shift: true }, called(toggleVirtualKeyboard)],
            [
                'workspace.showAutomationPanel',
                { key: 'a', mod: true, shift: true },
                () => expect(showDevicePanel).toHaveBeenCalledExactlyOnceWith('automation', null),
            ],
        ] as const)('dispatches %s from a focused note editor', (_id, keys, expectEffect) => {
            loadShippedDefinitions();

            const prevent = handleKeydown(descriptor({ ...keys, keyTarget: 'noteEditor' }));

            expect(prevent).toBe(true);
            expectEffect();
        });

        it('swallows a held repeat of an admitted toggle without running it again', () => {
            loadShippedDefinitions();

            const prevent = handleKeydown(descriptor({ key: ' ', repeat: true, keyTarget: 'noteEditor' }));

            expect(prevent).toBe(true);
            expect(executeUserAppAction).not.toHaveBeenCalled();
        });

        it.each([
            ['editing.cutClip', { key: 'x', mod: true }],
            ['editing.copyClip', { key: 'c', mod: true }],
            ['editing.pasteClip', { key: 'v', mod: true }],
            ['arrangement.addMidiTrack', { key: 'n' }],
            ['arrangement.addAudioTrack', { key: 'n', shift: true }],
            ['workspace.selectAllClips', { key: 'a', mod: true }],
            ['arrangement.duplicateClip', { key: 'd', mod: true }],
            ['arrangement.deleteTimeRange', { key: 'Backspace', mod: true }],
            ['view.zoomToFit', { key: 'f' }],
            ['view.cycleAutomationVisibility', { key: 'a' }],
            ['transport.stopPlayback', { key: 'Escape' }],
            ['transport.stopPlayback (Enter)', { key: 'Enter' }],
            ['seek to start', { key: 'Home' }],
            ['marker navigation', { key: ']' }],
            ['tool letter', { key: 'd' }],
            ['editing.deleteSelection (Delete)', { key: 'Delete' }],
            ['editing.deleteSelection (Backspace)', { key: 'Backspace' }],
            ['view.toggleWorkspaceMode (Tab)', { key: 'Tab' }],
            ['view.toggleWorkspaceMode (Shift+Tab)', { key: 'Tab', shift: true }],
        ] as const)('does not fire %s from a focused note editor', (_id, keys) => {
            loadShippedDefinitions();
            trackStoreMock.value.tracks = [{ id: 't1', clips: [{ id: 'clip-1', startBeat: 0, endBeat: 4 }] }];
            clipSelectionStoreMock.value = {
                selectedClipId: 'clip-1',
                selectedClipIds: ['clip-1'],
                marqueeSelection: null,
            };

            const prevent = handleKeydown(descriptor({ ...keys, keyTarget: 'noteEditor' }));

            expect(prevent).toBe(false);
            expect(clearClipSelection).not.toHaveBeenCalled();
            expect(toggleWorkspaceMode).not.toHaveBeenCalled();
            expect(executeUserAppAction).not.toHaveBeenCalled();
            expect(stopPlaybackMock).not.toHaveBeenCalled();
            expect(selectAllClips).not.toHaveBeenCalled();
            expect(seekPlayhead).not.toHaveBeenCalled();
            expect(goToNextMarkerMock).not.toHaveBeenCalled();
            expect(startToolSwap).not.toHaveBeenCalled();
            expect(setEditingTool).not.toHaveBeenCalled();
            expect(cycleAutomationVisibility).not.toHaveBeenCalled();
        });

        it('does not arm the AI leader chord from a focused note editor', () => {
            loadShippedDefinitions();
            clipSelectionStoreMock.value.selectedClipId = 'clip-1';

            handleKeydown(descriptor({ key: 'g' }));
            expect(handleKeydown(descriptor({ key: 'b' }))).toBe(true);
            expect(executeUserAppAction).toHaveBeenCalledTimes(1);
            vi.mocked(executeUserAppAction).mockClear();

            handleKeydown(descriptor({ key: 'g', keyTarget: 'noteEditor' }));
            const followUp = handleKeydown(descriptor({ key: 'b' }));

            expect(followUp).toBe(false);
            expect(executeUserAppAction).not.toHaveBeenCalled();
        });

        it('does not resolve an armed AI leader chord from a focused note editor', () => {
            loadShippedDefinitions();
            clipSelectionStoreMock.value.selectedClipId = 'clip-1';

            handleKeydown(descriptor({ key: 'g' }));
            const chord = handleKeydown(descriptor({ key: 'b', keyTarget: 'noteEditor' }));

            expect(chord).toBe(false);
            expect(executeUserAppAction).not.toHaveBeenCalled();
        });
    });
});
