import { render, screen, fireEvent, waitFor, within, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';
import { logger } from '#/infra/logger/appLogger';
import { defaultTrackState, trackStore, type TrackStoreState } from '#/modules/Arrangement/stores';
import {
    copyPianoRollNotes,
    copySelectedNotes,
    getCopiedPianoRollNotes,
    pasteNotes,
} from '#/modules/Arrangement/useCases';
import { executeAppActionBatch, executeUserAppAction, pushUndoEntry } from '#/modules/Command/useCases';
import { defaultGrooveTemplateState, grooveTemplateStore } from '#/modules/MIDI/stores';
import {
    createGrooveTemplate,
    deleteGrooveTemplate,
    getGrooveSourceClipName,
    getMidiGrooveHandlers,
    getNotesForClip,
    humanizeNotes,
    moveMidiNote,
    removeMidiNote,
    restoreStrumOriginals,
    setMidiStoreState,
    setNoteVelocity,
    setNotesForClip,
    snapClipToScale,
    strumNotes,
} from '#/modules/MIDI/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { PianoRollContextMenu } from '../PianoRollContextMenu';

vi.mock('#/components/daw/DawContextMenuSurface', () => ({
    DawContextMenuSurface: ({
        children,
        ref,
    }: {
        children: React.ReactNode;
        ref?: React.RefObject<HTMLDivElement>;
    }) => <div ref={ref}>{children}</div>,
}));

vi.mock('#/components/daw/DawMenuParts', () => ({
    DawMenuButton: ({
        children,
        onClick,
        disabled,
        shortcut,
        role,
        className,
        title,
    }: {
        children: React.ReactNode;
        onClick?: () => void;
        disabled?: boolean;
        shortcut?: string;
        role?: string;
        className?: string;
        title?: string;
    }) => (
        <button
            type="button"
            title={title}
            onClick={onClick}
            disabled={disabled}
            className={className}
            data-shortcut={shortcut}
            role={role}
        >
            {children}
        </button>
    ),
    DawMenuSectionLabel: ({ children, className }: { children: React.ReactNode; className?: string }) => (
        <div className={className}>{children}</div>
    ),
    DawMenuSeparator: () => <hr />,
}));

vi.mock('#/utils/UI/useContextMenuDismiss', () => ({
    useContextMenuDismiss: vi.fn(),
}));

vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: vi.fn(),
}));

vi.mock('#/modules/Command/useCases', () => ({
    isAppActionConflictError: vi.fn(() => false),
    commitUndoEntry: vi.fn(),
    createUndoEntry: vi.fn(),
    commitRedoInverseCapture: vi.fn(),
    readUndoEntryForInverse: vi.fn<typeof import('#/modules/Command/useCases').readUndoEntryForInverse>(() => null),

    getExecutableAppActionEffect: vi.fn(() => null),
    describeAppActionRefusal: vi.fn(),
    isAppActionAdmissionRefusal: vi.fn(),
    executeAppAction: vi.fn().mockResolvedValue(undefined),
    executeAppActionBatch: vi.fn().mockResolvedValue({ status: 'committed', actions: [] }),
    pushUndoEntry: vi.fn(),
    executeUserAppAction: vi.fn().mockResolvedValue(undefined),
    REDO_NOT_APPLIED: Symbol('REDO_NOT_APPLIED'),
    UNDO_CONFLICT: Symbol('UNDO_CONFLICT'),
    isAppActionCommittedError: vi.fn(() => false),
    resetActionReplayAuthority: vi.fn(),
    syncActionReplayMetadata: vi.fn(),
}));

vi.mock('#/modules/MIDI/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/MIDI/useCases')>()),
    removeMidiNote: vi.fn(),
    moveMidiNote: vi.fn(),
    setNoteVelocity: vi.fn(),
    getNotesForClip: vi.fn(() => []),
    setNotesForClip: vi.fn(),
    humanizeNotes: vi.fn(),
    restoreStrumOriginals: vi.fn(),
    strumNotes: vi.fn(),
    restoreGrooveOriginals: vi.fn(),
    applyGrooveToClip: vi.fn(),
    extractGrooveFromClip: vi.fn(),
    snapClipToScale: vi.fn(),
}));

vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/useCases')>()),
    copySelectedNotes: vi.fn(),
    pasteNotes: vi.fn(),
}));

const renderWithTooltip = (ui: React.ReactElement) => {
    return render(<TooltipProvider>{ui}</TooltipProvider>);
};

function createNamedClipTrackState(clipId: string, clipName: string): TrackStoreState {
    return {
        tracks: [
            {
                id: 'track-named',
                name: 'Named track',
                kind: 'midi',
                muted: false,
                soloed: false,
                armed: false,
                gain: 1,
                pan: 0,
                color: '#abcdef',
                clips: [
                    {
                        id: clipId,
                        trackId: 'track-named',
                        name: clipName,
                        startBeat: 0,
                        endBeat: 4,
                        type: 'midi',
                        fadeInBeats: 0,
                        fadeOutBeats: 0,
                        gain: 1,
                        color: '#abcdef',
                        locked: false,
                        muted: false,
                    },
                ],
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
                height: 80,
                outputId: 'master',
                automationMode: 'read',
                groupId: null,
                soloSafe: false,
                notes: '',
                inputId: null,
                activeAlternativeId: 'main',
                alternatives: [],
                vcaGroupId: null,
                midiOutputTrackId: null,
                followChordTrack: false,
            },
        ],
        selectedTrackId: 'track-named',
        ghostClips: [],
    };
}

const APPLY_GROOVE_GROUP = 'Apply Groove (50%)';

function offeredGrooveNames(): string[] {
    const group = screen.getByRole('group', { name: APPLY_GROOVE_GROUP });
    return within(group)
        .getAllByRole('menuitem')
        .map((row) => row.textContent);
}

function grooveRow(name: string): HTMLElement {
    const group = screen.getByRole('group', { name: APPLY_GROOVE_GROUP });
    return within(group).getByRole('menuitem', { name });
}

function swungNotes(clipId: string): void {
    setMidiStoreState({
        notesByClipId: { [clipId]: [{ id: 'late', pitch: 60, startBeat: 0.02, duration: 0.25, velocity: 96 }] },
        ccByClipId: {},
        pitchBendByClipId: {},
    });
}

/** Stands in for Command dispatch so an extraction runs MIDI's real handler against the real stores. */
function runExtractionsThroughHandler(): void {
    vi.mocked(executeUserAppAction).mockImplementation(async (action) => {
        if (action.type === 'extractGroove') {
            await getMidiGrooveHandlers().extractGroove.execute(action);
        }
    });
}

function seedGroove(id: string, name: string): void {
    createGrooveTemplate({
        id,
        name,
        subdivision: '1/16',
        slots: [{ index: 1, timingOffset: 0.1, dynamicsOffset: 0 }],
        provenance: { type: 'user', sourceId: id },
    });
}

function expectApplied(clipId: string, grooveId: string): void {
    expect(executeUserAppAction).toHaveBeenCalledWith({
        type: 'applyGroove',
        payload: { clipId, grooveId, amount: 0.5 },
    });
}

describe('PianoRollContextMenu', () => {
    const defaultProps = {
        menu: { x: 100, y: 100, beat: 4, pitch: 60 },
        clipId: 'clip-1',
        notes: [] as { id: string; pitch: number; startBeat: number; duration: number; velocity: number }[],
        selectedNoteIds: new Set<string>(),
        onClose: vi.fn(),
        onSelectAll: vi.fn(),
        onClearSelection: vi.fn(),
    };

    beforeEach(() => {
        vi.clearAllMocks();
        vi.mocked(executeUserAppAction).mockReset().mockResolvedValue(undefined);
    });

    afterEach(() => {
        trackStore.set(structuredClone(defaultTrackState));
        grooveTemplateStore.set(structuredClone(defaultGrooveTemplateState));
    });

    it('should render without crashing', () => {
        renderWithTooltip(<PianoRollContextMenu {...defaultProps} />);
        expect(screen.getByText('Select All')).toBeInTheDocument();
    });

    it('deletes a selected frozen occurrence through its original row action without changing the base clip', async () => {
        const original = { id: 'original', pitch: 60, startBeat: 5.5, duration: 1, velocity: 90 };
        const display = { ...original, id: 'view-first', startBeat: 0.5 };
        const projection = {
            notes: [display],
            baseOccurrences: [],
            baseControllers: [],
            basePitchBends: [],
            frozenControllers: [],
            frozenPitchBends: [],
            baseNotes: [],
            baseOwnersByViewId: new Map(),
            ownersByViewId: new Map([
                [
                    display.id,
                    {
                        laneId: 'lane',
                        takeId: 'selected',
                        sourceClipId: 'source',
                        sourceEntryBeat: 5,
                        row: original,
                        occurrenceIndex: 0,
                        displayedStartBeat: 0.5,
                        displayedDuration: 1,
                        soundingEndBeat: 16,
                        showsNoteStart: true,
                    },
                ],
            ]),
            coveredWindows: [{ startBeat: 0, endBeat: 4 }],
            insertOwnerAtBeat: () => null,
            takeRowRoomBeats: () => Infinity,
        };
        renderWithTooltip(
            <PianoRollContextMenu
                {...defaultProps}
                notes={[display]}
                selectedNoteIds={new Set([display.id])}
                takeProjection={projection}
            />
        );
        expect(screen.getByText('Cut')).toBeInTheDocument();
        fireEvent.click(screen.getByText('Delete Selected'));
        await waitFor(() =>
            expect(executeAppActionBatch).toHaveBeenCalledWith(
                [
                    {
                        type: 'replaceOriginalMidiTakeRow',
                        payload: expect.objectContaining({ rowId: original.id, expected: original, replacement: null }),
                    },
                ],
                expect.objectContaining({ groupLabel: 'Delete MIDI take notes' })
            )
        );
        expect(removeMidiNote).not.toHaveBeenCalled();
        expect(pushUndoEntry).not.toHaveBeenCalled();
    });

    it('deletes repeated views of one base row once when the selection also contains a frozen row', async () => {
        const base = { id: 'base-original', pitch: 64, startBeat: 0, duration: 4, velocity: 80 };
        const first = { ...base, id: 'base-gap-first', duration: 1 };
        const second = { ...base, id: 'base-gap-second', startBeat: 2, duration: 1 };
        const frozen = { id: 'frozen-view', pitch: 60, startBeat: 1, duration: 1, velocity: 90 };
        renderWithTooltip(
            <PianoRollContextMenu
                {...defaultProps}
                notes={[first, second, frozen]}
                selectedNoteIds={new Set([first.id, second.id, frozen.id])}
                takeProjection={{
                    notes: [frozen],
                    baseOccurrences: [],
                    baseControllers: [],
                    basePitchBends: [],
                    frozenControllers: [],
                    frozenPitchBends: [],
                    baseNotes: [first, second],
                    ownersByViewId: new Map([
                        [
                            frozen.id,
                            {
                                laneId: 'lane',
                                takeId: 'take',
                                sourceClipId: 'source',
                                sourceEntryBeat: 5,
                                row: frozen,
                                occurrenceIndex: 0,
                                displayedStartBeat: 1,
                                displayedDuration: 1,
                                soundingEndBeat: 16,
                                showsNoteStart: true,
                            },
                        ],
                    ]),
                    baseOwnersByViewId: new Map([
                        [
                            first.id,
                            {
                                row: base,
                                displayedStartBeat: 0,
                                displayedDuration: 1,
                                soundingEndBeat: 16,
                                showsNoteStart: true,
                            },
                        ],
                        [
                            second.id,
                            {
                                row: base,
                                displayedStartBeat: 2,
                                displayedDuration: 1,
                                soundingEndBeat: 16,
                                showsNoteStart: true,
                            },
                        ],
                    ]),
                    coveredWindows: [{ startBeat: 1, endBeat: 2 }],
                    insertOwnerAtBeat: () => null,
                    takeRowRoomBeats: () => Infinity,
                }}
            />
        );
        fireEvent.click(screen.getByText('Delete Selected'));
        await waitFor(() =>
            expect(executeAppActionBatch).toHaveBeenCalledWith(
                [
                    {
                        type: 'replaceOriginalMidiTakeRow',
                        payload: expect.objectContaining({ rowId: frozen.id, replacement: null }),
                    },
                    {
                        type: 'replaceOriginalMidiBaseRow',
                        payload: expect.objectContaining({ rowId: base.id, expected: base, replacement: null }),
                    },
                ],
                expect.objectContaining({ groupLabel: 'Delete MIDI take notes' })
            )
        );
        expect(removeMidiNote).not.toHaveBeenCalled();
    });

    it('keeps the prior clipboard while a selected Cut command is pending', async () => {
        const previous = { id: 'previous-copy', pitch: 48, startBeat: 0, duration: 1, velocity: 80 };
        const frozen = { id: 'frozen-view', pitch: 60, startBeat: 1, duration: 1, velocity: 90 };
        copyPianoRollNotes([previous]);
        const pendingBatch: { finish?: (result: Awaited<ReturnType<typeof executeAppActionBatch>>) => void } = {};
        vi.mocked(executeAppActionBatch).mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    pendingBatch.finish = resolve;
                })
        );
        renderWithTooltip(
            <PianoRollContextMenu
                {...defaultProps}
                notes={[frozen]}
                selectedNoteIds={new Set([frozen.id])}
                takeProjection={{
                    notes: [frozen],
                    baseOccurrences: [],
                    baseControllers: [],
                    basePitchBends: [],
                    frozenControllers: [],
                    frozenPitchBends: [],
                    baseNotes: [],
                    ownersByViewId: new Map([
                        [
                            frozen.id,
                            {
                                laneId: 'lane',
                                takeId: 'take',
                                sourceClipId: 'source',
                                sourceEntryBeat: 5,
                                row: { ...frozen, id: 'original', startBeat: 6 },
                                occurrenceIndex: 0,
                                displayedStartBeat: 1,
                                displayedDuration: 1,
                                soundingEndBeat: 16,
                                showsNoteStart: true,
                            },
                        ],
                    ]),
                    baseOwnersByViewId: new Map(),
                    coveredWindows: [{ startBeat: 0, endBeat: 4 }],
                    insertOwnerAtBeat: () => null,
                    takeRowRoomBeats: () => Infinity,
                }}
            />
        );
        fireEvent.click(screen.getByText('Cut'));
        expect(executeAppActionBatch).toHaveBeenCalledTimes(1);
        expect(getCopiedPianoRollNotes()).toEqual([previous]);
        expect(defaultProps.onClearSelection).not.toHaveBeenCalled();
        if (!pendingBatch.finish) {
            throw new Error('Expected pending Command batch');
        }
        pendingBatch.finish({ status: 'committed', actions: [] });
        await waitFor(() => expect(getCopiedPianoRollNotes()).toEqual([frozen]));
        expect(defaultProps.onClearSelection).toHaveBeenCalledTimes(1);
    });

    it('keeps a base-only selection on its existing transform route even when the menu opens over a selected region', () => {
        const base = { id: 'base-row', pitch: 60, startBeat: 0, duration: 1, velocity: 90 };
        renderWithTooltip(
            <PianoRollContextMenu
                {...defaultProps}
                notes={[base]}
                selectedNoteIds={new Set([base.id])}
                takeProjection={{
                    notes: [],
                    baseOccurrences: [],
                    baseControllers: [],
                    basePitchBends: [],
                    frozenControllers: [],
                    frozenPitchBends: [],
                    baseNotes: [base],
                    ownersByViewId: new Map(),
                    baseOwnersByViewId: new Map(),
                    coveredWindows: [{ startBeat: 3, endBeat: 5 }],
                    takeRowRoomBeats: () => Infinity,
                    insertOwnerAtBeat: () => ({
                        laneId: 'lane',
                        takeId: 'take',
                        sourceClipId: 'source',
                        sourceBeat: 5,
                        slotPresent: true,
                    }),
                }}
            />
        );
        fireEvent.click(screen.getByText('+1'));
        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'transposeNotes',
            payload: { clipId: 'clip-1', semitones: 1, noteIds: [base.id] },
        });
        expect(executeAppActionBatch).not.toHaveBeenCalled();
    });

    it('dispatches a mixed base and frozen transform as one guarded Command batch', () => {
        const frozen = { id: 'frozen-view', pitch: 60, startBeat: 1, duration: 1, velocity: 90 };
        const base = { id: 'base-view', pitch: 64, startBeat: 2, duration: 1, velocity: 80 };
        renderWithTooltip(
            <PianoRollContextMenu
                {...defaultProps}
                notes={[frozen, base]}
                selectedNoteIds={new Set([frozen.id, base.id])}
                takeProjection={{
                    notes: [frozen],
                    baseOccurrences: [],
                    baseControllers: [],
                    basePitchBends: [],
                    frozenControllers: [],
                    frozenPitchBends: [],
                    baseNotes: [base],
                    ownersByViewId: new Map([
                        [
                            frozen.id,
                            {
                                laneId: 'lane',
                                takeId: 'take',
                                sourceClipId: 'source',
                                sourceEntryBeat: 5,
                                row: { ...frozen, id: 'original', startBeat: 6 },
                                occurrenceIndex: 0,
                                displayedStartBeat: 1,
                                displayedDuration: 1,
                                soundingEndBeat: 16,
                                showsNoteStart: true,
                            },
                        ],
                    ]),
                    baseOwnersByViewId: new Map([
                        [
                            base.id,
                            {
                                row: { ...base, id: 'base-original' },
                                displayedStartBeat: 2,
                                displayedDuration: 1,
                                soundingEndBeat: 16,
                                showsNoteStart: true,
                            },
                        ],
                    ]),
                    coveredWindows: [{ startBeat: 1, endBeat: 2 }],
                    insertOwnerAtBeat: () => null,
                    takeRowRoomBeats: () => Infinity,
                }}
            />
        );
        fireEvent.click(screen.getByText('+1'));
        expect(executeAppActionBatch).toHaveBeenCalledWith(
            [
                {
                    type: 'replaceOriginalMidiTakeRow',
                    payload: expect.objectContaining({
                        rowId: 'original',
                        replacement: expect.objectContaining({ pitch: 61 }),
                    }),
                },
                {
                    type: 'replaceOriginalMidiBaseRow',
                    payload: expect.objectContaining({
                        rowId: 'base-original',
                        replacement: expect.objectContaining({ pitch: 65 }),
                    }),
                },
            ],
            expect.objectContaining({ groupLabel: 'Transpose MIDI take notes' })
        );
        expect(executeUserAppAction).not.toHaveBeenCalled();
        expect(notifyUser).not.toHaveBeenCalled();
    });

    it('should render Select All button', () => {
        renderWithTooltip(<PianoRollContextMenu {...defaultProps} />);
        expect(screen.getByText('Select All')).toBeInTheDocument();
    });

    it('should call onSelectAll when Select All is clicked', () => {
        renderWithTooltip(<PianoRollContextMenu {...defaultProps} />);
        fireEvent.click(screen.getByText('Select All'));
        expect(defaultProps.onSelectAll).toHaveBeenCalled();
    });

    it('should render Copy button', () => {
        renderWithTooltip(<PianoRollContextMenu {...defaultProps} />);
        expect(screen.getByText('Copy')).toBeInTheDocument();
    });

    it('should render Cut button', () => {
        renderWithTooltip(<PianoRollContextMenu {...defaultProps} />);
        expect(screen.getByText('Cut')).toBeInTheDocument();
    });

    it('should render Paste button', () => {
        renderWithTooltip(<PianoRollContextMenu {...defaultProps} />);
        expect(screen.getByText('Paste')).toBeInTheDocument();
    });

    it('should render quantize options', () => {
        renderWithTooltip(<PianoRollContextMenu {...defaultProps} />);
        expect(screen.getByText('Quantize')).toBeInTheDocument();
    });

    it('should render transpose options', () => {
        renderWithTooltip(<PianoRollContextMenu {...defaultProps} />);
        expect(screen.getByText('Transpose')).toBeInTheDocument();
    });

    it('should render humanize options', () => {
        renderWithTooltip(<PianoRollContextMenu {...defaultProps} />);
        expect(screen.getAllByText(/Humanize/i).length).toBeGreaterThan(0);
    });

    it('should render strum options', () => {
        renderWithTooltip(<PianoRollContextMenu {...defaultProps} />);
        expect(screen.getByText('Strum')).toBeInTheDocument();
    });

    it('should render AI Auto-Complete button', () => {
        renderWithTooltip(<PianoRollContextMenu {...defaultProps} />);
        expect(screen.getByText('AI Auto-Complete')).toBeInTheDocument();
    });

    it('should render Groove section', () => {
        renderWithTooltip(<PianoRollContextMenu {...defaultProps} />);
        expect(screen.getByText('Groove')).toBeInTheDocument();
    });

    it('should render Delete Selected button', () => {
        renderWithTooltip(<PianoRollContextMenu {...defaultProps} />);
        expect(screen.getByText('Delete Selected')).toBeInTheDocument();
    });

    it('should disable Delete Selected when no notes selected', () => {
        renderWithTooltip(<PianoRollContextMenu {...defaultProps} selectedNoteIds={new Set()} />);
        const deleteButton = screen.getByText('Delete Selected');
        expect(deleteButton).toBeDisabled();
    });

    it('should disable Copy when no notes selected', () => {
        renderWithTooltip(<PianoRollContextMenu {...defaultProps} selectedNoteIds={new Set()} />);
        const copyButton = screen.getByText('Copy');
        expect(copyButton).toBeDisabled();
    });

    it('should copy the selected note ids and close the menu', () => {
        renderWithTooltip(<PianoRollContextMenu {...defaultProps} selectedNoteIds={new Set(['n1', 'n2'])} />);
        fireEvent.click(screen.getByText('Copy'));
        expect(copySelectedNotes).toHaveBeenCalledWith('clip-1', ['n1', 'n2']);
        expect(defaultProps.onClose).toHaveBeenCalled();
    });

    it('should paste at the menu beat', () => {
        renderWithTooltip(<PianoRollContextMenu {...defaultProps} />);
        fireEvent.click(screen.getByText('Paste'));
        expect(pasteNotes).toHaveBeenCalledWith('clip-1', 4);
    });

    it('should cut the selected notes and restore them on undo', () => {
        const notes = [
            { id: 'n1', pitch: 60, startBeat: 0, duration: 1, velocity: 100 },
            { id: 'n2', pitch: 64, startBeat: 1, duration: 0.5, velocity: 90 },
        ];
        // The undo/redo snapshots read the clip's notes from the store before
        // and after the cut, so the store mock reports the pre-cut list and
        // then the post-cut list with n1 gone.
        vi.mocked(getNotesForClip).mockReturnValueOnce(notes).mockReturnValueOnce([notes[1]!]);
        renderWithTooltip(
            <PianoRollContextMenu {...defaultProps} notes={notes} selectedNoteIds={new Set(['n1', 'n2'])} />
        );
        fireEvent.click(screen.getByText('Cut'));

        expect(copySelectedNotes).toHaveBeenCalledWith('clip-1', ['n1', 'n2']);
        expect(removeMidiNote).toHaveBeenCalledWith('clip-1', 'n1');
        expect(removeMidiNote).toHaveBeenCalledWith('clip-1', 'n2');
        expect(defaultProps.onClearSelection).toHaveBeenCalled();
        expect(pushUndoEntry).toHaveBeenCalledWith('Cut 2 notes', expect.any(Function), expect.any(Function));

        // Undo restores the captured pre-cut snapshot — complete note objects
        // with their original ids — and redo restores the post-cut one (#3664).
        const [, undo, redo] = vi.mocked(pushUndoEntry).mock.calls[0]!;
        undo();
        expect(setNotesForClip).toHaveBeenCalledWith('clip-1', notes);
        redo();
        expect(setNotesForClip).toHaveBeenLastCalledWith('clip-1', [notes[1]]);
    });

    it('should quantize notes through the AppAction boundary', () => {
        renderWithTooltip(<PianoRollContextMenu {...defaultProps} />);
        fireEvent.click(screen.getAllByText('1/16')[0]!);

        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'quantizeNotes',
            payload: { clipId: 'clip-1', gridSize: 0.25 },
        });
        expect(pushUndoEntry).not.toHaveBeenCalled();
    });

    it('should transpose notes through the AppAction boundary', () => {
        renderWithTooltip(<PianoRollContextMenu {...defaultProps} />);
        fireEvent.click(screen.getByText('+Oct'));

        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'transposeNotes',
            payload: { clipId: 'clip-1', semitones: 12 },
        });
        expect(pushUndoEntry).not.toHaveBeenCalled();
    });

    it('should snap notes to scale and restore original pitches on undo', () => {
        vi.mocked(getNotesForClip)
            .mockReturnValueOnce([{ id: 'n1', pitch: 61, startBeat: 0, duration: 1, velocity: 100 }])
            .mockReturnValueOnce([{ id: 'n1', pitch: 60, startBeat: 0, duration: 1, velocity: 100 }]);
        renderWithTooltip(<PianoRollContextMenu {...defaultProps} />);
        fireEvent.click(screen.getByText('Snap to Scale'));
        expect(snapClipToScale).toHaveBeenCalledWith('clip-1');
        expect(pushUndoEntry).toHaveBeenCalledWith('Snap notes to scale', expect.any(Function), expect.any(Function));

        const [, undo, redo] = vi.mocked(pushUndoEntry).mock.calls[0]!;
        undo();
        expect(moveMidiNote).toHaveBeenCalledWith('clip-1', 'n1', 61, 0);
        redo();
        expect(moveMidiNote).toHaveBeenCalledWith('clip-1', 'n1', 60, 0);
    });

    it('should humanize notes by the subtle amount', () => {
        vi.mocked(getNotesForClip)
            .mockReturnValueOnce([{ id: 'n1', pitch: 60, startBeat: 0, duration: 1, velocity: 100 }])
            .mockReturnValueOnce([{ id: 'n1', pitch: 60, startBeat: 0.03, duration: 1, velocity: 105 }]);
        renderWithTooltip(<PianoRollContextMenu {...defaultProps} />);
        fireEvent.click(screen.getByText('Humanize (subtle)'));
        expect(humanizeNotes).toHaveBeenCalledWith('clip-1', 0.02);
        expect(pushUndoEntry).toHaveBeenCalledWith('Humanize (subtle)', expect.any(Function), expect.any(Function));

        const [, undo, redo] = vi.mocked(pushUndoEntry).mock.calls[0]!;
        undo();
        expect(moveMidiNote).toHaveBeenCalledWith('clip-1', 'n1', 60, 0);
        expect(setNoteVelocity).toHaveBeenCalledWith('clip-1', 'n1', 100);
        redo();
        expect(moveMidiNote).toHaveBeenCalledWith('clip-1', 'n1', 60, 0.03);
        expect(setNoteVelocity).toHaveBeenCalledWith('clip-1', 'n1', 105);
    });

    it('should disable strum buttons with fewer than two selected notes', () => {
        renderWithTooltip(<PianoRollContextMenu {...defaultProps} selectedNoteIds={new Set(['n1'])} />);
        expect(screen.getByText('↑ Up')).toBeDisabled();
    });

    it('should strum the selected notes and push an undo entry when originals are returned', () => {
        vi.mocked(strumNotes).mockReturnValueOnce(new Map([['n1', 0]]));
        renderWithTooltip(<PianoRollContextMenu {...defaultProps} selectedNoteIds={new Set(['n1', 'n2'])} />);
        fireEvent.click(screen.getByText('↑ Up'));

        expect(strumNotes).toHaveBeenCalledWith('clip-1', ['n1', 'n2'], 0.04, 'up', undefined);
        expect(pushUndoEntry).toHaveBeenCalledWith('Strum up', expect.any(Function), expect.any(Function));

        const [, undo, redo] = vi.mocked(pushUndoEntry).mock.calls[0]!;
        undo();
        expect(restoreStrumOriginals).toHaveBeenCalledWith('clip-1', new Map([['n1', 0]]));
        redo();
        expect(strumNotes).toHaveBeenCalledTimes(2);
        // Redo replays the transform by re-invoking it with the same arguments.
        const [applyCall, redoCall] = vi.mocked(strumNotes).mock.calls;
        expect(redoCall).toEqual(applyCall);
    });

    it('routes AI auto-complete through the provider-neutral AppAction handler', async () => {
        renderWithTooltip(<PianoRollContextMenu {...defaultProps} />);
        fireEvent.click(screen.getByText('AI Auto-Complete'));

        expect(defaultProps.onClose).toHaveBeenCalled();
        await waitFor(() =>
            expect(executeUserAppAction).toHaveBeenCalledWith(
                { type: 'completeMidi', payload: { clipId: 'clip-1', direction: 'forward', bars: 4 } },
                { source: 'ai' }
            )
        );
    });

    it('notifies when extracting a groove from an empty clip and leaves no unhandled rejection', async () => {
        setMidiStoreState({
            notesByClipId: { 'clip-empty': [] },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        let emptySourceError: unknown;
        try {
            await getMidiGrooveHandlers().extractGroove.execute({
                type: 'extractGroove',
                payload: { clipId: 'clip-empty', sourceName: 'clip-empty' },
            });
        } catch (error) {
            emptySourceError = error;
        }
        expect(emptySourceError).toMatchObject({ name: 'GrooveExtractionActionError', code: 'empty-source' });
        vi.mocked(executeUserAppAction).mockRejectedValueOnce(emptySourceError);

        const unhandled: unknown[] = [];
        const recordUnhandled = (reason: unknown): void => {
            unhandled.push(reason);
        };
        process.on('unhandledRejection', recordUnhandled);
        try {
            renderWithTooltip(<PianoRollContextMenu {...defaultProps} clipId="clip-empty" />);
            fireEvent.click(screen.getByText('Extract Groove'));

            await waitFor(() =>
                expect(notifyUser).toHaveBeenCalledExactlyOnceWith(
                    'This clip has no notes to extract a groove from.',
                    'warning'
                )
            );
            await new Promise<void>((resolve) => {
                setImmediate(resolve);
            });
            expect(unhandled).toEqual([]);
            expect(offeredGrooveNames()).toEqual(['Straight']);
        } finally {
            process.off('unhandledRejection', recordUnhandled);
        }
    });

    it('rethrows unexpected extraction failures without emitting the empty-source warning', async () => {
        vi.mocked(executeUserAppAction).mockRejectedValueOnce(new Error('Extraction transport failed'));
        const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
        try {
            renderWithTooltip(<PianoRollContextMenu {...defaultProps} clipId="clip-error" />);
            fireEvent.click(screen.getByText('Extract Groove'));

            await waitFor(() => expect(warn).toHaveBeenCalledExactlyOnceWith('Could not extract groove'));
            expect(notifyUser).not.toHaveBeenCalled();
            expect(offeredGrooveNames()).toEqual(['Straight']);
        } finally {
            warn.mockRestore();
        }
    });

    it('offers Straight and no other built-in groove, and applies Straight and closes the menu', () => {
        expect(grooveTemplateStore.value?.templates.length).toBeGreaterThan(1);
        renderWithTooltip(<PianoRollContextMenu {...defaultProps} clipId="clip-9" />);

        expect(offeredGrooveNames()).toEqual(['Straight']);
        fireEvent.click(grooveRow('Straight'));

        expectApplied('clip-9', 'groove-straight');
        expect(defaultProps.onClose).toHaveBeenCalledTimes(1);
    });

    it('keeps an extracted groove on offer after the menu is closed and reopened', async () => {
        swungNotes('clip-1');
        runExtractionsThroughHandler();
        const first = renderWithTooltip(<PianoRollContextMenu {...defaultProps} />);

        fireEvent.click(screen.getByText('Extract Groove'));
        await waitFor(() => expect(offeredGrooveNames()).toEqual(['Straight', 'clip-1 groove']));
        expect(defaultProps.onClose).not.toHaveBeenCalled();
        first.unmount();

        renderWithTooltip(<PianoRollContextMenu {...defaultProps} />);
        fireEvent.click(grooveRow('clip-1 groove'));

        expectApplied('clip-1', 'groove-clip-1-v1');
    });

    it('offers a groove extracted from one clip on another clip', async () => {
        swungNotes('clip-1');
        runExtractionsThroughHandler();
        const first = renderWithTooltip(<PianoRollContextMenu {...defaultProps} />);
        fireEvent.click(screen.getByText('Extract Groove'));
        await waitFor(() => expect(offeredGrooveNames()).toContain('clip-1 groove'));
        first.unmount();

        renderWithTooltip(<PianoRollContextMenu {...defaultProps} clipId="clip-other" />);
        fireEvent.click(grooveRow('clip-1 groove'));

        expectApplied('clip-other', 'groove-clip-1-v1');
    });

    it('lists the grooves the project already holds by name, each applying its own template', () => {
        seedGroove('shuffle', 'Verse shuffle');
        seedGroove('push', 'Chorus push');
        const first = renderWithTooltip(<PianoRollContextMenu {...defaultProps} />);

        expect(offeredGrooveNames()).toEqual(['Straight', 'Verse shuffle', 'Chorus push']);
        fireEvent.click(grooveRow('Chorus push'));
        expectApplied('clip-1', 'push');
        first.unmount();

        renderWithTooltip(<PianoRollContextMenu {...defaultProps} />);
        fireEvent.click(grooveRow('Verse shuffle'));
        expectApplied('clip-1', 'shuffle');
    });

    it('puts the full groove name in the row title', () => {
        const name = 'A very long groove name taken from a very long clip name groove';
        seedGroove('long', name);
        renderWithTooltip(<PianoRollContextMenu {...defaultProps} />);

        expect(grooveRow(name)).toHaveAttribute('title', name);
    });

    it('removes a groove row when its template is removed while the menu is open', () => {
        seedGroove('shuffle', 'Verse shuffle');
        renderWithTooltip(<PianoRollContextMenu {...defaultProps} />);
        expect(offeredGrooveNames()).toEqual(['Straight', 'Verse shuffle']);

        act(() => {
            deleteGrooveTemplate('shuffle');
        });

        expect(offeredGrooveNames()).toEqual(['Straight']);
    });

    it('says the extracted groove is ready, again when unchanged notes add nothing', async () => {
        swungNotes('clip-1');
        runExtractionsThroughHandler();
        renderWithTooltip(<PianoRollContextMenu {...defaultProps} />);
        const ready = ['Groove “clip-1 groove” is ready to apply.', 'success'];

        fireEvent.click(screen.getByText('Extract Groove'));
        await waitFor(() => expect(vi.mocked(notifyUser).mock.calls).toEqual([ready]));

        fireEvent.click(screen.getByText('Extract Groove'));
        await waitFor(() => expect(vi.mocked(notifyUser).mock.calls).toEqual([ready, ready]));
        expect(offeredGrooveNames()).toEqual(['Straight', 'clip-1 groove']);
    });

    it('claims no groove is ready when the dispatch resolves without writing one', async () => {
        swungNotes('clip-1');
        renderWithTooltip(<PianoRollContextMenu {...defaultProps} />);

        fireEvent.click(screen.getByText('Extract Groove'));
        await waitFor(() => expect(executeUserAppAction).toHaveBeenCalled());
        await act(async () => {
            await new Promise<void>((resolve) => {
                setImmediate(resolve);
            });
        });

        expect(notifyUser).not.toHaveBeenCalled();
        expect(offeredGrooveNames()).toEqual(['Straight']);
    });

    it('extracts under the name the source clip shows, not its id', async () => {
        trackStore.set(createNamedClipTrackState('clip-5', 'Verse keys'));
        renderWithTooltip(<PianoRollContextMenu {...defaultProps} clipId="clip-5" />);

        fireEvent.click(screen.getByText('Extract Groove'));

        await waitFor(() => expect(executeUserAppAction).toHaveBeenCalled());
        expect(getGrooveSourceClipName('clip-5')).toBe('Verse keys');
        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'extractGroove',
            payload: { clipId: 'clip-5', sourceName: getGrooveSourceClipName('clip-5') },
        });
    });

    it('adds the version a re-extraction created beside the first one, and applies the new one', async () => {
        swungNotes('clip-7');
        seedGroove('groove-clip-7-v1', 'Earlier groove');
        const earlierStored = structuredClone(grooveTemplateStore.value?.templates.at(-1));
        runExtractionsThroughHandler();
        renderWithTooltip(<PianoRollContextMenu {...defaultProps} clipId="clip-7" />);

        fireEvent.click(screen.getByText('Extract Groove'));
        await waitFor(() =>
            expect(notifyUser).toHaveBeenCalledExactlyOnceWith('Groove “clip-7 groove” is ready to apply.', 'success')
        );
        expect(offeredGrooveNames()).toEqual(['Straight', 'Earlier groove', 'clip-7 groove']);
        fireEvent.click(grooveRow('clip-7 groove'));

        expectApplied('clip-7', 'groove-clip-7-v2');
        expect(grooveTemplateStore.value?.templates.find((template) => template.id === 'groove-clip-7-v1')).toEqual(
            earlierStored
        );
    });

    it('says a straight clip has no groove to extract, and adds no row', async () => {
        setMidiStoreState({
            notesByClipId: {
                'clip-8': [{ id: 'on-grid', pitch: 60, startBeat: 0, duration: 0.25, velocity: 96 }],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        seedGroove('groove-clip-8-v1', 'Earlier groove');
        runExtractionsThroughHandler();
        renderWithTooltip(<PianoRollContextMenu {...defaultProps} clipId="clip-8" />);

        fireEvent.click(screen.getByText('Extract Groove'));
        await waitFor(() =>
            expect(notifyUser).toHaveBeenCalledExactlyOnceWith(
                'This clip is already straight, so there is no groove to extract.',
                'info'
            )
        );
        expect(offeredGrooveNames()).toEqual(['Straight', 'Earlier groove']);
        fireEvent.click(grooveRow('Straight'));

        expectApplied('clip-8', 'groove-straight');
    });

    it('should delete the selected notes and restore them on undo', () => {
        const notes = [{ id: 'n1', pitch: 60, startBeat: 0, duration: 1, velocity: 100 }];
        // The undo/redo snapshots read the clip's notes from the store before
        // and after the delete, so the store mock reports the pre-delete list
        // and then the emptied post-delete list.
        vi.mocked(getNotesForClip).mockReturnValueOnce(notes).mockReturnValueOnce([]);
        renderWithTooltip(<PianoRollContextMenu {...defaultProps} notes={notes} selectedNoteIds={new Set(['n1'])} />);
        fireEvent.click(screen.getByText('Delete Selected'));

        expect(removeMidiNote).toHaveBeenCalledWith('clip-1', 'n1');
        expect(defaultProps.onClearSelection).toHaveBeenCalled();
        expect(pushUndoEntry).toHaveBeenCalledWith('Delete 1 note', expect.any(Function), expect.any(Function));

        // Undo restores the captured pre-delete snapshot — the complete note
        // object with its original id — and redo restores the emptied list (#3664).
        const [, undo, redo] = vi.mocked(pushUndoEntry).mock.calls[0]!;
        undo();
        expect(setNotesForClip).toHaveBeenCalledWith('clip-1', notes);
        redo();
        expect(setNotesForClip).toHaveBeenLastCalledWith('clip-1', []);
    });

    it('should disable Invert Pitch and Reverse (Retrograde) when notes is empty', () => {
        renderWithTooltip(<PianoRollContextMenu {...defaultProps} notes={[]} />);
        expect(screen.getByText('Invert Pitch')).toBeDisabled();
        expect(screen.getByText('Reverse (Retrograde)')).toBeDisabled();
    });

    it('should call executeUserAppAction with invertNotes and close menu when Invert Pitch is clicked', () => {
        const notes = [{ id: 'n1', pitch: 60, startBeat: 0, duration: 1, velocity: 100 }];
        renderWithTooltip(<PianoRollContextMenu {...defaultProps} notes={notes} />);
        const button = screen.getByText('Invert Pitch');
        expect(button).not.toBeDisabled();
        fireEvent.click(button);

        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'invertNotes',
            payload: { clipId: 'clip-1' },
        });
        expect(defaultProps.onClose).toHaveBeenCalled();
    });

    it('should call executeUserAppAction with retrogradeNotes and close menu when Reverse (Retrograde) is clicked', () => {
        const notes = [{ id: 'n1', pitch: 60, startBeat: 0, duration: 1, velocity: 100 }];
        renderWithTooltip(<PianoRollContextMenu {...defaultProps} notes={notes} />);
        const button = screen.getByText('Reverse (Retrograde)');
        expect(button).not.toBeDisabled();
        fireEvent.click(button);

        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'retrogradeNotes',
            payload: { clipId: 'clip-1' },
        });
        expect(defaultProps.onClose).toHaveBeenCalled();
    });

    it('should render quantize length options and dispatch quantizeNoteLengths on click', () => {
        renderWithTooltip(<PianoRollContextMenu {...defaultProps} />);
        expect(screen.getByText('Quantize Length')).toBeInTheDocument();

        const sixteenthButtons = screen.getAllByText('1/16');
        expect(sixteenthButtons).toHaveLength(2);
        fireEvent.click(sixteenthButtons[1]!);

        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'quantizeNoteLengths',
            payload: { clipId: 'clip-1', gridSize: 0.25 },
        });
    });

    it('should render velocity options and dispatch scaleAllVelocities (-20%, +20%) on click', () => {
        const notes = [{ id: 'n1', pitch: 60, startBeat: 0, duration: 1, velocity: 100 }];
        renderWithTooltip(<PianoRollContextMenu {...defaultProps} notes={notes} />);
        expect(screen.getByText('Velocity')).toBeInTheDocument();

        const minus20 = screen.getByText('-20%');
        const plus20 = screen.getByText('+20%');
        expect(minus20).not.toBeDisabled();
        expect(plus20).not.toBeDisabled();

        fireEvent.click(minus20);
        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'scaleAllVelocities',
            payload: { clipId: 'clip-1', factor: 0.8 },
        });

        fireEvent.click(plus20);
        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'scaleAllVelocities',
            payload: { clipId: 'clip-1', factor: 1.2 },
        });
    });

    it('should render velocity options and dispatch setAllVelocities (=100, =64) on click', () => {
        const notes = [{ id: 'n1', pitch: 60, startBeat: 0, duration: 1, velocity: 100 }];
        renderWithTooltip(<PianoRollContextMenu {...defaultProps} notes={notes} />);

        const set100 = screen.getByText('=100');
        const set64 = screen.getByText('=64');
        expect(set100).not.toBeDisabled();
        expect(set64).not.toBeDisabled();

        fireEvent.click(set100);
        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'setAllVelocities',
            payload: { clipId: 'clip-1', velocity: 100 },
        });

        fireEvent.click(set64);
        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'setAllVelocities',
            payload: { clipId: 'clip-1', velocity: 64 },
        });
    });

    it('velocity buttons are disabled when notes array is empty', () => {
        renderWithTooltip(<PianoRollContextMenu {...defaultProps} notes={[]} />);
        expect(screen.getByText('-20%')).toBeDisabled();
        expect(screen.getByText('+20%')).toBeDisabled();
        expect(screen.getByText('=100')).toBeDisabled();
        expect(screen.getByText('=64')).toBeDisabled();
    });

    it('keeps disabled velocity buttons at the quiet label colour, not opacity', () => {
        renderWithTooltip(<PianoRollContextMenu {...defaultProps} />);
        const minus20 = screen.getByRole('button', { name: '-20%' });
        expect(minus20).toBeDisabled();
        expect(minus20).toHaveClass('disabled:text-label-unavailable', 'disabled:opacity-100');
        expect(minus20).not.toHaveClass('disabled:opacity-50');
    });

    it('hands disabled velocity and strum pills to the system grey under forced colours', () => {
        renderWithTooltip(<PianoRollContextMenu {...defaultProps} notes={[]} />);

        for (const name of ['-20%', '+20%', '=100', '=64', '↑ Up', '↓ Down']) {
            const pill = screen.getByRole('button', { name });
            expect(pill).toBeDisabled();
            expect(pill).toHaveClass('forced-colors:disabled:text-[GrayText]');
        }
    });

    it('onClose is called after triggering actions', () => {
        const notes = [{ id: 'n1', pitch: 60, startBeat: 0, duration: 1, velocity: 100 }];
        renderWithTooltip(<PianoRollContextMenu {...defaultProps} notes={notes} />);

        const sixteenthButtons = screen.getAllByText('1/16');
        fireEvent.click(sixteenthButtons[1]!);
        expect(defaultProps.onClose).toHaveBeenCalled();

        vi.mocked(defaultProps.onClose).mockClear();
        fireEvent.click(screen.getByText('-20%'));
        expect(defaultProps.onClose).toHaveBeenCalled();

        vi.mocked(defaultProps.onClose).mockClear();
        fireEvent.click(screen.getByText('+20%'));
        expect(defaultProps.onClose).toHaveBeenCalled();

        vi.mocked(defaultProps.onClose).mockClear();
        fireEvent.click(screen.getByText('=100'));
        expect(defaultProps.onClose).toHaveBeenCalled();

        vi.mocked(defaultProps.onClose).mockClear();
        fireEvent.click(screen.getByText('=64'));
        expect(defaultProps.onClose).toHaveBeenCalled();
    });

    it('should dispatch quantizeNotes, quantizeNoteLengths, and transposeNotes with noteIds when notes are selected', () => {
        const selectedNoteIds = new Set(['n1', 'n2']);
        renderWithTooltip(<PianoRollContextMenu {...defaultProps} selectedNoteIds={selectedNoteIds} />);

        // Quantize notes
        fireEvent.click(screen.getAllByText('1/16')[0]!);
        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'quantizeNotes',
            payload: { clipId: 'clip-1', gridSize: 0.25, noteIds: ['n1', 'n2'] },
        });

        // Quantize note lengths
        const sixteenthButtons = screen.getAllByText('1/16');
        fireEvent.click(sixteenthButtons[1]!);
        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'quantizeNoteLengths',
            payload: { clipId: 'clip-1', gridSize: 0.25, noteIds: ['n1', 'n2'] },
        });

        // Transpose
        fireEvent.click(screen.getByText('+Oct'));
        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'transposeNotes',
            payload: { clipId: 'clip-1', semitones: 12, noteIds: ['n1', 'n2'] },
        });
    });
});
