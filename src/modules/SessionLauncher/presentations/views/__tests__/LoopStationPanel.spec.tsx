import { act, render, screen, fireEvent, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';
import { playheadPositionRef } from '#/modules/Transport/stores';

import { formatLoopProgress } from '../../helpers/loopStationProgress';
import { LoopStationPanel } from '../LoopStationPanel';

import type { LoopSlotState } from '../../../stores/loopStationStore';

type LoopSlotMock = {
    id: string;
    trackId: string;
    row: number;
    column: number;
    state: LoopSlotState;
    lengthBeats: number;
    overdubHistory?: 'undo' | 'redo' | 'pending';
    layers: Array<{ id: string; layerIndex: number; recordedAt: string }>;
    loopCount: number;
    volume: number;
    quantize: boolean;
};

const mocks = vi.hoisted(() => ({
    loopState: {
        slots: [] as LoopSlotMock[],
        sceneCount: 2,
        activeScene: 0,
        armed: false,
        syncToTransport: true,
        fixedLoopLengthBars: 0,
    },
    trackState: {
        tracks: [] as Array<{ id: string; name: string; color: string; kind: string; armed?: boolean }>,
    },
    committedSlots: [] as Array<{ id: string; trackId: string; row: number }>,
    arrangementState: {
        activeArrangementId: 'active',
        arrangements: [] as Array<{ id: string; tracks: { tracks: Array<{ id: string }> } }>,
    },
    transportState: { isPlaying: false, playheadPosition: 0, timeSignatureNumerator: 4, timeSignatureDenominator: 4 },
    executeUserAppAction: vi.fn().mockResolvedValue(undefined),
    stopAllSlots: vi.fn(),
    toggleArm: vi.fn(),
    toggleSync: vi.fn(),
    setFixedLoopLength: vi.fn((bars: number) => bars),
    createSlot: vi.fn().mockResolvedValue(undefined),
    triggerScene: vi.fn(),
    triggerSlot: vi.fn(),
    stopSlot: vi.fn(),
    undoLastLayer: vi.fn(),
    clearSlot: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('#/infra/store/useStore', () => ({
    useStore: (store: { __id?: string }, defaultValue: unknown) => {
        if (store.__id === 'loop') {
            return mocks.loopState;
        }
        if (store.__id === 'track') {
            return mocks.trackState;
        }
        if (store.__id === 'committed') {
            return { slots: mocks.committedSlots };
        }
        if (store.__id === 'arrangements') {
            return mocks.arrangementState;
        }
        if (store.__id === 'transport') {
            return mocks.transportState;
        }
        return defaultValue;
    },
}));

vi.mock('../../../stores/committedLoopStationStore', () => ({
    committedLoopStationStore: { __id: 'committed' },
}));

vi.mock('#/modules/Project/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Project/stores')>()),
    arrangementStore: { __id: 'arrangements' },
}));

vi.mock('../../../stores/loopStationStore', () => ({
    DEFAULT_OVERDUB_FEEDBACK: 100,
    loopStationStore: { __id: 'loop' },
}));

vi.mock('../../../useCases/loopStation/createSlotPlaybackProgressReader', () => ({
    createSlotPlaybackProgressReader: () => null,
}));

vi.mock('#/modules/Transport/stores', () => ({
    transportStore: { __id: 'transport' },
    playheadPositionRef: { current: 0 },
    readBarStartBeat: vi.fn(),
    readBarAtBeat: vi.fn(() => ({ bar: 1, opensBar: true })),
    captureTempoSourceOwnerValues: vi.fn(),
    normalizeTempoSourceClockContext: vi.fn(),
    normalizeTempoSourceOwnerContext: vi.fn(),
    readTempoSourceClockValue: vi.fn(),
    tempoAudioSourceCoverageMatches: vi.fn(),
    withoutDeferredTempoRecordingSources: vi.fn(),
}));

// Wrap (not replace) the real formatLoopProgress so the rest of the suite
// keeps exercising real rendering while the F10 regression test below can
// assert call counts. This is the one function that actually consumes the
// ticking playhead value — Button/cn call counts cannot discriminate this
// defect, because neither call site ever depended on the ticking value with
// or without the fix (the React Compiler memoizes them either way).
vi.mock('../../helpers/loopStationProgress', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../helpers/loopStationProgress')>();
    return { ...actual, formatLoopProgress: vi.fn(actual.formatLoopProgress) };
});

vi.mock('#/modules/Arrangement/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/stores')>()),
    trackStore: { __id: 'track' },
    defaultTrackState: { tracks: [], selectedTrackId: null },
}));

// The pad keys and the drawn sound have their own cases; these keep their graphs out of this one.
vi.mock('#/modules/CommandInterface/useCases', () => ({ describeLoopStationPadKey: () => null }));
vi.mock('../../hooks/useLoopSoundPath', () => ({ useLoopSoundPath: () => null }));
vi.mock('../../../useCases/loopStation/clearSlot', () => ({ clearSlot: mocks.clearSlot }));
vi.mock('../../../useCases/loopStation/createSlot', () => ({ createSlot: mocks.createSlot }));
vi.mock('../../../useCases/loopStation/setFixedLoopLength', () => ({
    MAX_FIXED_LOOP_BARS: 1024,
    setFixedLoopLength: mocks.setFixedLoopLength,
}));
vi.mock('../../../useCases/loopStation/stopAllSlots', () => ({ stopAllSlots: mocks.stopAllSlots }));
vi.mock('../../../useCases/loopStation/stopSlot', () => ({ stopSlot: mocks.stopSlot }));
vi.mock('../../../useCases/loopStation/toggleArm', () => ({ toggleArm: mocks.toggleArm }));
vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeUserAppAction: mocks.executeUserAppAction,
}));
vi.mock('../../../useCases/loopStation/toggleSync', () => ({ toggleSync: mocks.toggleSync }));
vi.mock('../../../useCases/loopStation/triggerScene', () => ({ triggerScene: mocks.triggerScene }));
vi.mock('../../../useCases/loopStation/triggerSlot', () => ({ triggerSlot: mocks.triggerSlot }));
vi.mock('../../../useCases/loopStation/undoLastLayer', () => ({ undoLastLayer: mocks.undoLastLayer }));
vi.mock('#/modules/Transport/useCases', () => ({
    defaultTransportState: {
        isPlaying: false,
        playheadPosition: 0,
        timeSignatureNumerator: 4,
        timeSignatureDenominator: 4,
    },
}));

function transportAt(isPlaying: boolean, playheadPosition: number) {
    return { isPlaying, playheadPosition, timeSignatureNumerator: 4, timeSignatureDenominator: 4 };
}

const renderPanel = () =>
    render(
        <TooltipProvider>
            <LoopStationPanel />
        </TooltipProvider>
    );

describe('LoopStationPanel', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.setFixedLoopLength.mockImplementation((bars: number) => bars);
        mocks.loopState = {
            slots: [],
            sceneCount: 2,
            activeScene: 0,
            armed: false,
            syncToTransport: true,
            fixedLoopLengthBars: 0,
        };
        mocks.trackState = { tracks: [] };
        mocks.committedSlots = [];
        mocks.arrangementState = { activeArrangementId: 'active', arrangements: [] };
        mocks.transportState = transportAt(false, 0);
    });

    it('waits for composition to finish before committing the loop length with Enter', () => {
        renderPanel();
        const input = screen.getByRole('spinbutton', { name: 'Fixed loop length in bars (0 = Auto)' });
        fireEvent.change(input, { target: { value: '8' } });
        fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
        expect(mocks.setFixedLoopLength).not.toHaveBeenCalled();
        expect(input).toHaveValue(8);

        fireEvent.keyDown(input, { key: 'Enter' });
        expect(mocks.setFixedLoopLength).toHaveBeenCalledExactlyOnceWith(8);
    });

    it.each([
        ['fractional', '2.5', 2.5],
        ['empty', '', Number.NaN],
        ['over-limit', '1025', 1025],
    ] as const)('keeps the stored length after blurring a %s draft', (_label, draft, committed) => {
        mocks.loopState.fixedLoopLengthBars = 12;
        mocks.setFixedLoopLength.mockReturnValue(12);
        renderPanel();
        const input = screen.getByRole('spinbutton', { name: 'Fixed loop length in bars (0 = Auto)' });
        expect(input).toHaveValue(12);

        fireEvent.change(input, { target: { value: draft } });
        fireEvent.blur(input);

        expect(mocks.setFixedLoopLength).toHaveBeenCalledExactlyOnceWith(committed);
        expect(input).toHaveValue(12);
    });

    it('should render without crashing', () => {
        const { container } = renderPanel();
        expect(container.firstChild).not.toBeNull();
    });

    it('should expose a region role', () => {
        renderPanel();
        expect(screen.getByRole('region', { name: /loop station/i })).toBeInTheDocument();
    });

    it('should show empty state when there are no tracks', () => {
        renderPanel();
        expect(screen.getByText('No tracks to loop')).toBeInTheDocument();
    });

    it('should render a grid when tracks exist', () => {
        mocks.trackState.tracks = [
            { id: 't1', name: 'Drums', color: '#ff0000', kind: 'audio' },
            { id: 't2', name: 'Bass', color: '#00ff00', kind: 'audio' },
        ];
        renderPanel();
        expect(screen.getByRole('grid', { name: /loop slots/i })).toBeInTheDocument();
        expect(screen.getByText('Drums')).toBeInTheDocument();
        expect(screen.getByText('Bass')).toBeInTheDocument();
    });

    it('discloses unsaved setup controls and empty slots in both empty and populated states', () => {
        const noticeText =
            'Sync, Arm keys, length, feedback, and empty slots are not saved with the project and reset on reload. ' +
            'Recorded loops are saved.';
        const view = renderPanel();

        const emptyRegion = screen.getByRole('region', { name: 'Loop station' });
        expect(within(emptyRegion).getByText('No tracks to loop')).toBeVisible();
        expect(within(emptyRegion).getByText(noticeText)).toBeVisible();

        mocks.trackState = {
            tracks: [{ id: 't1', name: 'Drums', color: '#808080', kind: 'audio', armed: true }],
        };
        mocks.loopState = {
            ...mocks.loopState,
            fixedLoopLengthBars: 8,
            syncToTransport: false,
            armed: true,
            slots: [
                {
                    id: 'slot-1',
                    trackId: 't1',
                    row: 0,
                    column: 0,
                    state: 'empty',
                    lengthBeats: 0,
                    layers: [],
                    loopCount: 0,
                    volume: 1,
                    quantize: true,
                },
            ],
        };
        view.rerender(
            <TooltipProvider>
                <LoopStationPanel />
            </TooltipProvider>
        );

        const populatedRegion = screen.getByRole('region', { name: 'Loop station' });
        expect(within(populatedRegion).getByRole('grid', { name: 'Loop slots' })).toBeVisible();
        expect(within(populatedRegion).getByText(noticeText)).toBeVisible();
    });

    it('pads the scrolled grid by the column heads’ height, so a sticky head covers no focused key', () => {
        mocks.trackState.tracks = [{ id: 't1', name: 'Drums', color: '#808080', kind: 'audio' }];
        renderPanel();
        const grid = screen.getByRole('grid', { name: 'Loop slots' });

        expect(within(grid).getByTitle('Drums')).toHaveClass('sticky', 'h-[23px]');
        expect(grid.parentElement).toHaveClass('overflow-auto', 'scroll-pt-[23px]');
    });

    const columnNames = () =>
        within(screen.getByRole('grid', { name: 'Loop slots' }))
            .getAllByTitle(/./)
            .map((head) => head.getAttribute('title'));

    function loopSlot(id: string, trackId: string, state: LoopSlotState, layerCount: number): LoopSlotMock {
        return {
            id,
            trackId,
            row: 0,
            column: 0,
            state,
            lengthBeats: layerCount > 0 ? 4 : 0,
            layers: Array.from({ length: layerCount }, (_, layerIndex) => ({
                id: `${id}-layer-${layerIndex}`,
                layerIndex,
                recordedAt: '',
            })),
            loopCount: 0,
            volume: 1,
            quantize: true,
        };
    }

    it('gives a column to each audio track, then to any other track holding a loop', () => {
        mocks.trackState.tracks = [
            { id: 'keys', name: 'Keys', color: '#808080', kind: 'midi' },
            { id: 'bus', name: 'Bus', color: '#808080', kind: 'bus' },
            { id: 't1', name: 'Drums', color: '#808080', kind: 'audio' },
            { id: 't2', name: 'Vocals', color: '#808080', kind: 'audio' },
        ];
        mocks.loopState.slots = [loopSlot('keys-slot', 'keys', 'stopped', 1), loopSlot('bus-slot', 'bus', 'empty', 0)];
        renderPanel();

        expect(columnNames()).toEqual(['Drums', 'Vocals', 'Keys']);
        fireEvent.click(screen.getByRole('button', { name: 'Play slot 1 on Keys' }));
        expect(mocks.triggerSlot).toHaveBeenCalledExactlyOnceWith('keys-slot');
    });

    it('offers New slot in the empty rows of an audio column and nothing in those of any other', () => {
        mocks.trackState.tracks = [
            { id: 'keys', name: 'Keys', color: '#808080', kind: 'midi' },
            { id: 't1', name: 'Drums', color: '#808080', kind: 'audio' },
        ];
        mocks.loopState.slots = [loopSlot('keys-slot', 'keys', 'stopped', 1)];
        renderPanel();

        expect(screen.getByRole('button', { name: 'New slot, row 2 on Drums' })).toBeInTheDocument();
        expect(screen.getByRole('group', { name: 'Slot 2 on Keys' })).toBeEmptyDOMElement();
    });

    it('disables Record on an empty slot in a non-audio track column with the non-audio reason', () => {
        mocks.trackState.tracks = [{ id: 'keys', name: 'Keys', color: '#808080', kind: 'midi' }];
        mocks.loopState.slots = [
            loopSlot('keys-recorded', 'keys', 'stopped', 1),
            { ...loopSlot('keys-empty', 'keys', 'empty', 0), row: 1 },
        ];
        renderPanel();

        const recordKey = screen.getByRole('button', { name: 'Record or overdub slot 2 on Keys' });
        expect(recordKey).toBeDisabled();
        expect(screen.getByText('Loops record from audio tracks')).toBeInTheDocument();
        fireEvent.click(recordKey);
        expect(mocks.executeUserAppAction).not.toHaveBeenCalled();
    });

    it('drops a non-audio column when its last loop goes, leaving the audio columns in place', () => {
        mocks.trackState.tracks = [
            { id: 'keys', name: 'Keys', color: '#808080', kind: 'midi' },
            { id: 't1', name: 'Drums', color: '#808080', kind: 'audio' },
            { id: 't2', name: 'Vocals', color: '#808080', kind: 'audio' },
        ];
        mocks.loopState.slots = [loopSlot('keys-slot', 'keys', 'stopped', 1)];
        const view = renderPanel();
        expect(columnNames()).toEqual(['Drums', 'Vocals', 'Keys']);

        mocks.loopState = { ...mocks.loopState, slots: [loopSlot('keys-slot', 'keys', 'empty', 0)] };
        view.rerender(
            <TooltipProvider>
                <LoopStationPanel />
            </TooltipProvider>
        );

        expect(columnNames()).toEqual(['Drums', 'Vocals']);
    });

    // Clears the only loop of a non-audio track through its menu, then lets the store drop it.
    function clearKeysColumn(detail: number) {
        vi.useFakeTimers();
        mocks.loopState.slots = [loopSlot('keys-slot', 'keys', 'stopped', 1)];
        const view = renderPanel();
        fireEvent.click(screen.getByRole('button', { name: 'More actions for slot 1 on Keys' }), { detail });
        fireEvent.click(screen.getByRole('button', { name: 'Clear loop, slot 1 on Keys' }), { detail });
        act(() => {
            vi.runAllTimers();
        });
        expect(screen.getByRole('group', { name: 'Slot 1 on Keys' })).toHaveFocus();

        mocks.loopState = { ...mocks.loopState, slots: [] };
        view.rerender(
            <TooltipProvider>
                <LoopStationPanel />
            </TooltipProvider>
        );
        vi.useRealTimers();
    }

    it.each([
        ['pointer', 1],
        ['keyboard', 0],
    ])('hands focus from a column a %s Clear takes away to the neighbouring cell', (_press, detail) => {
        mocks.trackState.tracks = [
            { id: 't1', name: 'Drums', color: '#808080', kind: 'audio' },
            { id: 't2', name: 'Vocals', color: '#808080', kind: 'audio' },
            { id: 'keys', name: 'Keys', color: '#808080', kind: 'midi' },
        ];

        clearKeysColumn(detail);

        expect(columnNames()).toEqual(['Drums', 'Vocals']);
        expect(screen.getByRole('group', { name: 'Slot 1 on Vocals' })).toHaveFocus();
    });

    it.each([
        ['pointer', 1],
        ['keyboard', 0],
    ])('hands focus to the empty state when a %s Clear takes the last column', (_press, detail) => {
        mocks.trackState.tracks = [{ id: 'keys', name: 'Keys', color: '#808080', kind: 'midi' }];

        clearKeysColumn(detail);

        expect(screen.getByRole('group', { name: 'No tracks to loop' })).toHaveFocus();
    });

    it('hands focus to the neighbouring cell when a column goes while its menu has focus', () => {
        vi.useFakeTimers();
        mocks.trackState.tracks = [
            { id: 't1', name: 'Drums', color: '#808080', kind: 'audio' },
            { id: 'keys', name: 'Keys', color: '#808080', kind: 'midi' },
        ];
        mocks.loopState.slots = [loopSlot('keys-slot', 'keys', 'stopped', 1)];
        const view = renderPanel();
        fireEvent.click(screen.getByRole('button', { name: 'More actions for slot 1 on Keys' }));
        expect(screen.getByRole('dialog').contains(document.activeElement)).toBe(true);

        mocks.loopState = { ...mocks.loopState, slots: [] };
        view.rerender(
            <TooltipProvider>
                <LoopStationPanel />
            </TooltipProvider>
        );
        act(() => {
            vi.runAllTimers();
        });
        vi.useRealTimers();

        expect(screen.getByRole('group', { name: 'Slot 1 on Drums' })).toHaveFocus();
    });

    it('shows no Auto over a stored length while its draft is emptied', () => {
        mocks.loopState.fixedLoopLengthBars = 12;
        renderPanel();
        const input = screen.getByRole('spinbutton', { name: 'Fixed loop length in bars (0 = Auto)' });

        fireEvent.change(input, { target: { value: '' } });

        expect(input).not.toHaveAttribute('placeholder');
    });

    it('leaves focus alone when a column goes while something outside it has focus', () => {
        mocks.trackState.tracks = [
            { id: 't1', name: 'Drums', color: '#808080', kind: 'audio' },
            { id: 'keys', name: 'Keys', color: '#808080', kind: 'midi' },
        ];
        mocks.loopState.slots = [loopSlot('keys-slot', 'keys', 'stopped', 1)];
        const view = renderPanel();
        const sync = screen.getByRole('button', { name: 'Sync to transport' });
        act(() => sync.focus());

        mocks.loopState = { ...mocks.loopState, slots: [] };
        view.rerender(
            <TooltipProvider>
                <LoopStationPanel />
            </TooltipProvider>
        );

        expect(columnNames()).toEqual(['Drums']);
        expect(sync).toHaveFocus();
    });

    it('words a stopped loop’s length in bars of the time signature', () => {
        mocks.trackState.tracks = [{ id: 't1', name: 'Drums', color: '#808080', kind: 'audio' }];
        mocks.loopState.slots = [{ ...loopSlot('slot-1', 't1', 'stopped', 1), lengthBeats: 6 }];
        mocks.transportState = {
            isPlaying: false,
            playheadPosition: 0,
            timeSignatureNumerator: 6,
            timeSignatureDenominator: 8,
        };
        renderPanel();

        expect(screen.getByText('2 bars')).toBeInTheDocument();
    });

    it('follows the stored length when it changes underneath the field', () => {
        const view = renderPanel();
        const input = screen.getByRole('spinbutton', { name: 'Fixed loop length in bars (0 = Auto)' });
        fireEvent.change(input, { target: { value: '3' } });

        mocks.loopState = { ...mocks.loopState, fixedLoopLengthBars: 4 };
        view.rerender(
            <TooltipProvider>
                <LoopStationPanel />
            </TooltipProvider>
        );

        expect(input).toHaveValue(4);
    });

    it('shows Auto for no fixed length and still stores a typed 0', () => {
        renderPanel();
        const input = screen.getByRole('spinbutton', { name: 'Fixed loop length in bars (0 = Auto)' });
        expect(input).toHaveValue(null);
        expect(input).toHaveAttribute('placeholder', 'Auto');

        fireEvent.change(input, { target: { value: '0' } });
        fireEvent.blur(input);

        expect(mocks.setFixedLoopLength).toHaveBeenCalledExactlyOnceWith(0);
        expect(input).toHaveValue(null);
    });

    // A browser keeps text such as a lone minus on screen while the field reads as blank. jsdom cannot hold
    // that text, so this watches for the write that clears it.
    it.each([
        ['Enter', (field: HTMLElement) => fireEvent.keyDown(field, { key: 'Enter' })],
        ['blur', (field: HTMLElement) => fireEvent.blur(field)],
    ])('rewrites a blank-reading field with no stored length on %s', (_gesture, commit) => {
        mocks.setFixedLoopLength.mockReturnValue(0);
        renderPanel();
        const input = screen.getByRole<HTMLInputElement>('spinbutton', {
            name: 'Fixed loop length in bars (0 = Auto)',
        });
        const write = vi.spyOn(input, 'value', 'set');

        commit(input);

        expect(mocks.setFixedLoopLength).toHaveBeenCalledExactlyOnceWith(Number.NaN);
        expect(write).toHaveBeenCalledExactlyOnceWith('');
    });

    it('should not offer the master or folder rows as loop columns', () => {
        mocks.trackState.tracks = [
            { id: 'master', name: 'Master', color: '#808080', kind: 'master' },
            { id: 'folder-1', name: 'Drums Folder', color: '#808080', kind: 'folder' },
            { id: 't1', name: 'Drums', color: '#ff0000', kind: 'audio' },
        ];
        renderPanel();
        expect(screen.getByText('Drums')).toBeInTheDocument();
        expect(screen.queryByText('Master')).not.toBeInTheDocument();
        expect(screen.queryByText('Drums Folder')).not.toBeInTheDocument();
    });

    it('shows committed orphan pads even without launchable tracks, without editing controls', () => {
        mocks.committedSlots = [
            { id: 'orphan-a', trackId: 'missing-a', row: 0 },
            { id: 'orphan-b', trackId: 'missing-b', row: 0 },
        ];
        mocks.loopState.slots = [
            {
                id: 'runtime-empty',
                trackId: 'runtime-only',
                row: 1,
                column: 0,
                state: 'empty',
                lengthBeats: 0,
                layers: [],
                loopCount: 0,
                volume: 1,
                quantize: true,
            },
        ];
        renderPanel();

        const missing = screen.getByRole('region', { name: 'Loops with missing tracks' });
        expect(missing).toHaveTextContent('cannot play because their tracks are missing');
        expect(missing).toHaveTextContent('Slot 1 · Track missing-a');
        expect(missing).toHaveTextContent('Slot 1 · Track missing-b');
        expect(missing).not.toHaveTextContent('runtime-only');
        expect(missing.querySelectorAll('button, input')).toHaveLength(0);
        expect(screen.getByText('No tracks to loop')).toBeInTheDocument();
    });

    it('keeps active and inactive-arrangement pads out of the orphan list', () => {
        mocks.trackState.tracks = [{ id: 'live', name: 'Drums', color: '#808080', kind: 'audio' }];
        mocks.arrangementState.arrangements = [
            { id: 'active', tracks: { tracks: [{ id: 'stale' }] } },
            { id: 'inactive', tracks: { tracks: [{ id: 'held' }] } },
        ];
        mocks.committedSlots = [
            { id: 'live-pad', trackId: 'live', row: 0 },
            { id: 'held-pad', trackId: 'held', row: 1 },
            { id: 'stale-pad', trackId: 'stale', row: 2 },
        ];
        mocks.loopState.slots = [
            {
                id: 'live-pad',
                trackId: 'live',
                row: 0,
                column: 0,
                state: 'stopped',
                lengthBeats: 4,
                layers: [{ id: 'layer', layerIndex: 0, recordedAt: '' }],
                loopCount: 0,
                volume: 1,
                quantize: true,
            },
        ];
        renderPanel();

        const missing = screen.getByRole('region', { name: 'Loops with missing tracks' });
        expect(missing).toHaveTextContent('Slot 3 · Track stale');
        expect(missing).not.toHaveTextContent('Track held');
        expect(missing).not.toHaveTextContent('Track live');
        expect(screen.getByRole('button', { name: 'Play slot 1 on Drums' })).toBeEnabled();
    });

    it('should show the empty state when only the master row exists', () => {
        mocks.trackState.tracks = [{ id: 'master', name: 'Master', color: '#808080', kind: 'master' }];
        renderPanel();
        expect(screen.getByText('No tracks to loop')).toBeInTheDocument();
    });

    function renderHistorySlot(direction: 'undo' | 'redo' | 'pending'): void {
        mocks.trackState.tracks = [{ id: 't1', name: 'Drums', color: '#808080', kind: 'audio', armed: true }];
        mocks.loopState.slots = [
            {
                id: 'slot-1',
                trackId: 't1',
                row: 0,
                column: 0,
                state: 'playing',
                lengthBeats: 4,
                layers: [{ id: 'base', layerIndex: 0, recordedAt: '' }],
                loopCount: 0,
                volume: 1,
                quantize: true,
                overdubHistory: direction,
            },
        ];
        renderPanel();
    }

    const openMore = (trackName: string) => {
        fireEvent.click(screen.getByRole('button', { name: `More actions for slot 1 on ${trackName}` }));
    };

    it('dispatches the available undo history action and keeps Redo disabled', () => {
        renderHistorySlot('undo');
        openMore('Drums');
        expect(screen.getByRole('button', { name: 'Redo last layer on slot 1 for Drums' })).toBeDisabled();

        fireEvent.click(screen.getByRole('button', { name: 'Undo last layer on slot 1 for Drums' }));

        expect(mocks.executeUserAppAction).toHaveBeenCalledExactlyOnceWith(
            { type: 'toggleLoopRecord', payload: { slotId: 'slot-1', direction: 'undo' } },
            { skipMacroRecording: true }
        );
    });

    it('dispatches the available redo history action and offers no Undo', () => {
        renderHistorySlot('redo');
        expect(screen.queryByRole('button', { name: 'Undo last layer on slot 1 for Drums' })).not.toBeInTheDocument();
        openMore('Drums');

        fireEvent.click(screen.getByRole('button', { name: 'Redo last layer on slot 1 for Drums' }));

        expect(mocks.executeUserAppAction).toHaveBeenCalledExactlyOnceWith(
            { type: 'toggleLoopRecord', payload: { slotId: 'slot-1', direction: 'redo' } },
            { skipMacroRecording: true }
        );
    });

    it('offers neither history action while a take is pending', () => {
        renderHistorySlot('pending');
        openMore('Drums');
        expect(screen.queryByRole('button', { name: 'Undo last layer on slot 1 for Drums' })).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Redo last layer on slot 1 for Drums' })).toBeDisabled();
    });

    it('excludes ordinary first-pass Undo from macro recording', () => {
        renderRecordingSlot({
            state: 'ready',
            lengthBeats: 4,
            layers: [{ id: 'base', layerIndex: 0, recordedAt: '' }],
        });
        fireEvent.click(screen.getByRole('button', { name: 'Undo last layer on slot 1 for Drums' }));
        expect(mocks.executeUserAppAction).toHaveBeenCalledExactlyOnceWith(
            { type: 'toggleLoopRecord', payload: { slotId: 'slot-1', direction: 'undo' } },
            { skipMacroRecording: true }
        );
    });

    it('announces whether Sync and Arm are on', () => {
        renderPanel();
        expect(screen.getByRole('button', { name: 'Sync to transport' })).toHaveAttribute('aria-pressed', 'true');
        expect(screen.getByRole('button', { name: 'Arm keys' })).toHaveAttribute('aria-pressed', 'false');
    });

    it('announces Sync off and Arm on', () => {
        mocks.loopState.armed = true;
        mocks.loopState.syncToTransport = false;
        renderPanel();
        expect(screen.getByRole('toolbar', { name: 'Loop Station' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Sync to transport' })).toHaveAttribute('aria-pressed', 'false');
        expect(screen.getByRole('button', { name: 'Arm keys' })).toHaveAttribute('aria-pressed', 'true');
    });

    it('dispatches Record only for an armed audio track', () => {
        mocks.trackState.tracks = [{ id: 't1', name: 'Drums', color: '#808080', kind: 'audio', armed: false }];
        mocks.loopState.slots = [
            {
                id: 'slot-1',
                trackId: 't1',
                row: 0,
                column: 0,
                state: 'empty',
                lengthBeats: 0,
                layers: [],
                loopCount: 0,
                volume: 1,
                quantize: true,
            },
        ];
        const unarmed = renderPanel();
        const disabledKey = screen.getByRole('button', { name: 'Record or overdub slot 1 on Drums' });
        expect(disabledKey).toBeDisabled();
        fireEvent.click(disabledKey);
        expect(mocks.executeUserAppAction).not.toHaveBeenCalled();
        unarmed.unmount();

        mocks.trackState.tracks = [{ id: 't1', name: 'Drums', color: '#808080', kind: 'audio', armed: true }];
        renderPanel();
        fireEvent.click(screen.getByRole('button', { name: 'Record or overdub slot 1 on Drums' }));
        expect(mocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'toggleLoopRecord',
            payload: { slotId: 'slot-1' },
        });
    });

    function renderRecordingSlot(slot: Pick<LoopSlotMock, 'state' | 'lengthBeats' | 'layers'>): void {
        mocks.trackState.tracks = [{ id: 't1', name: 'Drums', color: '#808080', kind: 'audio', armed: true }];
        mocks.loopState.slots = [
            {
                id: 'slot-1',
                trackId: 't1',
                row: 0,
                column: 0,
                loopCount: 0,
                volume: 1,
                quantize: true,
                ...slot,
            },
        ];
        renderPanel();
    }

    it.each([
        { state: 'queuedRecord', status: 'Record queued', label: 'Record or overdub slot 1 on Drums' },
        { state: 'queuedFinish', status: 'Finish queued', label: 'Finish slot 1 on Drums' },
    ] as const)('announces $status, disables the record key and offers Stop, not Play', ({ state, status, label }) => {
        renderRecordingSlot({ state, lengthBeats: 0, layers: [] });
        expect(screen.getByRole('status')).toHaveTextContent(status);
        expect(screen.getByRole('button', { name: label })).toBeDisabled();
        expect(screen.queryByRole('button', { name: 'Play slot 1 on Drums' })).not.toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Stop slot 1 on Drums' }));
        expect(mocks.stopSlot).toHaveBeenCalledExactlyOnceWith('slot-1');
    });

    it.each([
        { state: 'recording', label: 'Finish slot 1 on Drums', dot: 'filled' },
        { state: 'queuedRecord', label: 'Record or overdub slot 1 on Drums', dot: 'ring' },
    ] as const)('fills the record dot only on Finish ($state)', ({ state, label, dot }) => {
        renderRecordingSlot({ state, lengthBeats: 0, layers: [] });
        const key = screen.getByRole('button', { name: label });
        expect(key.querySelector('[data-record-dot]')).toHaveAttribute('data-record-dot', dot);
        expect(key).not.toHaveAttribute('aria-pressed');
    });

    it('announces recording and dispatches Finish for the slot', () => {
        renderRecordingSlot({ state: 'recording', lengthBeats: 0, layers: [] });
        expect(screen.getByRole('status')).toHaveTextContent('Recording');
        expect(screen.queryByRole('button', { name: 'Play slot 1 on Drums' })).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Stop slot 1 on Drums' })).toBeEnabled();
        fireEvent.click(screen.getByRole('button', { name: 'Finish slot 1 on Drums' }));
        expect(mocks.executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'toggleLoopRecord',
            payload: { slotId: 'slot-1' },
        });
    });

    it('announces Ready and enables Play for the completed first pass', () => {
        renderRecordingSlot({
            state: 'ready',
            lengthBeats: 3,
            layers: [{ id: 'layer-1', layerIndex: 0, recordedAt: '' }],
        });
        expect(screen.getByRole('status')).toHaveTextContent('Ready');
        expect(screen.getByRole('button', { name: 'Play slot 1 on Drums' })).toBeEnabled();
        expect(screen.getByRole('button', { name: 'Record or overdub slot 1 on Drums' })).toBeDisabled();
    });

    it('plays only the clicked slot, leaving the other columns alone', () => {
        mocks.trackState.tracks = [{ id: 't1', name: 'Drums', color: '#808080', kind: 'audio' }];
        mocks.loopState.slots = [
            {
                id: 'slot-1',
                trackId: 't1',
                row: 0,
                column: 0,
                state: 'stopped',
                lengthBeats: 4,
                layers: [{ id: 'layer-1', layerIndex: 0, recordedAt: '' }],
                loopCount: 0,
                volume: 1,
                quantize: true,
            },
        ];
        renderPanel();

        fireEvent.click(screen.getByRole('button', { name: 'Play slot 1 on Drums' }));

        expect(mocks.triggerSlot).toHaveBeenCalledWith('slot-1');
        expect(mocks.triggerScene).not.toHaveBeenCalled();
    });

    it('labels slot action buttons with the track name across multiple tracks (#8454)', () => {
        mocks.trackState.tracks = [
            { id: 't1', name: 'Drums', color: '#808080', kind: 'audio', armed: true },
            { id: 't2', name: 'Bass', color: '#808080', kind: 'audio', armed: true },
        ];
        const emptyRender = renderPanel();

        expect(screen.getByRole('button', { name: 'New slot, row 1 on Drums' })).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'New slot, row 1 on Bass' }));
        expect(mocks.createSlot).toHaveBeenCalledExactlyOnceWith('t2', 0, 0);
        emptyRender.unmount();

        mocks.loopState.slots = [
            {
                id: 'slot-drums',
                trackId: 't1',
                row: 0,
                column: 0,
                state: 'playing',
                lengthBeats: 4,
                layers: [{ id: 'layer-1', layerIndex: 0, recordedAt: '' }],
                loopCount: 0,
                volume: 1,
                quantize: true,
            },
            {
                id: 'slot-bass',
                trackId: 't2',
                row: 0,
                column: 0,
                state: 'stopped',
                lengthBeats: 4,
                layers: [{ id: 'layer-2', layerIndex: 0, recordedAt: '' }],
                loopCount: 0,
                volume: 1,
                quantize: true,
            },
        ];
        renderPanel();

        expect(screen.getByRole('button', { name: 'Stop slot 1 on Drums' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Play slot 1 on Bass' })).toBeInTheDocument();
        for (const trackName of ['Drums', 'Bass']) {
            expect(screen.getByRole('group', { name: `Slot 1 on ${trackName}` })).toBeInTheDocument();
            expect(
                screen.getByRole('button', { name: `Record or overdub slot 1 on ${trackName}` })
            ).toBeInTheDocument();
            expect(
                screen.getByRole('button', { name: `Undo last layer on slot 1 for ${trackName}` })
            ).toBeInTheDocument();
            expect(screen.getByRole('button', { name: `More actions for slot 1 on ${trackName}` })).toBeInTheDocument();
        }
        openMore('Bass');
        expect(screen.getByRole('button', { name: 'Redo last layer on slot 1 for Bass' })).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Clear loop, slot 1 on Bass' }));
        expect(mocks.clearSlot).toHaveBeenCalledExactlyOnceWith('slot-bass');
    });

    it('should clear all slots via stop-all', () => {
        mocks.trackState.tracks = [{ id: 't1', name: 'Drums', color: '#808080', kind: 'audio' }];
        renderPanel();
        fireEvent.click(screen.getByRole('button', { name: /stop all loops/i }));
        expect(mocks.stopAllSlots).toHaveBeenCalled();
    });

    it('should announce the sync indicator with aria-live', () => {
        mocks.trackState.tracks = [{ id: 't1', name: 'Drums', color: '#808080', kind: 'audio' }];
        renderPanel();
        const readout = screen.getByText('1.1').closest('[aria-live]');
        expect(readout).toHaveAttribute('aria-live', 'polite');
        expect(readout).toHaveTextContent('Bar 1.1');
    });

    describe('per-frame ticking isolation (F10)', () => {
        // Regression: LoopStationSlotCell used to receive the ticking
        // playhead position as a prop (`positionBeats`), which made every
        // occupied cell's element depend on a value that changes every
        // animation frame — invalidating that reactive scope and re-invoking
        // the whole cell body once per frame, for every occupied cell,
        // active or not. `formatLoopProgress` is the one function that
        // actually consumes the ticking value: pre-fix it fires once per
        // occupied cell per frame regardless of that cell's own state;
        // post-fix it fires once per *active* slot per frame (via the
        // isolated leaf's own rAF effect), plus once per cell on a discrete
        // playhead change. A grid with several occupied slots and exactly
        // one active one tells these apart — Button/cn call counts cannot,
        // because neither call site ever depended on the ticking value
        // either way.
        let rafCallbacks: FrameRequestCallback[];

        beforeEach(() => {
            rafCallbacks = [];
            vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb: FrameRequestCallback) => {
                rafCallbacks.push(cb);
                return rafCallbacks.length;
            });
            vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
        });

        afterEach(() => {
            vi.restoreAllMocks();
        });

        const tick = (): void => {
            const pending = rafCallbacks;
            rafCallbacks = [];
            act(() => {
                for (const cb of pending) {
                    cb(performance.now());
                }
            });
        };

        it('bounds formatLoopProgress growth to the active slot count, not the occupied cell count', () => {
            mocks.trackState.tracks = [{ id: 't1', name: 'Drums', color: '#808080', kind: 'audio' }];
            mocks.loopState.slots = [
                {
                    id: 'slot-active',
                    trackId: 't1',
                    row: 0,
                    column: 0,
                    state: 'playing',
                    lengthBeats: 4,
                    layers: [{ id: 'layer-1', layerIndex: 0, recordedAt: '' }],
                    loopCount: 0,
                    volume: 1,
                    quantize: true,
                },
                {
                    id: 'slot-stopped',
                    trackId: 't1',
                    row: 1,
                    column: 0,
                    state: 'stopped',
                    lengthBeats: 4,
                    layers: [{ id: 'layer-2', layerIndex: 0, recordedAt: '' }],
                    loopCount: 0,
                    volume: 1,
                    quantize: true,
                },
                {
                    id: 'slot-empty',
                    trackId: 't1',
                    row: 2,
                    column: 0,
                    state: 'empty',
                    lengthBeats: 0,
                    layers: [],
                    loopCount: 0,
                    volume: 1,
                    quantize: true,
                },
            ];
            playheadPositionRef.current = 0;

            renderPanel();

            // Three occupied cells (rows 0-2), one of them ('slot-active')
            // actually playing. Only that one has a ticking readout: the
            // stopped cell words its loop's length and the empty one nothing.
            const activeProgress = screen.getByTestId('loop-slot-progress');
            expect(screen.getByRole('group', { name: 'Slot 2 on Drums' })).toHaveTextContent('1 bar');
            const activeTextAtMount = activeProgress.textContent;
            const callsAtMount = vi.mocked(formatLoopProgress).mock.calls.length;

            const frameCount = 5;
            for (let i = 1; i <= frameCount; i += 1) {
                playheadPositionRef.current = i * 0.5;
                tick();
            }

            const callsAfterTicks = vi.mocked(formatLoopProgress).mock.calls.length;

            // Only the active slot's isolated readout re-invokes
            // formatLoopProgress on each of the 5 ticks (its own rAF loop).
            expect(callsAfterTicks - callsAtMount).toBe(frameCount);

            // Functional correctness: the active cell's displayed text
            // actually changed; the stopped cell's did not.
            expect(activeProgress.textContent).not.toBe(activeTextAtMount);
            expect(screen.getByRole('group', { name: 'Slot 2 on Drums' })).toHaveTextContent('1 bar');
            expect(screen.getAllByTestId('loop-slot-progress')).toHaveLength(1);
        });
    });

    describe('header bar display sync (#8821)', () => {
        let rafCallbacks: Map<number, FrameRequestCallback>;
        let nextRafId: number;
        let cancelSpy: ReturnType<typeof vi.spyOn>;
        let rafSpy: ReturnType<typeof vi.spyOn>;

        const renderHeaderPanel = () => renderPanel();
        const headerReadout = () => screen.getByText('Bar').closest('[aria-live="polite"]');
        const panelElement = () => (
            <TooltipProvider>
                <LoopStationPanel />
            </TooltipProvider>
        );

        beforeEach(() => {
            rafCallbacks = new Map();
            nextRafId = 1;
            playheadPositionRef.current = 0;
            rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb: FrameRequestCallback) => {
                const id = nextRafId++;
                rafCallbacks.set(id, cb);
                return id;
            });
            cancelSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id: number) => {
                rafCallbacks.delete(id);
            });
        });

        afterEach(() => {
            playheadPositionRef.current = 0;
            vi.restoreAllMocks();
        });

        const tick = (): void => {
            const pending = [...rafCallbacks.values()];
            rafCallbacks.clear();
            act(() => {
                for (const cb of pending) {
                    cb(performance.now());
                }
            });
        };

        it('tracks live playhead while transport is playing with sync enabled and no slots', () => {
            mocks.loopState.syncToTransport = true;
            mocks.loopState.slots = [];
            mocks.transportState = transportAt(true, 0);
            playheadPositionRef.current = 0;

            renderHeaderPanel();
            const header = headerReadout();
            expect(header).toHaveTextContent('Bar 1.1');

            playheadPositionRef.current = 6;
            tick();
            expect(header).toHaveTextContent('Bar 2.3');

            playheadPositionRef.current = 32;
            tick();
            expect(header).toHaveTextContent('Bar 9.1');
            expect(mocks.transportState.playheadPosition).toBe(0);
        });

        it('ticks the header while armed with idle slots without calling formatLoopProgress on ticks', () => {
            mocks.trackState.tracks = [{ id: 't1', name: 'Drums', color: '#808080', kind: 'audio', armed: true }];
            mocks.loopState = {
                ...mocks.loopState,
                armed: true,
                syncToTransport: true,
                slots: [
                    {
                        id: 'slot-empty',
                        trackId: 't1',
                        row: 0,
                        column: 0,
                        state: 'empty',
                        lengthBeats: 0,
                        layers: [],
                        loopCount: 0,
                        volume: 1,
                        quantize: true,
                    },
                    {
                        id: 'slot-stopped',
                        trackId: 't1',
                        row: 1,
                        column: 0,
                        state: 'stopped',
                        lengthBeats: 4,
                        layers: [{ id: 'layer-1', layerIndex: 0, recordedAt: '' }],
                        loopCount: 0,
                        volume: 1,
                        quantize: true,
                    },
                ],
            };
            mocks.transportState = transportAt(true, 0);
            playheadPositionRef.current = 0;

            renderHeaderPanel();
            const header = headerReadout();
            expect(header).toHaveTextContent('Bar 1.1');
            const callsAtMount = vi.mocked(formatLoopProgress).mock.calls.length;

            playheadPositionRef.current = 6;
            tick();
            playheadPositionRef.current = 12;
            tick();

            expect(header).toHaveTextContent('Bar 4.1');
            expect(vi.mocked(formatLoopProgress).mock.calls.length).toBe(callsAtMount);
            expect(screen.queryByTestId('loop-slot-progress')).not.toBeInTheDocument();
            expect(screen.getByRole('group', { name: 'Slot 2 on Drums' })).toHaveTextContent('1 bar');
        });

        it('cancels rAF and snaps to discrete playhead on pause', () => {
            mocks.loopState.syncToTransport = true;
            mocks.loopState.slots = [];
            mocks.transportState = transportAt(true, 0);
            playheadPositionRef.current = 0;

            const { rerender } = renderHeaderPanel();
            const header = headerReadout();
            expect(header).toHaveTextContent('Bar 1.1');
            expect(rafSpy).toHaveBeenCalledTimes(1);

            playheadPositionRef.current = 6;
            tick();
            expect(header).toHaveTextContent('Bar 2.3');

            const rafCallsBeforePause = rafSpy.mock.calls.length;
            mocks.transportState = transportAt(false, 5.142);
            rerender(panelElement());

            expect(cancelSpy).toHaveBeenCalled();
            expect(header).toHaveTextContent('Bar 2.2');
            expect(rafSpy).toHaveBeenCalledTimes(rafCallsBeforePause);

            playheadPositionRef.current = 32;
            tick();
            expect(header).toHaveTextContent('Bar 2.2');
            expect(rafSpy).toHaveBeenCalledTimes(rafCallsBeforePause);
        });

        it('shows Free and does not schedule rAF when sync is off', () => {
            mocks.loopState.syncToTransport = false;
            mocks.loopState.slots = [];
            mocks.transportState = transportAt(true, 0);
            playheadPositionRef.current = 12;

            renderHeaderPanel();
            expect(screen.getByText('Free')).toBeInTheDocument();
            expect(rafSpy).not.toHaveBeenCalled();
        });

        it('immediately shows live playhead and resumes ticking when sync is re-enabled mid-playback', () => {
            mocks.loopState.syncToTransport = false;
            mocks.loopState.slots = [];
            mocks.transportState = transportAt(true, 0);
            playheadPositionRef.current = 32;

            const { rerender } = renderHeaderPanel();
            expect(screen.getByText('Free')).toBeInTheDocument();
            expect(rafSpy).not.toHaveBeenCalled();

            mocks.loopState = { ...mocks.loopState, syncToTransport: true };
            rerender(panelElement());

            expect(headerReadout()).toHaveTextContent('Bar 9.1');
            expect(rafSpy).toHaveBeenCalled();
        });

        it('reformats the header when timeSignatureNumerator changes while playing', () => {
            mocks.loopState.syncToTransport = true;
            mocks.loopState.slots = [];
            mocks.transportState = transportAt(true, 0);
            playheadPositionRef.current = 6;

            const { rerender } = renderHeaderPanel();
            expect(headerReadout()).toHaveTextContent('Bar 2.3');

            mocks.transportState = { ...mocks.transportState, timeSignatureNumerator: 3 };
            rerender(panelElement());

            expect(headerReadout()).toHaveTextContent('Bar 3.1');

            playheadPositionRef.current = 9;
            tick();
            expect(headerReadout()).toHaveTextContent('Bar 4.1');
        });

        it('pins the header to discrete playhead on pause even while a slot is still playing', () => {
            mocks.trackState.tracks = [{ id: 't1', name: 'Drums', color: '#808080', kind: 'audio', armed: true }];
            mocks.loopState = {
                ...mocks.loopState,
                syncToTransport: true,
                slots: [
                    {
                        id: 'slot-playing',
                        trackId: 't1',
                        row: 0,
                        column: 0,
                        state: 'playing',
                        lengthBeats: 4,
                        layers: [{ id: 'layer-1', layerIndex: 0, recordedAt: '' }],
                        loopCount: 0,
                        volume: 1,
                        quantize: true,
                    },
                ],
            };
            mocks.transportState = transportAt(true, 0);
            playheadPositionRef.current = 0;

            const { rerender } = renderHeaderPanel();
            const header = headerReadout();
            expect(header).toHaveTextContent('Bar 1.1');

            playheadPositionRef.current = 6;
            tick();
            expect(header).toHaveTextContent('Bar 2.3');

            mocks.transportState = transportAt(false, 5.142);
            rerender(panelElement());
            expect(header).toHaveTextContent('Bar 2.2');

            playheadPositionRef.current = 32;
            tick();
            expect(header).toHaveTextContent('Bar 2.2');
        });
    });
});
