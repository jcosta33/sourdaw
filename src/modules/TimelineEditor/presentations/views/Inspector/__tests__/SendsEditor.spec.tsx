import { act, render, screen, fireEvent, type RenderResult } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { logger } from '#/infra/logger/appLogger';
import { trackStore } from '#/modules/Arrangement/stores';
import { levelToSendPosition, sendPositionToLevel } from '#/utils/audioLevelLaw';

import { SendsEditor } from '../SendsEditor';

import type { Track } from '../../../../models/TrackViewTypes';

// Mock external dependencies
const mockPreviewSend = vi.fn();
const mockExecuteAppAction = vi.fn().mockResolvedValue(undefined);

const mockExecuteUserAppAction = vi.fn().mockResolvedValue(undefined);
// The action-routed graph pulls more of the barrel in than the view itself
// calls, so the mock has to supply every name the graph imports.
vi.mock('#/modules/Command/useCases', () => ({
    isAppActionConflictError: vi.fn(() => false),
    commitUndoEntry: vi.fn(),
    createUndoEntry: vi.fn(),
    commitRedoInverseCapture: vi.fn(),
    readUndoEntryForInverse: vi.fn<typeof import('#/modules/Command/useCases').readUndoEntryForInverse>(() => null),

    describeAppActionRefusal: vi.fn(),
    isAppActionAdmissionRefusal: vi.fn(),
    executeUserAppAction: (...args: unknown[]) => mockExecuteUserAppAction(...args),
    getExecutableAppActionEffect: vi.fn(() => null),
    executeAppAction: (...args: unknown[]) => mockExecuteAppAction(...args),
    executeAppActionBatch: vi.fn().mockResolvedValue([]),
    pushUndoEntry: vi.fn(),
    REDO_NOT_APPLIED: Symbol('REDO_NOT_APPLIED'),
    UNDO_CONFLICT: Symbol('UNDO_CONFLICT'),
    isAppActionCommittedError: vi.fn(() => false),
    resetActionReplayAuthority: vi.fn(),
    syncActionReplayMetadata: vi.fn(),
}));

// The gesture previews on the engine through Routing's setSend; project state
// is written only by the dispatched action.
vi.mock('#/modules/Routing/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Routing/useCases')>();
    return {
        ...actual,
        setSend: (...args: unknown[]) => mockPreviewSend(...args),
        removeSend: (...args: unknown[]) => mockEngineRemoveSend(...args),
    };
});
const mockEngineRemoveSend = vi.fn();

const mockUseTracks = vi.fn((): { tracks: Track[] } => ({ tracks: [] }));
vi.mock('../../../hooks/useTracks', () => ({
    useTracks: () => mockUseTracks(),
}));

vi.mock('#/components/daw/DawEmptyState', () => ({
    DawEmptyState: ({
        title,
        description,
        action,
    }: {
        title: string;
        description: string;
        action?: React.ReactNode;
    }) => (
        <div data-testid="empty-state">
            <span>{title}</span>
            <span>{description}</span>
            {action ? <div data-testid="empty-action">{action}</div> : null}
        </div>
    ),
}));

vi.mock('#/components/ui/slider', () => ({
    Slider: ({
        value,
        onValueChange,
        onValueCommit,
        'aria-label': ariaLabel,
        'aria-valuetext': ariaValueText,
    }: {
        value: number[];
        onValueChange: (values: number[]) => void;
        onValueCommit: (values: number[]) => void;
        'aria-label'?: string;
        'aria-valuetext'?: string;
    }) => (
        <input
            type="range"
            aria-label={ariaLabel}
            aria-valuetext={ariaValueText}
            data-testid="slider"
            value={value[0]}
            onChange={(event) => onValueChange([Number(event.target.value)])}
            onMouseUp={(event) => onValueCommit([Number(event.currentTarget.value)])}
            // Radix commits a key step before it reports the change.
            onKeyDown={(event) => {
                const stepped = Number(event.currentTarget.value) + 1;
                onValueCommit([stepped]);
                onValueChange([stepped]);
            }}
        />
    ),
}));

const openAddMenu = (): void => {
    fireEvent.pointerDown(screen.getByRole('button', { name: 'Add send' }), { button: 0, ctrlKey: false });
};

describe('SendsEditor', () => {
    const mockTrack: Track = {
        id: 'track-1',
        name: 'Test Track',
        kind: 'audio',
        muted: false,
        soloed: false,
        armed: false,
        gain: 1,
        pan: 0,
        color: '#ff0000',
        clips: [],
        devices: [],
        midiFx: [],
        sends: [],
        frozen: false,
        freezeState: { status: 'unfrozen' },
        parentId: null,
        collapsed: false,
        inputMonitoring: 'auto',
        hidden: false,
        disabled: false,
        height: 100,
        outputId: 'master',
        automationMode: 'read',
        groupId: null,
        soloSafe: false,
        notes: '',
        inputId: null,
        activeAlternativeId: 'alt-1',
        alternatives: [],
        vcaGroupId: null,
        midiOutputTrackId: null,
        followChordTrack: false,
    };

    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('should render without crashing', () => {
        render(<SendsEditor track={mockTrack} />);
        expect(screen.getByText('Sends')).toBeInTheDocument();
    });

    it('should show empty state when no bus tracks exist', () => {
        mockUseTracks.mockReturnValue({ tracks: [] });
        render(<SendsEditor track={mockTrack} />);
        expect(screen.getByText(/No bus tracks yet/i)).toBeInTheDocument();
    });

    it('shows a row only for a bus the track sends to', () => {
        const busTrack: Track = { ...mockTrack, id: 'bus-1', name: 'Bus 1', kind: 'bus' };
        const otherBus: Track = { ...busTrack, id: 'bus-2', name: 'Bus 2' };
        mockUseTracks.mockReturnValue({ tracks: [busTrack, otherBus] });
        render(<SendsEditor track={{ ...mockTrack, sends: [{ busId: 'bus-1', level: 0.5, preFader: false }] }} />);
        expect(screen.getByText('Bus 1')).toHaveAttribute('title', 'Bus 1');
        expect(screen.queryByText('Bus 2')).not.toBeInTheDocument();
    });

    it('should render slider for send level control', () => {
        const busTrack: Track = { ...mockTrack, id: 'bus-1', name: 'Bus 1', kind: 'bus' };
        mockUseTracks.mockReturnValue({ tracks: [busTrack] });
        render(<SendsEditor track={{ ...mockTrack, sends: [{ busId: 'bus-1', level: 0.5, preFader: false }] }} />);
        expect(screen.getByRole('slider', { name: 'Send to Bus 1' })).toBeInTheDocument();
    });

    // FX-7: the readout is decibels, not a percentage of a linear amplitude —
    // "50%" claimed half as loud when 0.5 gain is only -6 dB down.
    it('reads out the send level in decibels', () => {
        const busTrack: Track = { ...mockTrack, id: 'bus-1', name: 'Bus 1', kind: 'bus' };
        mockUseTracks.mockReturnValue({ tracks: [busTrack] });
        const trackWithSend = { ...mockTrack, sends: [{ busId: 'bus-1', level: 0.5, preFader: false }] };
        render(<SendsEditor track={trackWithSend} />);
        expect(screen.getByText('-6.0 dB')).toBeInTheDocument();
    });

    it('announces the send slider in decibels, not in control travel', () => {
        const busTrack: Track = { ...mockTrack, id: 'bus-1', name: 'Bus 1', kind: 'bus' };
        mockUseTracks.mockReturnValue({ tracks: [busTrack] });
        render(<SendsEditor track={{ ...mockTrack, sends: [{ busId: 'bus-1', level: 0.5, preFader: false }] }} />);
        expect(screen.getByRole('slider', { name: 'Send to Bus 1' })).toHaveAttribute('aria-valuetext', '-6.0 dB');
    });

    it('reads out a closed send as silence rather than a finite level', () => {
        const busTrack: Track = { ...mockTrack, id: 'bus-1', name: 'Bus 1', kind: 'bus' };
        mockUseTracks.mockReturnValue({ tracks: [busTrack] });
        render(<SendsEditor track={{ ...mockTrack, sends: [{ busId: 'bus-1', level: 0, preFader: false }] }} />);
        expect(screen.getByText('-∞ dB')).toBeInTheDocument();
    });

    it('says a pre-fader send is pre without being pointed at', () => {
        const busTrack: Track = { ...mockTrack, id: 'bus-1', name: 'Bus 1', kind: 'bus' };
        mockUseTracks.mockReturnValue({ tracks: [busTrack] });
        const trackWithPreSend = { ...mockTrack, sends: [{ busId: 'bus-1', level: 0.5, preFader: true }] };
        render(<SendsEditor track={trackWithPreSend} />);

        const key = screen.getByRole('button', { name: 'Toggle send to Bus 1 post-fader' });
        expect(key).toHaveTextContent('Pre');
        expect(key).toHaveAttribute('title', 'Pre-fader (click for post)');
        expect(key.parentElement).not.toHaveClass('opacity-0');
    });

    it('keeps the post-fader key out of the resting row but in the tab order', () => {
        const busTrack: Track = { ...mockTrack, id: 'bus-1', name: 'Bus 1', kind: 'bus' };
        mockUseTracks.mockReturnValue({ tracks: [busTrack] });
        const trackWithPostSend = { ...mockTrack, sends: [{ busId: 'bus-1', level: 0.5, preFader: false }] };
        render(<SendsEditor track={trackWithPostSend} />);

        const key = screen.getByRole('button', { name: 'Toggle send to Bus 1 pre-fader' });
        expect(screen.queryByText('Pre')).not.toBeInTheDocument();
        expect(key).toHaveAttribute('title', 'Post-fader (click for pre)');
        expect(key).not.toHaveAttribute('tabindex');
        expect(key.parentElement).not.toHaveClass('hidden');
        expect(key.parentElement).toHaveClass(
            'opacity-0',
            'group-hover/send:opacity-100',
            'group-focus-within/send:opacity-100'
        );
    });

    describe('undoable send edits', () => {
        const bus = (id: string, over: Partial<Track> = {}): Track => ({
            ...mockTrack,
            id,
            name: id,
            kind: 'bus',
            ...over,
        });
        const sendTo = (busId: string, over: { level?: number; preFader?: boolean } = {}): Track['sends'][number] => ({
            busId,
            level: 0.5,
            preFader: false,
            ...over,
        });
        // A level commit reads the send the project holds, so the edited track
        // is put in the project exactly as it is rendered.
        const renderInProject = (track: Track): RenderResult => {
            trackStore.set({ tracks: [track], selectedTrackId: null, ghostClips: [] });
            return render(<SendsEditor track={track} />);
        };

        beforeEach(() => {
            trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        });

        it('previews a slider drag on the engine only and commits one setSend on release', async () => {
            mockUseTracks.mockReturnValue({ tracks: [bus('bus-1')] });
            renderInProject({ ...mockTrack, sends: [sendTo('bus-1')] });

            const slider = screen.getByTestId('slider');
            fireEvent.change(slider, { target: { value: '40' } });

            expect(mockPreviewSend).toHaveBeenCalledOnce();
            expect(mockExecuteAppAction).not.toHaveBeenCalled();

            await act(async () => {
                fireEvent.mouseUp(slider);
            });

            expect(mockExecuteAppAction).toHaveBeenCalledOnce();
            expect(mockExecuteAppAction).toHaveBeenCalledWith({
                type: 'setSend',
                payload: {
                    trackId: 'track-1',
                    busId: 'bus-1',
                    level: sendPositionToLevel(40),
                    expectedLevel: 0.5,
                    expectedPreFader: false,
                },
            });
        });

        it('commits a silent addSend for the bus chosen from the add menu', async () => {
            mockUseTracks.mockReturnValue({ tracks: [bus('bus-1')] });
            render(<SendsEditor track={mockTrack} />);

            openAddMenu();
            await act(async () => {
                fireEvent.click(screen.getByRole('menuitem', { name: 'bus-1' }));
            });

            expect(mockExecuteAppAction).toHaveBeenCalledOnce();
            expect(mockExecuteAppAction).toHaveBeenCalledWith({
                type: 'addSend',
                payload: { trackId: 'track-1', busId: 'bus-1', level: 0 },
            });
            expect(mockPreviewSend).not.toHaveBeenCalled();
        });

        it('takes the send back off the engine when adding it is refused', async () => {
            mockUseTracks.mockReturnValue({ tracks: [bus('bus-1')] });
            mockExecuteAppAction.mockRejectedValueOnce(new Error('conflict'));
            render(<SendsEditor track={mockTrack} />);

            openAddMenu();
            await act(async () => {
                fireEvent.click(screen.getByRole('menuitem', { name: 'bus-1' }));
            });

            expect(mockEngineRemoveSend).toHaveBeenCalledWith('track-1', 'bus-1');
        });

        it('logs a rejected send-level commit, reverts to project truth, and still commits later changes', async () => {
            const restoreError = new Error('engine restore failed');
            const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
            mockUseTracks.mockReturnValue({ tracks: [bus('bus-1')] });
            mockExecuteAppAction.mockRejectedValueOnce(new Error('conflict')).mockResolvedValueOnce(undefined);
            mockPreviewSend
                .mockImplementationOnce(() => undefined)
                .mockImplementationOnce(() => {
                    throw restoreError;
                });

            try {
                renderInProject({ ...mockTrack, sends: [sendTo('bus-1')] });

                const slider = screen.getByTestId('slider');
                fireEvent.change(slider, { target: { value: '80' } });
                expect(slider).toHaveValue('80');

                await act(async () => {
                    fireEvent.mouseUp(slider);
                });

                await vi.waitFor(() => {
                    const sendLevelErrors = errorSpy.mock.calls
                        .map(([arg]) => arg)
                        .filter(
                            (arg): arg is Error => arg instanceof Error && arg.message === 'Send level commit failed'
                        );
                    expect(sendLevelErrors).toHaveLength(1);
                    expect(sendLevelErrors[0]?.cause).toBe(restoreError);
                    expect(slider).toHaveValue(String(Math.round(levelToSendPosition(0.5))));
                });

                fireEvent.change(slider, { target: { value: '70' } });
                await act(async () => {
                    fireEvent.mouseUp(slider);
                });

                await vi.waitFor(() => {
                    expect(mockExecuteAppAction).toHaveBeenCalledTimes(2);
                });
                expect(mockExecuteAppAction.mock.calls[1]![0]).toEqual({
                    type: 'setSend',
                    payload: {
                        trackId: 'track-1',
                        busId: 'bus-1',
                        level: sendPositionToLevel(70),
                        expectedLevel: 0.5,
                        expectedPreFader: false,
                    },
                });
            } finally {
                mockPreviewSend.mockReset();
                mockExecuteAppAction.mockReset();
                mockExecuteAppAction.mockResolvedValue(undefined);
                errorSpy.mockRestore();
            }
        });

        it('offers the buses the track does not feed yet, then Create Bus', () => {
            mockUseTracks.mockReturnValue({ tracks: [bus('bus-1'), bus('bus-2')] });
            render(<SendsEditor track={{ ...mockTrack, sends: [sendTo('bus-1')] }} />);

            openAddMenu();
            const offered = screen.getAllByRole('menuitem').map((item) => item.textContent);
            expect(offered).toEqual(['bus-2', 'Create Bus']);

            fireEvent.click(screen.getByRole('menuitem', { name: 'Create Bus' }));
            expect(mockExecuteUserAppAction).toHaveBeenCalledWith({
                type: 'createBus',
                payload: { busId: expect.any(String), name: 'Bus 1' },
            });
        });

        it('says a bus with no send feeds no other bus', () => {
            const selected = bus('bus-self');
            mockUseTracks.mockReturnValue({ tracks: [selected, bus('bus-1')] });
            render(<SendsEditor track={selected} />);

            expect(screen.getByText('Feeds no other bus')).toBeInTheDocument();
            expect(screen.getByRole('button', { name: 'Add send' })).toBeInTheDocument();
        });

        it.each([
            { subject: 'a track with no send', track: mockTrack },
            { subject: 'a bus that feeds one', track: bus('bus-self', { sends: [sendTo('bus-1')] }) },
            { subject: 'a bus whose output goes into another bus', track: bus('bus-self', { outputId: 'bus-1' }) },
        ])('does not say $subject feeds no other bus', ({ track }) => {
            mockUseTracks.mockReturnValue({ tracks: [track, bus('bus-1')] });
            render(<SendsEditor track={track} />);

            expect(screen.getByRole('button', { name: 'Add send' })).toBeInTheDocument();
            expect(screen.queryByText('Feeds no other bus')).not.toBeInTheDocument();
        });

        it('switches the tap point from the menu a right-click on the row opens', () => {
            mockUseTracks.mockReturnValue({ tracks: [bus('bus-1')] });
            render(<SendsEditor track={{ ...mockTrack, sends: [sendTo('bus-1')] }} />);

            fireEvent.contextMenu(screen.getByText('bus-1'));
            const entry = screen.getByRole('menuitemcheckbox', { name: 'Pre-fader' });
            expect(entry).toHaveAttribute('aria-checked', 'false');
            fireEvent.click(entry);

            expect(mockExecuteAppAction).toHaveBeenCalledWith({
                type: 'setSend',
                payload: {
                    trackId: 'track-1',
                    busId: 'bus-1',
                    level: 0.5,
                    preFader: true,
                    expectedLevel: 0.5,
                    expectedPreFader: false,
                },
            });
            expect(screen.queryByRole('menuitemcheckbox')).not.toBeInTheDocument();
        });

        it.each([
            { key: 'ContextMenu', shiftKey: false },
            { key: 'F10', shiftKey: true },
        ])('opens the row menu from the $key key', ({ key, shiftKey }) => {
            mockUseTracks.mockReturnValue({ tracks: [bus('bus-1')] });
            render(<SendsEditor track={{ ...mockTrack, sends: [sendTo('bus-1', { preFader: true })] }} />);

            fireEvent.keyDown(screen.getByRole('button', { name: /Toggle send to bus-1/ }), { key, shiftKey });

            expect(screen.getByRole('menuitemcheckbox', { name: 'Pre-fader' })).toHaveAttribute('aria-checked', 'true');
        });

        it('commits a keyboard step as one setSend and leaves nothing to settle on unmount', async () => {
            mockUseTracks.mockReturnValue({ tracks: [bus('bus-1')] });
            const position = Math.round(levelToSendPosition(0.5));
            const view = renderInProject({ ...mockTrack, sends: [sendTo('bus-1')] });

            await act(async () => {
                fireEvent.keyDown(screen.getByTestId('slider'), { key: 'ArrowRight' });
            });
            await act(async () => {
                view.unmount();
            });

            expect(mockExecuteAppAction).toHaveBeenCalledOnce();
            expect(mockExecuteAppAction).toHaveBeenCalledWith({
                type: 'setSend',
                payload: {
                    trackId: 'track-1',
                    busId: 'bus-1',
                    level: sendPositionToLevel(position + 1),
                    expectedLevel: 0.5,
                    expectedPreFader: false,
                },
            });
        });

        it('commits the PRE/POST click as one setSend that flips only the tap point', () => {
            mockUseTracks.mockReturnValue({ tracks: [bus('bus-1')] });
            render(<SendsEditor track={{ ...mockTrack, sends: [sendTo('bus-1', { preFader: false })] }} />);

            fireEvent.click(screen.getByRole('button', { name: 'Toggle send to bus-1 pre-fader' }));

            expect(mockExecuteAppAction).toHaveBeenCalledOnce();
            expect(mockExecuteAppAction).toHaveBeenCalledWith({
                type: 'setSend',
                payload: {
                    trackId: 'track-1',
                    busId: 'bus-1',
                    level: 0.5,
                    preFader: true,
                    expectedLevel: 0.5,
                    expectedPreFader: false,
                },
            });
        });

        it('does not offer the track itself or a bus that would close a routing loop', () => {
            // bus-loop outputs into the edited track, so a send there is a cycle.
            const edited = bus('bus-self', { sends: [] });
            mockUseTracks.mockReturnValue({
                tracks: [edited, bus('bus-ok'), bus('bus-loop', { outputId: 'bus-self' })],
            });
            render(<SendsEditor track={edited} />);

            openAddMenu();
            expect(screen.getByRole('menuitem', { name: 'bus-ok' })).toBeInTheDocument();
            expect(screen.queryByRole('menuitem', { name: 'bus-self' })).not.toBeInTheDocument();
            expect(screen.queryByRole('menuitem', { name: 'bus-loop' })).not.toBeInTheDocument();
        });

        it('still lists a bus the track already sends to even when it would now close a loop', () => {
            const edited = bus('bus-self', { sends: [sendTo('bus-loop')] });
            mockUseTracks.mockReturnValue({ tracks: [edited, bus('bus-loop', { outputId: 'bus-self' })] });
            render(<SendsEditor track={edited} />);

            expect(screen.getByText('bus-loop')).toBeInTheDocument();
        });
    });

    it('dispatches the createBus app action when create bus button is clicked', () => {
        mockUseTracks.mockReturnValue({ tracks: [] });
        render(<SendsEditor track={mockTrack} />);
        const createButton = screen.getByText(/Create Bus/i);
        fireEvent.click(createButton);
        // The registered bus-creation action, not the bare addTrack use case,
        // so the bus enters undo history (#4618).
        expect(mockExecuteUserAppAction).toHaveBeenCalledWith({
            type: 'createBus',
            payload: { busId: expect.any(String), name: 'Bus 1' },
        });
    });

    describe('empty states', () => {
        const bus = (id: string, name: string, over: Partial<Track> = {}): Track => ({
            ...mockTrack,
            id,
            name,
            kind: 'bus',
            ...over,
        });

        it('tells the user there are no other bus tracks when the only bus is selected', () => {
            const soleBus = bus('bus-1', 'Bus 1', { sends: [] });
            const feedingTrack: Track = {
                ...mockTrack,
                id: 'track-feed',
                name: 'Audio 1',
                sends: [{ busId: 'bus-1', level: 0.5, preFader: false }],
            };
            mockUseTracks.mockReturnValue({ tracks: [feedingTrack, soleBus] });
            render(<SendsEditor track={soleBus} />);

            expect(screen.getByText('No other bus tracks')).toBeInTheDocument();
            expect(screen.getByText('Create another bus to send signal from this bus.')).toBeInTheDocument();
            expect(screen.queryByText(/No bus tracks yet/i)).not.toBeInTheDocument();

            fireEvent.click(screen.getByRole('button', { name: /Create Bus/i }));
            expect(mockExecuteUserAppAction).toHaveBeenCalledWith({
                type: 'createBus',
                payload: { busId: expect.any(String), name: 'Bus 2' },
            });
        });

        it('explains routing loops and picks the next free default bus name when all other buses loop back', () => {
            const selectedBus = bus('bus-1', 'Bus 1', { sends: [] });
            const loopingBus = bus('bus-3', 'Bus 3', { outputId: 'bus-1' });
            mockUseTracks.mockReturnValue({ tracks: [selectedBus, loopingBus] });
            render(<SendsEditor track={selectedBus} />);

            expect(screen.getByText('No available send destinations')).toBeInTheDocument();
            expect(
                screen.getByText('Existing buses would create a routing loop. Create a new bus to add a send.')
            ).toBeInTheDocument();
            expect(screen.queryByText(/No bus tracks yet/i)).not.toBeInTheDocument();
            expect(screen.queryByText(/No other bus tracks/i)).not.toBeInTheDocument();

            fireEvent.click(screen.getByRole('button', { name: /Create Bus/i }));
            expect(mockExecuteUserAppAction).toHaveBeenCalledWith({
                type: 'createBus',
                payload: { busId: expect.any(String), name: 'Bus 4' },
            });
        });

        it('names a new bus Bus 1 when the only existing bus has a custom name', () => {
            const renamedBus = bus('bus-1', 'Reverb', { sends: [] });
            mockUseTracks.mockReturnValue({ tracks: [renamedBus] });
            render(<SendsEditor track={renamedBus} />);

            expect(screen.getByText('No other bus tracks')).toBeInTheDocument();
            expect(screen.getByText('Create another bus to send signal from this bus.')).toBeInTheDocument();

            fireEvent.click(screen.getByRole('button', { name: /Create Bus/i }));
            expect(mockExecuteUserAppAction).toHaveBeenCalledWith({
                type: 'createBus',
                payload: { busId: expect.any(String), name: 'Bus 1' },
            });
        });

        it('shows the no-bus-tracks empty state when only a non-bus track is named Bus 1', () => {
            const audioTrack: Track = { ...mockTrack, id: 'track-1', name: 'Bus 1', kind: 'audio' };
            mockUseTracks.mockReturnValue({ tracks: [audioTrack] });
            render(<SendsEditor track={audioTrack} />);

            expect(screen.getByText('No bus tracks yet')).toBeInTheDocument();
            expect(screen.getByText('Create a bus to start sharing signal between tracks.')).toBeInTheDocument();

            fireEvent.click(screen.getByRole('button', { name: /Create Bus/i }));
            expect(mockExecuteUserAppAction).toHaveBeenCalledWith({
                type: 'createBus',
                payload: { busId: expect.any(String), name: 'Bus 1' },
            });
        });
    });
});
