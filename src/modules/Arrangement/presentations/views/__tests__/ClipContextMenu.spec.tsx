import { type ReactElement } from 'react';

import { act, render as renderInDom, screen, fireEvent, waitFor, type RenderOptions } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';
import { handleAiDenoiseClip } from '#/modules/AiGeneration/useCases';
import { runAiActionWithToast } from '#/modules/AiRuntime/useCases';
import { detectTempo } from '#/modules/AudioAnalysis/useCases';
import { executeAppAction, executeAppActionBatch, executeUserAppAction } from '#/modules/Command/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { clipSelectionStore, defaultClipSelectionState } from '../../../stores/clipSelectionStore';
import { duplicateClip } from '../../../useCases/clip/duplicateClip';
import { removeClip } from '../../../useCases/clip/removeClip';
import { cutSelectedClip } from '../../../useCases/clipboard/cutSelectedClip';
import { normalizeClip } from '../../../useCases/clipEditing/normalizeClip';
import { reverseClip } from '../../../useCases/clipEditing/reverseClip';
import { exportMidiClip } from '../../../useCases/exportMidiClip';
import { ClipContextMenu } from '../ClipContextMenu';

type TrackStoreSubscribe = (typeof import('../../../stores/trackStore'))['trackStore']['subscribe'];
type TrackStoreSubscribeReact = (typeof import('../../../stores/trackStore'))['trackStore']['subscribeReact'];

// The global setup stub drops tooltip content. This file asserts the real Radix tooltip, so every
// render sits under a provider with no open delay.
vi.unmock('#/components/ui/tooltip');

const render = (ui: ReactElement, options?: RenderOptions) =>
    renderInDom(<TooltipProvider delayDuration={0}>{ui}</TooltipProvider>, options);

// useStore reads via getSnapshot(); clipSelectionStore must reflect clipSelectionStore.set() in tests.
vi.mock('#/infra/store/useStore', () => ({
    useStore: vi.fn((store: { getSnapshot?: () => unknown; value?: unknown }, defaultValue: unknown) => {
        const snap = typeof store.getSnapshot === 'function' ? store.getSnapshot() : store.value;
        return snap ?? defaultValue;
    }),
}));

vi.mock('../../../stores/trackStore', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../../stores/trackStore')>();
    const { createTrack } = await import('../../../models/Track');
    const subscribers = new Set<Parameters<TrackStoreSubscribe>[0]>();
    const reactSubscribers = new Set<Parameters<TrackStoreSubscribeReact>[0]>();
    let value: typeof actual.trackStore.value = {
        tracks: [
            {
                ...createTrack({
                    id: 't1',
                    name: 'Track 1',
                    kind: 'audio',
                    color: '#808080',
                    initialAlternativeId: 'alt-1',
                    withoutDefaultDevice: true,
                }),
                clips: [
                    {
                        id: 'clip1',
                        trackId: 't1',
                        name: 'Test',
                        type: 'audio',
                        startBeat: 0,
                        endBeat: 4,
                        fadeInBeats: 0,
                        fadeOutBeats: 0,
                        gain: 1,
                        color: '#808080',
                        locked: false,
                        muted: false,
                    },
                    {
                        id: 'clip2',
                        trackId: 't1',
                        name: 'Test With Buffer',
                        type: 'audio',
                        startBeat: 4,
                        endBeat: 8,
                        audioBufferId: 'buffer-2',
                        fadeInBeats: 0,
                        fadeOutBeats: 0,
                        gain: 1,
                        color: '#808080',
                        locked: false,
                        muted: false,
                    },
                    {
                        id: 'midi1',
                        trackId: 't1',
                        name: 'MIDI Clip',
                        type: 'midi',
                        startBeat: 0,
                        endBeat: 4,
                        fadeInBeats: 0,
                        fadeOutBeats: 0,
                        gain: 1,
                        color: '#808080',
                        locked: false,
                        muted: false,
                        isInlineEditing: true,
                    },
                ],
            },
        ],
        selectedTrackId: null,
    };
    const trackStore = {
        ...actual.trackStore,
        get value(): typeof actual.trackStore.value {
            return value;
        },
        set: vi.fn((nextValue: Parameters<(typeof actual.trackStore)['set']>[0]) => {
            value = nextValue;
            for (const callback of subscribers) {
                try {
                    callback(value);
                } catch {
                    // Listener failures must not prevent later listeners from being notified.
                }
            }
            for (const listener of reactSubscribers) {
                try {
                    listener();
                } catch {
                    // Listener failures must not prevent later listeners from being notified.
                }
            }
        }),
        subscribe: vi.fn<TrackStoreSubscribe>((callback) => {
            subscribers.add(callback);
            return () => subscribers.delete(callback);
        }),
        subscribeReact: vi.fn<TrackStoreSubscribeReact>((listener) => {
            reactSubscribers.add(listener);
            return () => reactSubscribers.delete(listener);
        }),
        getSnapshot: vi.fn(() => value),
    };

    return { ...actual, trackStore };
});

vi.mock('#/utils/UI/useContextMenuDismiss', () => ({
    useContextMenuDismiss: vi.fn(),
}));

vi.mock('../../../useCases/clip/removeClip', () => ({
    removeClip: vi.fn(),
}));

vi.mock('../../../useCases/clip/duplicateClip', () => ({
    duplicateClip: vi.fn(),
}));

vi.mock('../../../useCases/clipboard/cutSelectedClip', () => ({
    cutSelectedClip: vi.fn(),
}));

vi.mock('../../../useCases/clipEditing/normalizeClip', () => ({
    normalizeClip: vi.fn(),
}));

vi.mock('../../../useCases/clipEditing/reverseClip', () => ({
    reverseClip: vi.fn(),
}));

vi.mock('../../../useCases/exportMidiClip', () => ({
    exportMidiClip: vi.fn(),
}));

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeAppAction: vi.fn(),
    executeAppActionBatch: vi.fn(),
    executeUserAppAction: vi.fn(),
    pushUndoEntry: vi.fn(),
    REDO_NOT_APPLIED: Symbol('REDO_NOT_APPLIED'),
    clearUndoHistory: vi.fn(),
    isAppActionCommittedError: vi.fn(() => false),
    resetActionReplayAuthority: vi.fn(),
    syncActionReplayMetadata: vi.fn(),
}));

vi.mock('#/modules/AudioAnalysis/useCases', () => ({
    detectTempo: vi.fn(),
}));

vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: vi.fn(),
}));

vi.mock('#/modules/AiGeneration/useCases', () => ({
    handleAiDenoiseClip: vi.fn(),
}));

// Invoke the action immediately so the denoise dispatch is observable.
vi.mock('#/modules/AiRuntime/useCases', () => ({
    runAiActionWithToast: vi.fn((action: () => unknown) => {
        void action();
        return Promise.resolve();
    }),
}));

// Mock UI components
vi.mock('#/components/daw/DawContextMenuSurface', () => ({
    DawContextMenuSurface: ({ children, x, y }: any) => (
        <div data-testid="context-menu-surface" style={{ left: x, top: y }}>
            {children}
        </div>
    ),
}));

vi.mock('#/components/daw/DawMenuParts', () => ({
    // Forwards the ref, the description and the handlers a tooltip trigger attaches, so the
    // trigger still reaches the button; the caller's role is left to the explicit props above.
    DawMenuButton: ({
        ref,
        children,
        onClick,
        disabled,
        shortcut,
        id,
        'aria-describedby': ariaDescribedBy,
        'data-slot': dataSlot,
        'data-state': dataState,
        onFocus,
        onBlur,
        onPointerDown,
        onPointerMove,
        onPointerLeave,
    }: any) => (
        <button
            ref={ref}
            onClick={onClick}
            disabled={disabled}
            id={id}
            aria-describedby={ariaDescribedBy}
            data-shortcut={shortcut}
            data-slot={dataSlot}
            data-state={dataState}
            onFocus={onFocus}
            onBlur={onBlur}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerLeave={onPointerLeave}
        >
            {children}
        </button>
    ),
    DawMenuSectionLabel: ({ children }: any) => <div>{children}</div>,
    DawMenuSeparator: () => <hr />,
    DawMenuMutedRow: ({ children, id, tone, className }: any) => (
        <div id={id} data-tone={tone} className={className}>
            {children}
        </div>
    ),
    DawMenuDisabledRow: ({ children }: any) => <div>{children}</div>,
}));

vi.mock('#/components/daw/DawMenuInlineEditor', () => ({
    DawMenuInlineEditor: ({ value, onChange, onSubmit, onCancel, label }: any) => (
        <div data-testid="inline-editor">
            <span>{label}</span>
            <input value={value} onChange={(event) => onChange(event.target.value)} />
            <button onClick={() => onSubmit()}>Submit</button>
            <button onClick={() => onCancel()}>Cancel</button>
        </div>
    ),
}));

describe('ClipContextMenu', () => {
    const mockOnClose = vi.fn();

    beforeEach(() => {
        vi.clearAllMocks();
        clipSelectionStore.set({ ...defaultClipSelectionState, selectedClipIds: [] });
    });

    it('keeps the track store fixture reactive across set, value, and getSnapshot', async () => {
        const { trackStore } = await import('../../../stores/trackStore');
        const previous = trackStore.value;
        if (!previous) {
            throw new Error('Expected the track fixture to contain a value');
        }
        const selected = { ...previous, selectedTrackId: 't1' };

        try {
            trackStore.set(selected);
            expect(trackStore.value).toBe(selected);
            expect(trackStore.getSnapshot()).toBe(selected);

            trackStore.set(previous);
            expect(trackStore.value).toBe(previous);
            expect(trackStore.getSnapshot()).toBe(previous);
        } finally {
            trackStore.set(previous);
        }
    });

    it('keeps both reactive track store subscriber channels on one snapshot', async () => {
        const { trackStore } = await import('../../../stores/trackStore');
        const previous = trackStore.value;
        if (!previous) {
            throw new Error('Expected the track fixture to contain a value');
        }
        const subscriber = vi.fn();
        const reactSubscriber = vi.fn();
        const unsubscribe = trackStore.subscribe(subscriber);
        const unsubscribeReact = trackStore.subscribeReact(reactSubscriber);
        const selected = { ...previous, selectedTrackId: 't1' };

        try {
            trackStore.set(selected);
            expect(subscriber).toHaveBeenCalledOnce();
            expect(subscriber).toHaveBeenCalledWith(selected);
            expect(reactSubscriber).toHaveBeenCalledOnce();
            expect(trackStore.getSnapshot()).toBe(selected);
            expect(trackStore.value).toBe(selected);

            unsubscribe();
            unsubscribeReact();
            trackStore.set(previous);
            expect(subscriber).toHaveBeenCalledOnce();
            expect(reactSubscriber).toHaveBeenCalledOnce();
            expect(trackStore.getSnapshot()).toBe(previous);
            expect(trackStore.value).toBe(previous);
        } finally {
            unsubscribe();
            unsubscribeReact();
            trackStore.set(previous);
        }
    });

    it('isolates reactive track store listener failures and cleans up subscriptions', async () => {
        const { trackStore } = await import('../../../stores/trackStore');
        const previous = trackStore.value;
        if (!previous) {
            throw new Error('Expected the track fixture to contain a value');
        }

        const failingSubscriber = vi.fn<Parameters<TrackStoreSubscribe>[0]>(() => {
            throw new Error('legacy subscriber failed');
        });
        const laterSubscriber = vi.fn();
        const failingReactSubscriber = vi.fn<Parameters<TrackStoreSubscribeReact>[0]>(() => {
            throw new Error('React subscriber failed');
        });
        const laterReactSubscriber = vi.fn();
        const selected = { ...previous, selectedTrackId: 't1' };

        let unsubscribeFailing: (() => void) | undefined;
        let unsubscribeLater: (() => void) | undefined;
        let unsubscribeFailingReact: (() => void) | undefined;
        let unsubscribeLaterReact: (() => void) | undefined;

        try {
            unsubscribeFailing = trackStore.subscribe(failingSubscriber);
            unsubscribeLater = trackStore.subscribe(laterSubscriber);
            unsubscribeFailingReact = trackStore.subscribeReact(failingReactSubscriber);
            unsubscribeLaterReact = trackStore.subscribeReact(laterReactSubscriber);

            expect(() => trackStore.set(selected)).not.toThrow();
            expect(failingSubscriber).toHaveBeenCalledOnce();
            expect(laterSubscriber).toHaveBeenCalledOnce();
            expect(failingReactSubscriber).toHaveBeenCalledOnce();
            expect(laterReactSubscriber).toHaveBeenCalledOnce();

            unsubscribeFailing();
            unsubscribeLater();
            unsubscribeFailingReact();
            unsubscribeLaterReact();
            trackStore.set(previous);

            expect(failingSubscriber).toHaveBeenCalledOnce();
            expect(laterSubscriber).toHaveBeenCalledOnce();
            expect(failingReactSubscriber).toHaveBeenCalledOnce();
            expect(laterReactSubscriber).toHaveBeenCalledOnce();
        } finally {
            unsubscribeFailing?.();
            unsubscribeLater?.();
            unsubscribeFailingReact?.();
            unsubscribeLaterReact?.();
            trackStore.set(previous);
        }
    });

    it('should render without crashing', () => {
        render(<ClipContextMenu x={100} y={100} clipId="clip1" splitBeat={4} onClose={mockOnClose} />);
        expect(screen.getByText(/Split/i)).toBeInTheDocument();
    });

    it.each(['clip1', 'midi1'])('draws the AI heading of %s in the strong menu-row tone', (clipId) => {
        render(<ClipContextMenu x={0} y={0} clipId={clipId} splitBeat={4} onClose={mockOnClose} />);

        const heading = screen.getByText('AI');
        expect(heading).toHaveAttribute('data-tone', 'strong');
        expect(heading).not.toHaveAttribute('class');
        expect(heading.firstElementChild).toBeEmptyDOMElement();
    });

    it('describes the MIDI export item with its song-position and pitch-bend disclosure', async () => {
        const disclosure =
            'Exported MIDI uses song positions from beat 0, so a later clip keeps the silence before it. Pitch bends are omitted.';

        render(<ClipContextMenu x={0} y={0} clipId="midi1" splitBeat={4} onClose={mockOnClose} />);

        const exportItem = screen.getByRole('button', { name: 'Export as MIDI…' });
        expect(exportItem).toHaveAccessibleName('Export as MIDI…');
        expect(exportItem).toHaveAccessibleDescription(disclosure);
        expect(exportItem).not.toHaveTextContent(disclosure);
        for (const copy of screen.queryAllByText(disclosure)) {
            expect(copy).not.toBeVisible();
        }
        const describedBy = (exportItem.getAttribute('aria-describedby') ?? '').split(' ').filter(Boolean);
        expect(describedBy).toHaveLength(1);

        fireEvent.pointerMove(exportItem, { pointerType: 'mouse' });
        await waitFor(() => {
            expect(document.querySelector('[data-slot="tooltip-content"]')).toHaveTextContent(disclosure);
        });
    });

    it('gives the MIDI export item exactly one description while its tooltip is open', async () => {
        render(<ClipContextMenu x={0} y={0} clipId="midi1" splitBeat={4} onClose={mockOnClose} />);

        const exportItem = screen.getByRole('button', { name: 'Export as MIDI…' });
        act(() => exportItem.focus());
        await waitFor(() => {
            expect(document.querySelector('[data-slot="tooltip-content"]')).toBeInTheDocument();
        });

        const describedBy = (exportItem.getAttribute('aria-describedby') ?? '').split(' ').filter(Boolean);
        expect(describedBy).toHaveLength(1);
        expect(document.getElementById(describedBy[0] ?? '')).toHaveTextContent(
            'Exported MIDI uses song positions from beat 0, so a later clip keeps the silence before it. Pitch bends are omitted.'
        );
    });

    it('shows the MIDI export disclosure as the tooltip on keyboard focus', async () => {
        const disclosure =
            'Exported MIDI uses song positions from beat 0, so a later clip keeps the silence before it. Pitch bends are omitted.';

        render(<ClipContextMenu x={0} y={0} clipId="midi1" splitBeat={4} onClose={mockOnClose} />);

        act(() => screen.getByRole('button', { name: 'Export as MIDI…' }).focus());
        await waitFor(() => {
            expect(document.querySelector('[data-slot="tooltip-content"]')).toHaveTextContent(disclosure);
        });
    });

    it('exports the menu clip as MIDI and closes the menu', () => {
        render(<ClipContextMenu x={0} y={0} clipId="midi1" splitBeat={4} onClose={mockOnClose} />);

        fireEvent.click(screen.getByRole('button', { name: 'Export as MIDI…' }));

        expect(exportMidiClip).toHaveBeenCalledOnce();
        expect(exportMidiClip).toHaveBeenCalledWith('midi1');
        expect(mockOnClose).toHaveBeenCalledOnce();
    });

    it('should render at correct position', () => {
        render(<ClipContextMenu x={150} y={200} clipId="clip1" splitBeat={4} onClose={mockOnClose} />);
        const surface = screen.getByTestId('context-menu-surface');
        expect(surface).toHaveStyle({ left: '150px', top: '200px' });
    });

    it('should show multi-select info when multiple clips selected', () => {
        clipSelectionStore.set({
            ...defaultClipSelectionState,
            selectedClipIds: ['clip1', 'clip2', 'clip3'],
        });

        render(<ClipContextMenu x={100} y={100} clipId="clip1" splitBeat={8} onClose={mockOnClose} />);
        expect(screen.getByText('3 clips selected')).toBeInTheDocument();
    });

    it('dispatches denoise keyed on the clip id', () => {
        render(<ClipContextMenu x={100} y={100} clipId="clip2" splitBeat={4} onClose={mockOnClose} />);

        fireEvent.click(screen.getByRole('button', { name: 'Denoise' }));

        expect(handleAiDenoiseClip).toHaveBeenCalledWith('clip2', 0.7);
    });

    it('routes Normalize through the undoable command path, not the bare use case', () => {
        render(<ClipContextMenu x={100} y={100} clipId="clip1" splitBeat={4} onClose={mockOnClose} />);

        fireEvent.click(screen.getByRole('button', { name: 'Normalize' }));

        expect(executeUserAppAction).toHaveBeenCalledWith({ type: 'normalizeClip', payload: { clipId: 'clip1' } });
        expect(normalizeClip).not.toHaveBeenCalled();
        expect(mockOnClose).toHaveBeenCalled();
    });

    it('routes Reverse through the undoable command path, not the bare use case', () => {
        render(<ClipContextMenu x={100} y={100} clipId="clip1" splitBeat={4} onClose={mockOnClose} />);

        fireEvent.click(screen.getByRole('button', { name: 'Reverse' }));

        expect(executeUserAppAction).toHaveBeenCalledWith({ type: 'reverseClip', payload: { clipId: 'clip1' } });
        expect(reverseClip).not.toHaveBeenCalled();
        expect(mockOnClose).toHaveBeenCalled();
    });
    it('fires the AI failure toast on a refused action, not the success toast', async () => {
        // An admission refusal rejects the bare dispatch; runAiActionWithToast
        // consumes that rejection and fires the failure toast. Wrapping the
        // dispatch in executeUserAppAction would resolve the conflict instead,
        // routing the same refusal into the success toast — the exact defect
        // this pin exists to catch.
        const refusal = Object.assign(new Error('Action conflicts with current project state: variationMidi'), {
            name: 'AppActionConflictError',
        });
        vi.mocked(executeAppAction).mockRejectedValueOnce(refusal);
        // Load the real wrapper (its module graph is light; the barrel itself stays
        // mocked) so the failure path under test is the shipped one, not a stub.
        // The shape is spelled inline: a typeof-import here would be a deep
        // cross-module edge the boundary gate rightly refuses.
        const actual = await vi.importActual<{
            runAiActionWithToast: (
                action: () => Promise<void>,
                messages: { startMsg: string; successMsg: string; successDetails: string[]; failMsg: string }
            ) => Promise<void>;
        }>('#/modules/AiRuntime/useCases/runAiActionWithToast');
        vi.mocked(runAiActionWithToast).mockImplementationOnce(actual.runAiActionWithToast);

        render(<ClipContextMenu x={0} y={0} clipId="midi1" splitBeat={4} onClose={mockOnClose} />);

        fireEvent.click(screen.getByRole('button', { name: 'Generate Variation' }));

        expect(executeAppAction).toHaveBeenCalledWith({
            type: 'variationMidi',
            payload: { clipId: 'midi1', amount: 0.3 },
        });
        await waitFor(() =>
            expect(vi.mocked(notifyUser)).toHaveBeenCalledWith(
                expect.stringMatching(/^MIDI variation failed:/),
                'error'
            )
        );
    });
    it('routes audio-to-MIDI through a typed singleton batch with invocation authority', () => {
        vi.mocked(executeAppActionBatch).mockResolvedValueOnce({ status: 'executed', actions: [] });
        render(<ClipContextMenu x={0} y={0} clipId="clip1" splitBeat={4} onClose={mockOnClose} />);

        fireEvent.click(screen.getByRole('button', { name: 'Convert to MIDI' }));

        const action = { type: 'audioToMidi', payload: { clipId: 'clip1' } };
        expect(executeAppActionBatch).toHaveBeenCalledWith([action], {
            source: 'manual',
            shouldExecute: expect.any(Function),
        });
        expect(executeAppAction).not.toHaveBeenCalledWith(action);
        expect(executeUserAppAction).not.toHaveBeenCalledWith(action);
    });

    it.each(['no-op', 'rejected', 'conflicted', 'cancelled', 'failed', 'ambiguous'] as const)(
        'rejects the audio-to-MIDI toast callback for %s output',
        async (status) => {
            let result: Awaited<ReturnType<typeof executeAppActionBatch>>;
            if (status === 'no-op') {
                result = { status, actions: [] };
            } else {
                result = { status, actions: [], reason: 'Conversion did not commit' };
            }
            vi.mocked(executeAppActionBatch).mockResolvedValueOnce(result);
            let callbackResult!: Promise<void>;
            vi.mocked(runAiActionWithToast).mockImplementationOnce((action) => {
                callbackResult = action();
                void callbackResult.catch(() => {});
                return Promise.resolve();
            });
            render(<ClipContextMenu x={0} y={0} clipId="clip1" splitBeat={4} onClose={mockOnClose} />);
            fireEvent.click(screen.getByRole('button', { name: 'Convert to MIDI' }));
            await expect(callbackResult).rejects.toThrow(
                status === 'no-op' ? 'No MIDI clip was created' : 'Conversion did not commit'
            );
        }
    );

    it.each(['executed', 'executed-with-warning'] as const)(
        'waits for %s before completing the conversion toast callback',
        async (status) => {
            let release!: (result: Awaited<ReturnType<typeof executeAppActionBatch>>) => void;
            vi.mocked(executeAppActionBatch).mockReturnValueOnce(
                new Promise((resolve) => {
                    release = resolve;
                })
            );
            let completed = false;
            let callbackResult!: Promise<void>;
            vi.mocked(runAiActionWithToast).mockImplementationOnce((action) => {
                callbackResult = action().then(() => {
                    completed = true;
                });
                return callbackResult;
            });
            render(<ClipContextMenu x={0} y={0} clipId="clip1" splitBeat={4} onClose={mockOnClose} />);
            fireEvent.click(screen.getByRole('button', { name: 'Convert to MIDI' }));
            expect(completed).toBe(false);
            if (status === 'executed') {
                release({ status, actions: [] });
            } else {
                release({ status, actions: [], warning: 'Committed with a warning' });
            }
            await callbackResult;
            expect(completed).toBe(true);
        }
    );

    it('routes Continue MIDI through the toast wrapper, not the user dispatch wrapper', () => {
        render(<ClipContextMenu x={0} y={0} clipId="midi1" splitBeat={4} onClose={mockOnClose} />);

        fireEvent.click(screen.getByRole('button', { name: 'Continue MIDI' }));

        const action = { type: 'completeMidi', payload: { clipId: 'midi1', bars: 4 } };
        expect(executeAppAction).toHaveBeenCalledWith(action);
        expect(executeUserAppAction).not.toHaveBeenCalledWith(action);
    });

    it('routes the wilder variation through the toast wrapper, not the user dispatch wrapper', () => {
        render(<ClipContextMenu x={0} y={0} clipId="midi1" splitBeat={4} onClose={mockOnClose} />);

        fireEvent.click(screen.getByRole('button', { name: 'Regenerate (different style)' }));

        const action = { type: 'variationMidi', payload: { clipId: 'midi1', amount: 0.6 } };
        expect(executeAppAction).toHaveBeenCalledWith(action);
        expect(executeUserAppAction).not.toHaveBeenCalledWith(action);
    });

    it('routes the bassline generation through the toast wrapper, not the user dispatch wrapper', () => {
        render(<ClipContextMenu x={0} y={0} clipId="midi1" splitBeat={4} onClose={mockOnClose} />);

        fireEvent.click(screen.getByRole('button', { name: 'Generate Bassline from Clip' }));

        const action = { type: 'generateBassline', payload: { clipId: 'midi1', style: 'root-fifth' } };
        expect(executeAppAction).toHaveBeenCalledWith(action);
        expect(executeUserAppAction).not.toHaveBeenCalledWith(action);
    });

    it('does not dispatch denoise for a clip without an audioBufferId', () => {
        // clip1 has no audioBufferId: there is no cache entry to denoise and no
        // key the consumer could reconstruct — the entry must no-op.
        render(<ClipContextMenu x={100} y={100} clipId="clip1" splitBeat={4} onClose={mockOnClose} />);

        fireEvent.click(screen.getByRole('button', { name: 'Denoise' }));

        expect(handleAiDenoiseClip).not.toHaveBeenCalled();
    });

    it('deletes every selected clip in one batch, so the gesture is one undo step', async () => {
        vi.mocked(executeAppActionBatch).mockResolvedValue({ status: 'committed', actions: [] });
        clipSelectionStore.set({
            ...defaultClipSelectionState,
            selectedClipIds: ['clip1', 'clip2'],
        });
        render(<ClipContextMenu x={0} y={0} clipId="clip1" splitBeat={4} onClose={mockOnClose} />);
        fireEvent.click(screen.getByRole('button', { name: /^Delete/ }));
        await waitFor(() => expect(executeAppActionBatch).toHaveBeenCalledTimes(1));
        expect(executeAppActionBatch).toHaveBeenCalledWith(
            [
                { type: 'removeClip', payload: { clipId: 'clip1' } },
                { type: 'removeClip', payload: { clipId: 'clip2' } },
            ],
            { groupId: expect.stringMatching(/^delete-clips-.+/), groupLabel: 'Delete 2 clips', source: 'manual' }
        );
        expect(executeUserAppAction).not.toHaveBeenCalled();
        expect(removeClip).not.toHaveBeenCalled();
    });

    it('mints a fresh undo group id per delete gesture', async () => {
        vi.mocked(executeAppActionBatch).mockResolvedValue({ status: 'committed', actions: [] });
        clipSelectionStore.set({
            ...defaultClipSelectionState,
            selectedClipIds: ['clip1', 'clip2'],
        });
        const firstGesture = render(<ClipContextMenu x={0} y={0} clipId="clip1" splitBeat={4} onClose={mockOnClose} />);
        fireEvent.click(screen.getByRole('button', { name: /^Delete/ }));
        firstGesture.unmount();

        render(<ClipContextMenu x={0} y={0} clipId="clip1" splitBeat={4} onClose={mockOnClose} />);
        fireEvent.click(screen.getByRole('button', { name: /^Delete/ }));

        await waitFor(() => expect(executeAppActionBatch).toHaveBeenCalledTimes(2));
        const [first, second] = vi.mocked(executeAppActionBatch).mock.calls.map((call) => call[1]?.groupId);
        // Each gesture is its own undo step.
        expect(first).toEqual(expect.any(String));
        expect(second).not.toBe(first);
    });

    it('duplicates the selection forward by its span in one batch, as Cmd+D does', async () => {
        vi.mocked(executeAppActionBatch).mockResolvedValue({ status: 'committed', actions: [] });
        clipSelectionStore.set({
            ...defaultClipSelectionState,
            selectedClipIds: ['clip1', 'clip2'],
        });
        render(<ClipContextMenu x={0} y={0} clipId="clip1" splitBeat={4} onClose={mockOnClose} />);
        fireEvent.click(screen.getByRole('button', { name: /^Duplicate/ }));
        await waitFor(() => expect(executeAppActionBatch).toHaveBeenCalledTimes(1));
        // clip1 (0-4) and clip2 (4-8) span 8 beats, so each copy lands 8 beats later.
        expect(executeAppActionBatch).toHaveBeenCalledWith(
            [
                {
                    type: 'duplicateClipAt',
                    payload: {
                        clipId: 'clip1',
                        destinationTrackId: 't1',
                        startBeat: 8,
                        targetClipId: expect.any(String),
                    },
                },
                {
                    type: 'duplicateClipAt',
                    payload: {
                        clipId: 'clip2',
                        destinationTrackId: 't1',
                        startBeat: 12,
                        targetClipId: expect.any(String),
                    },
                },
            ],
            expect.objectContaining({ groupLabel: 'Duplicate 2 clips forward', source: 'manual' })
        );
        expect(executeUserAppAction).not.toHaveBeenCalled();
        expect(duplicateClip).not.toHaveBeenCalled();
    });

    it('notifies the detected tempo when detectTempo returns a bpm', () => {
        vi.mocked(detectTempo).mockReturnValue(128);
        render(<ClipContextMenu x={0} y={0} clipId="clip2" splitBeat={4} onClose={mockOnClose} />);
        fireEvent.click(screen.getByRole('button', { name: 'Detect Tempo' }));
        expect(detectTempo).toHaveBeenCalledWith('buffer-2');
        expect(notifyUser).toHaveBeenCalledWith('Detected tempo: 128 BPM');
    });

    it('notifies failure when detectTempo returns null', () => {
        vi.mocked(detectTempo).mockReturnValue(null);
        render(<ClipContextMenu x={0} y={0} clipId="clip2" splitBeat={4} onClose={mockOnClose} />);
        fireEvent.click(screen.getByRole('button', { name: 'Detect Tempo' }));
        expect(notifyUser).toHaveBeenCalledWith('Could not detect tempo');
    });

    it('routes Detect Key through the command for the menu clip', () => {
        render(<ClipContextMenu x={0} y={0} clipId="clip2" splitBeat={4} onClose={mockOnClose} />);
        fireEvent.click(screen.getByRole('button', { name: 'Detect Key' }));
        expect(executeUserAppAction).toHaveBeenCalledWith({ type: 'detectKey', payload: { clipId: 'clip2' } });
        expect(mockOnClose).toHaveBeenCalled();
    });

    it('renders the close-inline-editor label for a midi clip already editing inline', () => {
        render(<ClipContextMenu x={0} y={0} clipId="midi1" splitBeat={4} onClose={mockOnClose} />);
        expect(screen.getByRole('button', { name: 'Close Inline Editor' })).toBeInTheDocument();
    });

    it('renames the clip on submit when the new name is non-empty', () => {
        render(<ClipContextMenu x={0} y={0} clipId="clip1" splitBeat={4} onClose={mockOnClose} />);
        fireEvent.click(screen.getByRole('button', { name: 'Rename Clip…' }));
        const changeInput = screen.getByTestId('inline-editor').querySelector('input') as HTMLInputElement;
        fireEvent.change(changeInput, { target: { value: '  Renamed  ' } });
        fireEvent.click(screen.getByText('Submit'));
        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'renameClip',
            payload: { clipId: 'clip1', name: 'Renamed' },
        });
    });

    it('does not rename when the submitted name is blank', () => {
        render(<ClipContextMenu x={0} y={0} clipId="clip1" splitBeat={4} onClose={mockOnClose} />);
        fireEvent.click(screen.getByRole('button', { name: 'Rename Clip…' }));
        const changeInput = screen.getByTestId('inline-editor').querySelector('input') as HTMLInputElement;
        fireEvent.change(changeInput, { target: { value: '   ' } });
        fireEvent.click(screen.getByText('Submit'));
        expect(executeUserAppAction).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'renameClip' }));
        expect(mockOnClose).toHaveBeenCalled();
    });

    it('cancels rename without renaming', () => {
        render(<ClipContextMenu x={0} y={0} clipId="clip1" splitBeat={4} onClose={mockOnClose} />);
        fireEvent.click(screen.getByRole('button', { name: 'Rename Clip…' }));
        fireEvent.click(screen.getByText('Cancel'));
        expect(executeUserAppAction).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'renameClip' }));
    });

    it('shows Unmute/Lock toggles and dispatches the inverse state for a muted+locked clip', async () => {
        const { trackStore } = await import('../../../stores/trackStore');
        const previous = trackStore.value;
        const track = previous?.tracks[0];
        const clip = track?.clips[0];
        if (!previous || !track || !clip) {
            throw new Error('Expected the track fixture to contain a clip');
        }
        try {
            trackStore.set({
                ...previous,
                tracks: [
                    {
                        ...track,
                        clips: [
                            {
                                ...clip,
                                id: 'clipM',
                                name: 'Muted',
                                muted: true,
                                locked: true,
                                audioBufferId: 'bufM',
                            },
                        ],
                    },
                ],
            });
            render(<ClipContextMenu x={0} y={0} clipId="clipM" splitBeat={4} onClose={mockOnClose} />);
            // Muted+locked → the labels flip to the inverse action.
            expect(screen.getByRole('button', { name: 'Unmute Clip' })).toBeInTheDocument();
            expect(screen.getByRole('button', { name: 'Unlock Clip' })).toBeInTheDocument();

            fireEvent.click(screen.getByRole('button', { name: 'Unmute Clip' }));
            // isMuted true → toggles to false.
            expect(executeUserAppAction).toHaveBeenCalledWith({
                type: 'muteClip',
                payload: { clipId: 'clipM', muted: false },
            });
            fireEvent.click(screen.getByRole('button', { name: 'Unlock Clip' }));
            expect(executeUserAppAction).toHaveBeenCalledWith({
                type: 'lockClip',
                payload: { clipId: 'clipM', locked: false },
            });
        } finally {
            trackStore.set(previous);
        }
    });

    it('dispatches muteClip and lockClip through executeUserAppAction when clicking Mute Clip and Lock Clip on an unmuted and unlocked clip', () => {
        render(<ClipContextMenu x={0} y={0} clipId="clip1" splitBeat={4} onClose={mockOnClose} />);
        expect(screen.getByRole('button', { name: 'Mute Clip' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Lock Clip' })).toBeInTheDocument();

        fireEvent.click(screen.getByRole('button', { name: 'Mute Clip' }));
        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'muteClip',
            payload: { clipId: 'clip1', muted: true },
        });

        fireEvent.click(screen.getByRole('button', { name: 'Lock Clip' }));
        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'lockClip',
            payload: { clipId: 'clip1', locked: true },
        });
    });

    it('deletes only the targeted clip when a single clip is selected', async () => {
        vi.mocked(executeAppActionBatch).mockResolvedValue({ status: 'committed', actions: [] });
        render(<ClipContextMenu x={0} y={0} clipId="clip1" splitBeat={4} onClose={mockOnClose} />);
        fireEvent.click(screen.getByRole('button', { name: /^Delete/ }));
        await waitFor(() => expect(executeAppActionBatch).toHaveBeenCalledTimes(1));
        expect(executeAppActionBatch).toHaveBeenCalledWith([{ type: 'removeClip', payload: { clipId: 'clip1' } }], {
            groupId: expect.stringMatching(/^delete-clips-.+/),
            groupLabel: 'Delete 1 clip',
            source: 'manual',
        });
        expect(executeUserAppAction).not.toHaveBeenCalled();
        expect(removeClip).not.toHaveBeenCalled();
    });

    it('duplicates only the targeted clip when a single clip is selected', () => {
        render(<ClipContextMenu x={0} y={0} clipId="clip1" splitBeat={4} onClose={mockOnClose} />);
        // "Duplicate to Next Bar" also renders in single-select, so target the
        // main Duplicate button by its exact accessible name.
        fireEvent.click(screen.getByRole('button', { name: 'Duplicate' }));
        expect(executeUserAppAction).toHaveBeenCalledTimes(1);
        expect(executeUserAppAction).toHaveBeenCalledWith(
            { type: 'duplicateClip', payload: { clipId: 'clip1' } },
            { groupId: expect.any(String), groupLabel: 'Duplicate 1 clip' }
        );
        expect(duplicateClip).not.toHaveBeenCalled();
    });

    it('routes Cut through the user-dispatch path, not the bare use case', () => {
        render(<ClipContextMenu x={0} y={0} clipId="clip1" splitBeat={4} onClose={mockOnClose} />);

        fireEvent.click(screen.getByRole('button', { name: 'Cut' }));

        // The payload-less cutClip handler resolves the context clip from the
        // selection, so the menu must select it first.
        expect(clipSelectionStore.value?.selectedClipId).toBe('clip1');
        expect(executeUserAppAction).toHaveBeenCalledTimes(1);
        expect(executeUserAppAction).toHaveBeenCalledWith({ type: 'cutClip' });
        expect(cutSelectedClip).not.toHaveBeenCalled();
        expect(mockOnClose).toHaveBeenCalled();
    });

    it('skips tempo and key detection for a clip without an audioBufferId', () => {
        // clip1 has no audioBufferId: both Detect Tempo and Detect Key must
        // short-circuit and never call their analysis use cases.
        render(<ClipContextMenu x={0} y={0} clipId="clip1" splitBeat={4} onClose={mockOnClose} />);
        fireEvent.click(screen.getByRole('button', { name: 'Detect Tempo' }));
        expect(detectTempo).not.toHaveBeenCalled();
        fireEvent.click(screen.getByRole('button', { name: 'Detect Key' }));
        expect(executeUserAppAction).not.toHaveBeenCalled();
    });

    it('shows the Open Inline Editor toggle for a midi clip not yet editing inline', async () => {
        const { trackStore } = await import('../../../stores/trackStore');
        const previous = trackStore.value;
        const track = previous?.tracks[0];
        const clip = track?.clips[0];
        if (!previous || !track || !clip) {
            throw new Error('Expected the track fixture to contain a clip');
        }
        try {
            trackStore.set({
                ...previous,
                tracks: [
                    {
                        ...track,
                        clips: [
                            {
                                ...clip,
                                id: 'midiPlain',
                                name: 'Plain MIDI',
                                type: 'midi',
                                isInlineEditing: false,
                            },
                        ],
                    },
                ],
            });
            render(<ClipContextMenu x={0} y={0} clipId="midiPlain" splitBeat={4} onClose={mockOnClose} />);
            expect(screen.getByRole('button', { name: 'Open Inline Editor' })).toBeInTheDocument();
        } finally {
            trackStore.set(previous);
        }
    });

    it('initialises the rename field to an empty string when the clip cannot be found', () => {
        // A clipId that matches no clip leaves `clip` undefined, so the
        // `clip?.name ?? ''` fallback seeds an empty rename input.
        render(<ClipContextMenu x={0} y={0} clipId="missing" splitBeat={4} onClose={mockOnClose} />);
        fireEvent.click(screen.getByRole('button', { name: 'Rename Clip…' }));
        const input = screen.getByTestId('inline-editor').querySelector('input') as HTMLInputElement;
        expect(input.value).toBe('');
    });

    it('dispatches invertNotes through executeUserAppAction and closes the menu', () => {
        render(<ClipContextMenu x={0} y={0} clipId="midi1" splitBeat={4} onClose={mockOnClose} />);

        fireEvent.click(screen.getByRole('button', { name: 'Invert Pitch' }));

        expect(executeUserAppAction).toHaveBeenCalledWith({ type: 'invertNotes', payload: { clipId: 'midi1' } });
        expect(mockOnClose).toHaveBeenCalled();
    });

    it('dispatches retrogradeNotes through executeUserAppAction and closes the menu', () => {
        render(<ClipContextMenu x={0} y={0} clipId="midi1" splitBeat={4} onClose={mockOnClose} />);

        fireEvent.click(screen.getByRole('button', { name: 'Reverse (Retrograde)' }));

        expect(executeUserAppAction).toHaveBeenCalledWith({ type: 'retrogradeNotes', payload: { clipId: 'midi1' } });
        expect(mockOnClose).toHaveBeenCalled();
    });

    it('dispatches quantizeNotes with 1/16 grid through executeUserAppAction and closes the menu', () => {
        render(<ClipContextMenu x={0} y={0} clipId="midi1" splitBeat={4} onClose={mockOnClose} />);

        fireEvent.click(screen.getByRole('button', { name: 'Quantize (1/16)' }));

        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'quantizeNotes',
            payload: { clipId: 'midi1', gridSize: 0.25 },
        });
        expect(mockOnClose).toHaveBeenCalled();
    });

    it('dispatches quantizeNotes with 1/8 grid through executeUserAppAction and closes the menu', () => {
        render(<ClipContextMenu x={0} y={0} clipId="midi1" splitBeat={4} onClose={mockOnClose} />);

        fireEvent.click(screen.getByRole('button', { name: 'Quantize (1/8)' }));

        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'quantizeNotes',
            payload: { clipId: 'midi1', gridSize: 0.5 },
        });
        expect(mockOnClose).toHaveBeenCalled();
    });

    it('dispatches quantizeNoteLengths through executeUserAppAction and closes the menu', () => {
        render(<ClipContextMenu x={0} y={0} clipId="midi1" splitBeat={4} onClose={mockOnClose} />);

        fireEvent.click(screen.getByRole('button', { name: 'Quantize Lengths (1/16)' }));

        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'quantizeNoteLengths',
            payload: { clipId: 'midi1', gridSize: 0.25 },
        });
        expect(mockOnClose).toHaveBeenCalled();
    });

    it('dispatches fitClipToBeats for 1 bar through executeUserAppAction and closes the menu', () => {
        render(<ClipContextMenu x={0} y={0} clipId="clip1" splitBeat={4} onClose={mockOnClose} />);

        fireEvent.click(screen.getByRole('button', { name: 'Fit to 1 Bar' }));

        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'fitClipToBeats',
            payload: { clipId: 'clip1', targetBeats: 4 },
        });
        expect(mockOnClose).toHaveBeenCalled();
    });

    it('dispatches fitClipToBeats for 2 bars through executeUserAppAction and closes the menu', () => {
        render(<ClipContextMenu x={0} y={0} clipId="clip1" splitBeat={4} onClose={mockOnClose} />);

        fireEvent.click(screen.getByRole('button', { name: 'Fit to 2 Bars' }));

        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'fitClipToBeats',
            payload: { clipId: 'clip1', targetBeats: 8 },
        });
        expect(mockOnClose).toHaveBeenCalled();
    });

    it('dispatches fitClipToBeats for 4 bars through executeUserAppAction and closes the menu', () => {
        render(<ClipContextMenu x={0} y={0} clipId="clip1" splitBeat={4} onClose={mockOnClose} />);

        fireEvent.click(screen.getByRole('button', { name: 'Fit to 4 Bars' }));

        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'fitClipToBeats',
            payload: { clipId: 'clip1', targetBeats: 16 },
        });
        expect(mockOnClose).toHaveBeenCalled();
    });

    it('dispatches splitClip through executeUserAppAction and closes menu', () => {
        render(<ClipContextMenu x={0} y={0} clipId="clip1" splitBeat={4} onClose={mockOnClose} />);

        fireEvent.click(screen.getByRole('button', { name: 'Split at Cursor' }));

        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'splitClip',
            payload: { clipId: 'clip1', beat: 4 },
        });
        expect(mockOnClose).toHaveBeenCalled();
    });

    it('dispatches duplicateClipToNextBar through executeUserAppAction and closes menu', () => {
        render(<ClipContextMenu x={0} y={0} clipId="clip1" splitBeat={4} onClose={mockOnClose} />);

        fireEvent.click(screen.getByRole('button', { name: 'Duplicate to Next Bar' }));

        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'duplicateClipToNextBar',
            payload: { clipId: 'clip1' },
        });
        expect(mockOnClose).toHaveBeenCalled();
    });

    it('leaves 6px under the colour swatches for their focus line and hover ring', () => {
        render(<ClipContextMenu x={0} y={0} clipId="clip1" splitBeat={4} onClose={mockOnClose} />);

        const swatchRow = screen.getByRole('button', { name: 'Default color' }).parentElement;

        expect(swatchRow?.parentElement).toHaveClass('pl-[26px]', 'pr-2', 'pt-1', 'pb-1.5');
    });

    it('fills the Default color chip from the secondary text colour', () => {
        render(<ClipContextMenu x={0} y={0} clipId="clip1" splitBeat={4} onClose={mockOnClose} />);

        const chip = screen.getByRole('button', { name: 'Default color' });

        expect(chip.style.getPropertyValue('--signal')).toBe('var(--color-text-secondary)');
    });

    it('dispatches setClipColor through executeUserAppAction and closes menu', () => {
        render(<ClipContextMenu x={0} y={0} clipId="clip1" splitBeat={4} onClose={mockOnClose} />);

        fireEvent.click(screen.getByRole('button', { name: 'Default color' }));

        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'setClipColor',
            payload: { clipId: 'clip1', color: '' },
        });
        expect(mockOnClose).toHaveBeenCalled();
    });

    it('names each clip color chip apart, Default first', () => {
        render(<ClipContextMenu x={0} y={0} clipId="clip1" splitBeat={4} onClose={mockOnClose} />);

        const chips = screen.getAllByRole('button', { name: /^(Default color|Set color )/ });

        expect(chips.map((chip) => chip.getAttribute('aria-label'))).toEqual([
            'Default color',
            'Set color steel blue',
            'Set color muted coral',
            'Set color sage green',
            'Set color dusty amber',
            'Set color muted plum',
            'Set color dusty rose',
            'Set color slate teal',
            'Set color warm terracotta',
        ]);
    });

    it.each([
        { name: 'steel blue', color: 'oklch(0.40 0.08 250)' },
        { name: 'sage green', color: 'oklch(0.40 0.08 150)' },
        { name: 'warm terracotta', color: 'oklch(0.39 0.08 45)' },
    ])('writes $color when the $name chip is picked', ({ name, color }) => {
        render(<ClipContextMenu x={0} y={0} clipId="clip1" splitBeat={4} onClose={mockOnClose} />);

        fireEvent.click(screen.getByRole('button', { name: `Set color ${name}` }));

        expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'setClipColor',
            payload: { clipId: 'clip1', color },
        });
    });

    it.each([
        ['', 'Default color'],
        ['oklch(0.40 0.08 150)', 'Set color sage green'],
    ])('presses only the chip of a clip coloured %j', async (color, label) => {
        const { trackStore } = await import('../../../stores/trackStore');
        const previous = trackStore.value!;
        trackStore.set({
            ...previous,
            tracks: previous.tracks.map((track) => ({
                ...track,
                clips: track.clips.map((clip) => ({ ...clip, color })),
            })),
        });

        try {
            render(<ClipContextMenu x={0} y={0} clipId="clip1" splitBeat={4} onClose={mockOnClose} />);

            expect(screen.getByRole('button', { pressed: true })).toHaveAccessibleName(label);
        } finally {
            trackStore.set(previous);
        }
    });

    it('dispatches stripSilence through executeUserAppAction and closes menu', () => {
        render(<ClipContextMenu x={0} y={0} clipId="clip1" splitBeat={4} onClose={mockOnClose} />);

        fireEvent.click(screen.getByRole('button', { name: 'Strip Silence' }));

        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'stripSilence',
            payload: { clipId: 'clip1' },
        });
        expect(mockOnClose).toHaveBeenCalled();
    });
});
