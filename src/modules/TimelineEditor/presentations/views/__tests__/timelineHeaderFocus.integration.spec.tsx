import { useRef } from 'react';

import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { getProductionCommandHandlerMaps } from '#/app/getProductionCommandHandlerMaps';
import { LONG_PRESS_MS } from '#/components/daw/useLongPress';
import { TooltipProvider } from '#/components/ui/tooltip';
import { Container } from '#/infra/di/Container';
import { createEventBus } from '#/infra/events/createEventBus';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import {
    AdjustmentLayerStrip,
    ArrangementBar,
    BeatRulerBar,
    TrackListView,
} from '#/modules/Arrangement/presentations/views';
import {
    adjustmentLayerStore,
    clipSelectionStore,
    defaultTrackState,
    markerStore,
    timelineViewStore,
    trackStore,
} from '#/modules/Arrangement/stores';
import { normalizeTrack, setArrangementEventBus, setTrackStoreState } from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, getHandlerMap } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    registerProductionCommandHandlers,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    undo,
} from '#/modules/Command/useCases';
import { useGlobalKeyboardShortcuts } from '#/modules/CommandInterface/presentations/views';
import {
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { chordTrackStore } from '#/modules/MIDI/stores';
import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';
import { timeSignatureMapStore } from '#/modules/Transport/stores';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';
import { pressWithMouse } from '#/utils/UI/__tests__/pressWithMouse';

import { ArrangeTimelineColumn } from '../ArrangeView/ArrangeTimelineColumn';
import { useArrangeViewLayout } from '../ArrangeView/useArrangeViewLayout';
import { useArrangeViewState } from '../ArrangeView/useArrangeViewState';
import { openChordPicker, useChordTrackController } from '../Timeline/chordTrack/useChordTrackController';
import { ChordTrackLane } from '../Timeline/ChordTrackLane';

// The canvas and the overview under it are not header items, and draw on a canvas this DOM has none of.
vi.mock('#/modules/Arrangement/presentations/views', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/presentations/views')>()),
    TimelineSurface: () => null,
    TimelineMinimap: () => null,
}));

// A track row's level meter reads the audio engine, which this DOM has none of.
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    getTrackAnalyser: () => null,
}));

type NotificationEvents = {
    'ui.notify': NotifyPayload;
    'ui.confirm': ConfirmPayload;
    'ui.prompt': PromptPayload;
};

beforeEach(() => {
    fillCommandRegisteredPorts();
});

/** The timeline column as the arrange view builds it. */
const ColumnHost = ({ withTrackList = false }: { withTrackList?: boolean }) => {
    useGlobalKeyboardShortcuts();
    const arrangeRowRef = useRef<HTMLDivElement>(null);
    const timelineContainerRef = useRef<HTMLDivElement>(null);
    const layout = useArrangeViewLayout({ arrangeRowRef, timelineContainerRef });
    const state = useArrangeViewState();
    const chordPicker = useChordTrackController({
        state: state.chordState,
        pixelsPerBeat: state.pixelsPerBeat,
        scrollX: state.scrollX,
        viewportWidth: layout.viewportWidth,
    });
    return (
        <>
            {withTrackList ? (
                <TrackListView extraHeaderHeight={0} onAddChord={(opener) => openChordPicker(chordPicker, opener)} />
            ) : null}
            <ArrangeTimelineColumn
                layout={layout}
                state={state}
                timelineContainerRef={timelineContainerRef}
                chordPicker={chordPicker}
            />
        </>
    );
};

/** The header rows as the timeline column stacks them, beside a button that is none of their items. */
const Host = () => {
    useGlobalKeyboardShortcuts();
    return (
        <>
            <button type="button">A track button</button>
            <ArrangementBar pixelsPerBeat={10} scrollX={0} />
            <AdjustmentLayerStrip pixelsPerBeat={10} scrollX={0} />
            <BeatRulerBar />
            <ChordTrackLane pixelsPerBeat={10} scrollX={0} viewportWidth={1000} />
        </>
    );
};

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

const named = (name: RegExp) => () => screen.getByRole('button', { name });
const intro = named(/^Intro, bar/);
const verse = named(/^Verse, bar/);
const flag = named(/^Drop, bar/);
const chord = named(/^C chord at beat 4/);
const region = named(/^Adjustment region, beats 8/);
const regionEdge = () => screen.getByRole('separator', { name: 'Region end' });

/** One audio track holding one clip, for Delete to take. */
const trackWithClip = () =>
    normalizeTrack({
        id: 'track-1',
        name: 'Track 1',
        kind: 'audio',
        clips: [
            {
                id: 'clip-1',
                trackId: 'track-1',
                name: 'Test Clip',
                startBeat: 0,
                endBeat: 4,
                type: 'audio',
                audioBufferId: 'buffer-1',
                fadeInBeats: 0,
                fadeOutBeats: 0,
                gain: 1,
                color: '#ff0000',
                locked: false,
                muted: false,
            },
        ],
    });

const clipIds = () => trackStore.value?.tracks.flatMap((track) => track.clips.map((clip) => clip.id));
const headerContents = () => ({
    sections: markerStore.value?.sections.length,
    markers: markerStore.value?.markers.length,
    chords: chordTrackStore.value?.events.length,
    regions: adjustmentLayerStore.value?.layers[0]?.regions.length,
});
const AS_SEEDED = { sections: 2, markers: 1, chords: 1, regions: 1 };

async function pressKey(key: string, init: KeyboardEventInit = {}): Promise<void> {
    await act(async () => {
        fireEvent.keyDown(document.activeElement!, { key, code: key === ' ' ? 'Space' : key, ...init });
    });
}

async function rightClick(target: HTMLElement): Promise<void> {
    pressWithMouse(target, { button: 2, clientX: 90 });
    await act(async () => {
        fireEvent.contextMenu(target, { clientX: 90, clientY: 10 });
    });
    expect(screen.getByRole('menu')).toBeInTheDocument();
}

/** A touch held on an item: no mouse event reaches it before its menu opens. */
function longPress(target: HTMLElement): void {
    vi.useFakeTimers();
    fireEvent.pointerDown(target, { pointerType: 'touch', pointerId: 7, button: 0, clientX: 90, clientY: 10 });
    act(() => {
        vi.advanceTimersByTime(LONG_PRESS_MS);
    });
    vi.useRealTimers();
    expect(screen.getByRole('menu')).toBeInTheDocument();
}

describe('the timeline header items against the real shortcut listener and action path', () => {
    beforeEach(() => {
        Container.clear();
        setNotificationEventBus(createEventBus<NotificationEvents>());
        setArrangementEventBus(createEventBus<Record<string, never>>());
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('timeline header focus integration');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerProductionCommandHandlers(getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true }));
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        projectStore.set({ ...structuredClone(defaultProjectStoreState), loading: false, initialized: true });
        timelineViewStore.set({ scrollX: 0, scrollY: 0, pixelsPerBeat: 10, autoScrollEnabled: true });
        timeSignatureMapStore.set({ changes: [{ id: 'ts-1', beat: 0, numerator: 4, denominator: 4 }] });
        markerStore.set({
            markers: [{ id: 'mk-1', beat: 12, name: 'Drop', color: '' }],
            sections: [
                { id: 'sec-1', startBeat: 0, endBeat: 16, name: 'Intro', color: '' },
                { id: 'sec-2', startBeat: 16, endBeat: 32, name: 'Verse', color: '' },
            ],
        });
        chordTrackStore.set({
            enabled: false,
            events: [{ id: 'c1', beat: 4, duration: 4, root: 0, quality: 'major' }],
        });
        adjustmentLayerStore.set({
            layers: [
                {
                    id: 'layer-1',
                    name: 'Lift',
                    effectType: 'volume',
                    parameters: [],
                    affectedTrackIds: [],
                    insertionIndex: 0,
                    regions: [{ id: 'r1', startBeat: 8, endBeat: 16, blend: 1, fadeInBeats: 0, fadeOutBeats: 0 }],
                    enabled: true,
                    mix: 1,
                    color: '#336699',
                },
            ],
        });
        setTrackStoreState({
            ...structuredClone(defaultTrackState),
            tracks: [trackWithClip()],
            selectedTrackId: 'track-1',
        });
        clipSelectionStore.set({
            ...clipSelectionStore.value!,
            selectedClipId: 'clip-1',
            selectedClipIds: ['clip-1'],
        });
        // The seeds reach project truth now, as they would have by the next frame.
        flushAutomergeStorageWrites();
        Object.assign(HTMLElement.prototype, { setPointerCapture: vi.fn(), releasePointerCapture: vi.fn() });
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
        Reflect.deleteProperty(HTMLElement.prototype, 'setPointerCapture');
        Reflect.deleteProperty(HTMLElement.prototype, 'releasePointerCapture');
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        setTrackStoreState(structuredClone(defaultTrackState));
        markerStore.set({ markers: [], sections: [] });
        chordTrackStore.set({ enabled: false, events: [] });
        adjustmentLayerStore.set({ layers: [] });
        timeSignatureMapStore.set({ changes: [] });
        projectStore.set(structuredClone(defaultProjectStoreState));
        Container.clear();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    const renderHeader = () => {
        render(<Host />, { wrapper: TooltipProvider });
        return vi.spyOn(getHandlerMap().togglePlayback!, 'execute').mockReturnValue(undefined);
    };

    const expectTransportAndClips = async (toggled: ReturnType<typeof renderHeader>): Promise<void> => {
        await pressKey(' ');
        await expect.poll(() => toggled.mock.calls.length).toBe(1);
        await pressKey('Delete');
        await expect.poll(clipIds).toEqual([]);
        expect(headerContents()).toEqual(AS_SEEDED);
    };

    const items = [
        ['the Intro section', intro],
        ['a marker flag', flag],
        ['a chord', chord],
        ['a region', region],
        ['a region edge', regionEdge],
    ] as const;
    const pressed = [
        ['the Intro section', intro],
        ['the Verse section', verse],
        ['a marker flag', flag],
        ['a chord', chord],
        ['a region', region],
    ] as const;

    it.each(
        items.flatMap(([heldName, held]) =>
            pressed.map(([targetName, target]) => ({ heldName, held, targetName, target }))
        )
    )(
        'leaves Space and Delete to the transport and the clips: $heldName focused by key, $targetName pressed',
        async ({ held, target }) => {
            const toggled = renderHeader();
            act(() => held().focus());

            pressWithMouse(target(), { clientX: 90 });

            expect(document.body).toHaveFocus();
            await expectTransportAndClips(toggled);
        }
    );

    it.each([
        ['body', region],
        ['end edge', regionEdge],
    ])('leaves Delete to the clips after a region’s %s is middle-pressed', async (_name, target) => {
        const toggled = renderHeader();

        await act(async () => {
            pressWithMouse(target(), { button: 1, clientX: 90 });
        });

        await pressKey(' ');
        await expect.poll(() => toggled.mock.calls.length).toBe(1);
        await pressKey('Delete');
        await expect.poll(clipIds).toEqual([]);
        expect(headerContents()).toEqual(AS_SEEDED);
    });

    it.each([
        ['body', region],
        ['start edge', () => screen.getByRole('separator', { name: 'Region start' })],
        ['end edge', regionEdge],
        ['fade-in handle', () => screen.getByRole('slider', { name: 'Fade in' })],
        ['fade-out handle', () => screen.getByRole('slider', { name: 'Fade out' })],
    ])('leaves Delete to the clips after a region’s %s is right-clicked', async (_name, target) => {
        const toggled = renderHeader();
        await rightClick(target());

        await pressKey('Escape');

        await expect.poll(() => screen.queryByRole('menu')).toBeNull();
        await expectTransportAndClips(toggled);
    });

    it('puts the focus on the ruler when a key removes the last chord in the timeline column', async () => {
        // The column draws the chords inside its measured width, which this DOM leaves at 0.
        vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1000);
        render(<ColumnHost />, { wrapper: TooltipProvider });
        act(() => chord().focus());

        await pressKey('Delete');

        await expect.poll(() => screen.queryByRole('region', { name: 'Chord track' })).toBeNull();
        expect(screen.getByLabelText('Beat ruler')).toHaveFocus();
    });

    const optionsKey = () => screen.getByRole('button', { name: /^Chord track options/ });
    const lane = () => screen.queryByRole('region', { name: 'Chord track' });
    const saidTimes = (text: string): number =>
        screen.getAllByRole('status').filter((status) => status.textContent.includes(text)).length;

    /** Asked on the empty lane, from whatever holds the focus, as a context-menu key or a right press does. */
    const openLaneMenu = async (): Promise<void> => {
        await act(async () => {
            fireEvent.contextMenu(lane()!, { clientX: 300, clientY: 10 });
        });
        expect(screen.getByRole('menu', { name: 'Add chord' })).toBeInTheDocument();
    };

    type Removal = {
        removal: string;
        text: string;
        /** Where a key leaves the focus while the row stays. */
        byKeyKeeps: () => HTMLElement;
        byKey: () => Promise<void>;
        byPointer: () => Promise<void>;
        /** Where the focus is after a pointer removed, the row staying. */
        byPointerLeaves: () => HTMLElement;
    };
    const removals: Removal[] = [
        {
            removal: 'its last chord is deleted',
            text: 'Removed C chord at beat 4.',
            byKeyKeeps: optionsKey,
            byPointerLeaves: () => document.body,
            byKey: async () => {
                act(() => chord().focus());
                await pressKey('Delete');
            },
            byPointer: async () => {
                pressWithMouse(chord(), { button: 2, clientX: 50 });
                await act(async () => {
                    fireEvent.contextMenu(chord(), { clientX: 50, clientY: 10 });
                });
                await act(async () => {
                    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete Chord' }), { detail: 1 });
                });
            },
        },
        {
            removal: 'all chords are cleared from the lane menu',
            text: 'Removed all chords.',
            byKeyKeeps: optionsKey,
            byPointerLeaves: () => document.body,
            byKey: async () => {
                act(() => optionsKey().focus());
                await openLaneMenu();
                await act(async () => {
                    fireEvent.click(screen.getByRole('menuitem', { name: 'Clear All Chords' }), { detail: 0 });
                });
            },
            byPointer: async () => {
                await openLaneMenu();
                await act(async () => {
                    fireEvent.click(screen.getByRole('menuitem', { name: 'Clear All Chords' }), { detail: 1 });
                });
            },
        },
        {
            removal: 'all chords are cleared from the options menu',
            text: 'Removed all chords.',
            byKeyKeeps: optionsKey,
            byPointerLeaves: optionsKey,
            byKey: async () => {
                act(() => optionsKey().focus());
                await pressKey('Enter');
                act(() => screen.getByRole('menuitem', { name: 'Clear All Chords' }).focus());
                await pressKey('Enter');
            },
            byPointer: async () => {
                fireEvent.pointerDown(optionsKey(), { pointerId: 1, button: 0 });
                await act(async () => {
                    fireEvent.click(screen.getByRole('menuitem', { name: 'Clear All Chords' }), { detail: 1 });
                });
            },
        },
    ];

    const renderChordRow = (enabled: boolean): void => {
        chordTrackStore.set({ ...chordTrackStore.value!, enabled });
        flushAutomergeStorageWrites();
        vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1000);
        render(<ColumnHost />, { wrapper: TooltipProvider });
    };

    it.each(removals)('keeps the row and the focus on it when, following on, $removal by key', async (removal) => {
        renderChordRow(true);

        await removal.byKey();

        await expect.poll(() => chordTrackStore.value?.events).toEqual([]);
        await expect.poll(() => saidTimes(removal.text)).toBe(1);
        expect(lane()).toBeInTheDocument();
        await expect.poll(() => document.activeElement).toBe(removal.byKeyKeeps());
    });

    it.each(removals)('takes the focus nowhere new when, following on, $removal by pointer', async (removal) => {
        renderChordRow(true);

        await removal.byPointer();

        await expect.poll(() => chordTrackStore.value?.events).toEqual([]);
        await expect.poll(() => saidTimes(removal.text)).toBe(1);
        expect(lane()).toBeInTheDocument();
        await expect.poll(() => document.activeElement).toBe(removal.byPointerLeaves());
    });

    it.each(removals)('lets the row go and puts the focus on the ruler when $removal by key', async (removal) => {
        renderChordRow(false);

        await removal.byKey();

        await expect.poll(lane).toBeNull();
        expect(saidTimes(removal.text)).toBe(1);
        await expect.poll(() => document.activeElement).toBe(screen.getByLabelText('Beat ruler'));
    });

    it.each(removals)('lets the row go and moves no focus to the ruler when $removal by pointer', async (removal) => {
        renderChordRow(false);

        await removal.byPointer();

        await expect.poll(lane).toBeNull();
        expect(saidTimes(removal.text)).toBe(1);
        expect(screen.getByLabelText('Beat ruler')).not.toHaveFocus();
    });

    it.each([
        ['the options menu', 'key'],
        ['the options menu', 'pointer'],
        ['the lane menu', 'key'],
        ['the lane menu', 'pointer'],
    ])('lets the empty row go when following is switched off from %s by %s', async (menu, by) => {
        chordTrackStore.set({ enabled: true, events: [] });
        renderChordRow(true);
        const detail = by === 'key' ? 0 : 1;

        if (menu === 'the lane menu') {
            act(() => optionsKey().focus());
            await openLaneMenu();
        } else if (by === 'key') {
            act(() => optionsKey().focus());
            await pressKey('Enter');
        } else {
            fireEvent.pointerDown(optionsKey(), { pointerId: 1, button: 0 });
        }
        await act(async () => {
            fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Harmonic Following' }), { detail });
        });

        await expect.poll(lane).toBeNull();
        expect(saidTimes('Removed')).toBe(0);
        const focused = by === 'key' ? screen.getByLabelText('Beat ruler') : document.body;
        await expect.poll(() => document.activeElement).toBe(focused);
    });

    it('keeps the focus on the options key when following is switched off with chords left', async () => {
        renderChordRow(true);
        act(() => optionsKey().focus());
        await pressKey('Enter');

        await act(async () => {
            fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Harmonic Following' }), { detail: 0 });
        });

        await expect.poll(() => chordTrackStore.value?.enabled).toBe(false);
        expect(lane()).toBeInTheDocument();
        await expect.poll(() => document.activeElement).toBe(optionsKey());
    });

    const BREAK = { id: 'mk-2', beat: 20, name: 'Break', color: '' };
    const OUTRO_FLAG = { id: 'mk-3', beat: 28, name: 'Fill', color: '' };
    const OUTRO = { id: 'sec-3', startBeat: 32, endBeat: 48, name: 'Outro', color: '' };

    const addHeaderItems = (): void => {
        const stored = markerStore.value!;
        markerStore.set({ markers: [...stored.markers, BREAK, OUTRO_FLAG], sections: [...stored.sections, OUTRO] });
        flushAutomergeStorageWrites();
    };

    /** A collaborator, an undo or the assistant takes a marker or a section away. */
    const removeFromOutside = async (itemId: string): Promise<void> => {
        const stored = markerStore.value!;
        await act(async () => {
            markerStore.set({
                markers: stored.markers.filter((marker) => marker.id !== itemId),
                sections: stored.sections.filter((section) => section.id !== itemId),
            });
            flushAutomergeStorageWrites();
        });
    };

    /** The window losing the focus blurs what holds it and leaves it the active element. */
    const blurWindow = async (): Promise<void> => {
        const focused = document.activeElement!;
        await act(async () => {
            fireEvent.blur(focused);
            fireEvent.focusOut(focused);
        });
    };

    const expectDeleteToTakeNoClip = async (): Promise<void> => {
        const { markers, sections } = markerStore.value!;
        await pressKey('Delete');
        await expect
            .poll(() => markerStore.value!.markers.length + markerStore.value!.sections.length)
            .toBe(markers.length + sections.length - 1);
        expect(clipIds()).toEqual(['clip-1']);
    };

    const holders = [
        { holder: 'the item', hold: async () => {} },
        { holder: 'its name field', hold: () => pressKey('Enter') },
    ];
    const rows = [
        { rowName: 'a marker flag', item: flag, itemId: 'mk-1', neighbour: named(/^Break, bar/) },
        { rowName: 'a section', item: intro, itemId: 'sec-1', neighbour: verse },
    ];

    it.each(rows.flatMap((row) => holders.map((held) => ({ ...row, ...held }))))(
        'keeps $rowName the owner when the window loses the focus on $holder',
        async ({ item, itemId, neighbour, hold }) => {
            renderHeader();
            addHeaderItems();
            await act(async () => {});
            act(() => item().focus());
            await hold();

            await blurWindow();
            await removeFromOutside(itemId);

            await expect.poll(() => document.activeElement).toBe(neighbour());
            await expectDeleteToTakeNoClip();
        }
    );

    /**
     * A window without the focus sends no focus event for a `focus()` until it comes back: the item
     * becomes the active element and hears nothing of it.
     */
    const withholdFocusEvents = (target: HTMLElement): (() => void) => {
        const swallow = (event: Event): void => {
            if (event.target === target) {
                event.stopImmediatePropagation();
            }
        };
        window.addEventListener('focus', swallow, true);
        window.addEventListener('focusin', swallow, true);
        return () => {
            window.removeEventListener('focus', swallow, true);
            window.removeEventListener('focusin', swallow, true);
        };
    };

    it.each(rows)(
        'keeps $rowName the owner when the window loses the focus on its menu opened by key',
        async ({ item, itemId, neighbour }) => {
            renderHeader();
            addHeaderItems();
            await act(async () => {});
            act(() => item().focus());
            await pressKey('F10', { shiftKey: true });

            const hearFocusAgain = withholdFocusEvents(item());
            await blurWindow();
            hearFocusAgain();
            expect(screen.queryByRole('menu')).toBeNull();
            expect(item()).toHaveFocus();
            await removeFromOutside(itemId);

            await expect.poll(() => document.activeElement).toBe(neighbour());
            await expectDeleteToTakeNoClip();
        }
    );

    it.each(
        rows.flatMap((row) =>
            [
                { closing: 'Escape', close: () => pressKey('Escape') },
                { closing: 'the window losing the focus', close: blurWindow },
            ].map((way) => ({ ...row, ...way }))
        )
    )(
        'lets $rowName go once $closing has closed the menu the pointer opened on it',
        async ({ item, itemId, close }) => {
            const toggled = renderHeader();
            addHeaderItems();
            await act(async () => {});
            await rightClick(item());

            await close();
            expect(screen.queryByRole('menu')).toBeNull();
            await removeFromOutside(itemId);

            expect(document.body).toHaveFocus();
            await pressKey(' ');
            await expect.poll(() => toggled.mock.calls.length).toBe(1);
            await pressKey('Delete');
            await expect.poll(clipIds).toEqual([]);
        }
    );

    const thirdItems = [
        { ...rows[0]!, second: named(/^Break, bar/), secondId: 'mk-2', third: named(/^Fill, bar/) },
        { ...rows[1]!, second: verse, secondId: 'sec-2', third: named(/^Outro, bar/) },
    ];

    it.each(thirdItems)(
        'makes the neighbour of $rowName the owner though the window has not told of its focus',
        async ({ item, itemId, second, secondId, third }) => {
            renderHeader();
            addHeaderItems();
            await act(async () => {});
            act(() => item().focus());
            await blurWindow();

            const neighbour = second();
            const hearFocusAgain = withholdFocusEvents(neighbour);
            await removeFromOutside(itemId);
            await expect.poll(() => document.activeElement).toBe(neighbour);
            hearFocusAgain();
            await removeFromOutside(secondId);

            await expect.poll(() => document.activeElement).toBe(third());
            await expectDeleteToTakeNoClip();
        }
    );

    it.each(rows)(
        'saves the name and leaves the focus on no item when the window blurs a field a double-click opened on $rowName',
        async ({ item, itemId }) => {
            const toggled = renderHeader();
            await act(async () => {
                fireEvent.doubleClick(item());
            });
            fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Bridge' } });

            await blurWindow();

            const { markers, sections } = markerStore.value!;
            await expect
                .poll(() => [...markerStore.value!.markers, ...markerStore.value!.sections])
                .toContainEqual(expect.objectContaining({ id: itemId, name: 'Bridge' }));
            expect(screen.queryByRole('textbox')).toBeNull();
            expect(document.body).toHaveFocus();
            await pressKey(' ');
            await expect.poll(() => toggled.mock.calls.length).toBe(1);
            await pressKey('Delete');
            await expect.poll(clipIds).toEqual([]);
            expect(markerStore.value!.markers).toHaveLength(markers.length);
            expect(markerStore.value!.sections).toHaveLength(sections.length);
        }
    );

    const heldRows = [
        {
            rowName: 'a marker flag',
            first: flag,
            second: named(/^Break, bar/),
            secondId: 'mk-2',
            neighbour: named(/^Fill, bar/),
        },
        { rowName: 'a section', first: intro, second: verse, secondId: 'sec-2', neighbour: named(/^Outro, bar/) },
    ];
    const firstMenus = [
        {
            opened: 'by key',
            open: async (item: () => HTMLElement) => {
                act(() => item().focus());
                await pressKey('F10', { shiftKey: true });
            },
        },
        { opened: 'by pointer', open: (item: () => HTMLElement) => rightClick(item()) },
    ];

    it.each(heldRows.flatMap((row) => firstMenus.map((menu) => ({ ...row, ...menu }))))(
        'makes $rowName the owner when a long press moves the menu opened $opened to it',
        async ({ first, second, secondId, neighbour, open }) => {
            renderHeader();
            addHeaderItems();
            await act(async () => {});
            await open(first);

            longPress(second());
            await removeFromOutside(secondId);

            await expect.poll(() => document.activeElement).toBe(neighbour());
            await expectDeleteToTakeNoClip();
        }
    );

    const chordMenu = () => screen.queryByRole('menu', { name: 'Chord actions for C' });
    const pickerChord = () => screen.queryByRole('button', { name: 'Cm' });

    const openPickerFromAddTrack = async (): Promise<void> => {
        fireEvent.pointerDown(screen.getByRole('button', { name: 'Add track' }), { pointerId: 1, button: 0 });
        await act(async () => {
            fireEvent.click(screen.getByRole('menuitem', { name: 'Add Chord' }));
        });
        await expect.poll(() => document.activeElement?.closest('[data-chord-picker]')).toBeTruthy();
    };

    /** A right-click on the chord itself, which spans 40px to 80px of the lane. */
    const rightClickChord = async (): Promise<void> => {
        pressWithMouse(chord(), { button: 2, clientX: 50 });
        await act(async () => {
            fireEvent.contextMenu(chord(), { clientX: 50, clientY: 10 });
        });
        expect(chordMenu()).toBeInTheDocument();
    };

    const surfaces = [
        {
            surfaceName: 'the chord menu a key opened',
            surface: chordMenu,
            open: async () => {
                act(() => chord().focus());
                await pressKey('F10', { shiftKey: true });
            },
        },
        {
            surfaceName: 'the chord menu the pointer opened',
            surface: chordMenu,
            open: rightClickChord,
        },
        { surfaceName: 'the chord picker from Add track', surface: pickerChord, open: openPickerFromAddTrack },
    ];
    const otherChord = named(/^D chord at beat 12/);
    const layerRow = () => screen.getByRole('row', { name: 'Lift adjustment layer' });
    const surfacePressSides = [
        ['left', 0],
        ['right', 2],
    ] as const;
    const headerOutsidePresses = [
        { targetName: 'a marker flag', target: flag },
        { targetName: 'a section', target: intro },
        { targetName: 'a region', target: region },
        { targetName: 'another chord', target: otherChord },
    ];

    const closeSurfaceByOutsidePress = async ({
        surface,
        open,
        target,
        focusedAfter,
        button,
    }: {
        surface: () => HTMLElement | null;
        open: () => Promise<void>;
        target: () => HTMLElement;
        focusedAfter: () => HTMLElement;
        button: number;
    }): Promise<typeof AS_SEEDED> => {
        const stored = chordTrackStore.value!;
        chordTrackStore.set({
            ...stored,
            events: [...stored.events, { id: 'c2', beat: 12, duration: 4, root: 2, quality: 'major' }],
        });
        flushAutomergeStorageWrites();
        const contents = { ...AS_SEEDED, chords: 2 };
        // The column draws the chords inside its measured width, which this DOM leaves at 0.
        vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1000);
        render(<ColumnHost withTrackList />, { wrapper: TooltipProvider });
        await open();
        expect(surface()).toBeInTheDocument();

        await pressKey('Delete');

        expect(clipIds()).toEqual(['clip-1']);
        expect(headerContents()).toEqual(contents);

        await act(async () => {
            pressWithMouse(target(), { button, clientX: 90 });
        });

        expect(surface()).toBeNull();
        expect(focusedAfter()).toHaveFocus();
        await pressKey('Delete');
        return contents;
    };

    it.each(
        surfaces.flatMap((shown) =>
            headerOutsidePresses.flatMap((outside) =>
                surfacePressSides.map(([side, button]) => ({ ...shown, ...outside, side, button }))
            )
        )
    )(
        'closes $surfaceName on a $side press on $targetName and only then lets Delete reach the clips',
        async ({ surface, open, target, button }) => {
            const contents = await closeSurfaceByOutsidePress({
                surface,
                open,
                target,
                focusedAfter: () => document.body,
                button,
            });

            await expect.poll(clipIds).toEqual([]);
            expect(headerContents()).toEqual(contents);
        }
    );

    it.each(surfaces.flatMap((shown) => surfacePressSides.map(([side, button]) => ({ ...shown, side, button }))))(
        'closes $surfaceName on a $side press on a layer row and keeps Delete claimed on the row',
        async ({ surface, open, button }) => {
            const contents = await closeSurfaceByOutsidePress({
                surface,
                open,
                target: layerRow,
                focusedAfter: layerRow,
                button,
            });

            expect(layerRow()).toHaveFocus();
            expect(clipIds()).toEqual(['clip-1']);
            expect(headerContents()).toEqual(contents);
        }
    );

    it('keeps the chord menu while the window has lost the focus', async () => {
        renderHeader();
        await rightClickChord();
        const focused = document.activeElement!;

        // The window losing the focus blurs the focused item and leaves it the active element.
        fireEvent.blur(focused);
        fireEvent.focusOut(focused);

        expect(chordMenu()).toBeInTheDocument();
    });

    it('keeps the picker while the focus is on its own surface, between its chords', async () => {
        vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1000);
        render(<ColumnHost withTrackList />, { wrapper: TooltipProvider });
        await openPickerFromAddTrack();
        const surface = pickerChord()!.closest<HTMLElement>('[role="menu"]')!;

        act(() => surface.focus());

        expect(surface).toHaveFocus();
        expect(pickerChord()).toBeInTheDocument();
    });

    it('takes the focus back into the chord menu after a choice that failed', async () => {
        renderHeader();
        let fail = (): void => {};
        vi.spyOn(getHandlerMap().updateChordEvent!, 'execute').mockImplementation(
            () =>
                new Promise<void>((_resolve, reject) => {
                    fail = () => reject(new Error('refused'));
                })
        );
        await rightClickChord();
        await act(async () => {
            fireEvent.click(screen.getByRole('menuitemradio', { name: 'minor' }));
        });
        // A browser drops the focus of a control as it is disabled.
        act(() => (document.activeElement as HTMLElement).blur());

        await act(async () => {
            fail();
        });

        await expect.poll(() => screen.queryByText('Chord change failed. Try again.')).toBeInTheDocument();
        expect(chordMenu()).toContainElement(document.activeElement as HTMLElement);
        await act(async () => {
            pressWithMouse(flag(), { clientX: 90 });
        });
        expect(chordMenu()).toBeNull();
    });

    it('keeps the focus on anything that is not a header item', () => {
        renderHeader();
        const other = screen.getByRole('button', { name: 'A track button' });
        act(() => other.focus());

        for (const [, target] of pressed) {
            pressWithMouse(target(), { clientX: 90 });
            expect(other).toHaveFocus();
        }
    });

    it.each(pressed)('does not hand the focus back after a right-click menu on %s', async (_name, target) => {
        const toggled = renderHeader();
        act(() => flag().focus());
        await rightClick(target());

        await pressKey('Escape');

        await expect.poll(() => screen.queryByRole('menu')).toBeNull();
        expect(document.body).toHaveFocus();
        await expectTransportAndClips(toggled);
    });

    it.each(pressed)('does not hand the focus back after a long press on %s', async (_name, target) => {
        const toggled = renderHeader();
        act(() => regionEdge().focus());
        longPress(target());

        await pressKey('Escape');

        await expect.poll(() => screen.queryByRole('menu')).toBeNull();
        expect(document.body).toHaveFocus();
        await expectTransportAndClips(toggled);
    });

    it.each(pressed)(
        'leaves Delete to the clips after %s is pressed beside a menu opened by key',
        async (_name, target) => {
            const toggled = renderHeader();
            act(() => intro().focus());
            await pressKey('F10', { shiftKey: true });
            expect(screen.getByRole('menu')).toBeInTheDocument();

            await act(async () => {
                pressWithMouse(target(), { clientX: 90 });
            });

            await expect.poll(() => screen.queryByRole('menu')).toBeNull();
            await expectTransportAndClips(toggled);
        }
    );

    it.each(pressed)('closes a menu opened by pointer when %s is pressed', async (_name, target) => {
        const toggled = renderHeader();
        await rightClick(intro());

        await act(async () => {
            pressWithMouse(target(), { clientX: 90 });
        });

        await expect.poll(() => screen.queryByRole('menu')).toBeNull();
        await expectTransportAndClips(toggled);
    });

    it.each([
        ['a section', intro],
        ['a marker flag', flag],
        ['a chord', chord],
        ['a region', region],
    ])('returns to %s when Escape closes the menu a key opened on it', async (_name, item) => {
        renderHeader();
        act(() => item().focus());
        await pressKey('F10', { shiftKey: true });
        expect(screen.getByRole('menu')).toBeInTheDocument();

        await pressKey('Escape');

        await expect.poll(() => screen.queryByRole('menu')).toBeNull();
        expect(item()).toHaveFocus();
    });

    type Layer = NonNullable<typeof adjustmentLayerStore.value>['layers'][number];
    type Region = Layer['regions'][number];

    const regionAt = (id: string, startBeat: number): Region => ({
        id,
        startBeat,
        endBeat: startBeat + 4,
        blend: 1,
        fadeInBeats: 0,
        fadeOutBeats: 0,
    });

    const layerOf = (id: string, name: string, regions: Region[]): Layer => ({
        id,
        name,
        effectType: 'volume',
        parameters: [],
        affectedTrackIds: [],
        insertionIndex: 0,
        regions,
        enabled: true,
        mix: 1,
        color: '#336699',
    });

    const seedLayers = (...layers: Layer[]): void => {
        adjustmentLayerStore.set({ layers });
        flushAutomergeStorageWrites();
    };

    /** Lift holds two regions, and Dip, under it, one. */
    const seedTwoLayers = (): void => {
        seedLayers(
            layerOf('layer-1', 'Lift', [regionAt('r2', 20), regionAt('r1', 8)]),
            layerOf('layer-2', 'Dip', [regionAt('r3', 8)])
        );
    };

    const renderColumn = (): void => {
        vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1000);
        render(<ColumnHost />, { wrapper: TooltipProvider });
    };

    const rowOfLayer = (name: string) => () => screen.getByRole('row', { name: `${name} adjustment layer` });
    const lift = rowOfLayer('Lift');
    const dip = rowOfLayer('Dip');
    const regionFrom = (beat: number) => () =>
        within(lift()).getByRole('button', { name: new RegExp(`^Adjustment region, beats ${String(beat)}\\.`) });
    const firstRegion = regionFrom(8);
    const secondRegion = regionFrom(20);
    const layerKey = (row: () => HTMLElement, name: string) => () => within(row()).getByRole('button', { name });
    const layerMenuItem = (name: string) =>
        within(screen.getByTestId('adjustment-layer-context-menu')).getByRole('button', { name });
    const ruler = () => screen.getByLabelText('Beat ruler');
    const regionIds = () => adjustmentLayerStore.value?.layers[0]?.regions.map(({ id }) => id).sort();
    const layerIds = () => adjustmentLayerStore.value?.layers.map(({ id }) => id);

    /** A key on a button reaches it as a click that counts no presses. */
    const activate = async (target: () => HTMLElement, detail = 0): Promise<void> => {
        await act(async () => {
            fireEvent.click(target(), { detail });
        });
    };

    const focusOn = (target: () => HTMLElement): void => {
        act(() => target().focus());
    };

    const openMenuByKey = async (target: () => HTMLElement): Promise<void> => {
        focusOn(target);
        await pressKey('F10', { shiftKey: true });
        expect(screen.getByRole('menu')).toBeInTheDocument();
    };

    it.each([
        {
            key: 'Delete',
            gone: 'the first region',
            held: firstRegion,
            next: secondRegion,
            left: ['r2'],
            announcement: 'Adjustment region, beats 8.00 to 12.00 removed',
        },
        {
            key: 'Backspace',
            gone: 'the last region',
            held: secondRegion,
            next: firstRegion,
            left: ['r1'],
            announcement: 'Adjustment region, beats 20.00 to 24.00 removed',
        },
    ])('moves on to the region beside $gone when $key removes it', async ({ key, held, next, left, announcement }) => {
        seedTwoLayers();
        renderColumn();
        focusOn(held);

        await pressKey(key);

        await expect.poll(regionIds).toEqual(left);
        await expect.poll(() => document.activeElement).toBe(next());
        await expect.poll(() => saidTimes(announcement)).toBe(1);
    });

    it('goes to the layer’s row when a key removes its only region', async () => {
        seedTwoLayers();
        renderColumn();
        const onlyRegion = () => within(dip()).getByRole('button', { name: /^Adjustment region/ });
        focusOn(onlyRegion);

        await pressKey('Delete');

        await expect.poll(() => adjustmentLayerStore.value?.layers[1]?.regions).toEqual([]);
        await expect.poll(() => document.activeElement).toBe(dip());
        await expect.poll(() => saidTimes('Adjustment region, beats 8.00 to 12.00 removed')).toBe(1);
    });

    it.each([
        { gone: 'a region with another beside it', beats: [20], focused: () => secondRegion() },
        { gone: 'a layer’s only region', beats: [], focused: () => lift() },
    ])('goes on from “Remove Region” chosen by key on $gone', async ({ beats, focused }) => {
        seedLayers(layerOf('layer-1', 'Lift', [regionAt('r1', 8), ...beats.map((beat) => regionAt('r2', beat))]));
        renderColumn();
        await openMenuByKey(firstRegion);

        await activate(() => layerMenuItem('Remove Region'));

        await expect.poll(() => adjustmentLayerStore.value?.layers[0]?.regions.length).toBe(beats.length);
        await expect.poll(() => document.activeElement).toBe(focused());
        await expect.poll(() => saidTimes('Adjustment region, beats 8.00 to 12.00 removed')).toBe(1);
    });

    it.each([
        {
            way: 'the ✕ key',
            remove: () => activate(layerKey(lift, 'Remove layer')),
            from: layerKey(lift, 'Remove layer'),
        },
        {
            way: 'the row’s menu',
            remove: async () => {
                await openMenuByKey(lift);
                await activate(() => layerMenuItem('Remove Layer'));
            },
            from: lift,
        },
        {
            way: 'a region’s menu',
            remove: async () => {
                await openMenuByKey(firstRegion);
                await activate(() => layerMenuItem('Remove Layer'));
            },
            from: firstRegion,
        },
    ])('goes on to the next layer’s row when a key removes a layer by $way', async ({ remove, from }) => {
        seedTwoLayers();
        renderColumn();
        focusOn(from);

        await remove();

        await expect.poll(layerIds).toEqual(['layer-2']);
        await expect.poll(() => document.activeElement).toBe(dip());
        await expect.poll(() => saidTimes('Lift adjustment layer removed')).toBe(1);
    });

    it('goes to the row above when a key removes the layer at the bottom', async () => {
        seedTwoLayers();
        renderColumn();
        focusOn(layerKey(dip, 'Remove layer'));

        await activate(layerKey(dip, 'Remove layer'));

        await expect.poll(layerIds).toEqual(['layer-1']);
        await expect.poll(() => document.activeElement).toBe(lift());
        await expect.poll(() => saidTimes('Dip adjustment layer removed')).toBe(1);
    });

    it.each([
        {
            way: 'the ✕ key',
            from: layerKey(lift, 'Remove layer'),
            remove: () => activate(layerKey(lift, 'Remove layer')),
        },
        {
            way: 'the row’s menu',
            from: lift,
            remove: async () => {
                await openMenuByKey(lift);
                await activate(() => layerMenuItem('Remove Layer'));
            },
        },
    ])('goes to the ruler when a key removes the last layer by $way', async ({ from, remove }) => {
        renderColumn();
        focusOn(from);

        await remove();

        await expect.poll(layerIds).toEqual([]);
        await expect.poll(() => document.activeElement).toBe(ruler());
        await expect.poll(() => saidTimes('Lift adjustment layer removed')).toBe(1);
    });

    it.each([
        { item: 'body', held: secondRegion },
        { item: 'end edge', held: () => within(lift()).getAllByRole('separator', { name: 'Region end' })[1]! },
    ])('goes to the region beside one whose focused $item undo takes away', async ({ held }) => {
        seedLayers(layerOf('layer-1', 'Lift', [regionAt('r1', 8)]));
        renderColumn();
        await act(async () => {
            await executeAppAction({
                type: 'addAdjustmentRegion',
                payload: { layerId: 'layer-1', startBeat: 20, endBeat: 24, blend: 1 },
            });
        });
        focusOn(held);

        await act(async () => {
            await undo();
        });

        await expect.poll(() => adjustmentLayerStore.value?.layers[0]?.regions.length).toBe(1);
        await expect.poll(() => document.activeElement).toBe(firstRegion());
    });

    it('lets Delete take the region beside the focused one undo removes, not the selected clip', async () => {
        seedLayers(layerOf('layer-1', 'Lift', [regionAt('r1', 8)]));
        renderColumn();
        await act(async () => {
            await executeAppAction({
                type: 'addAdjustmentRegion',
                payload: { layerId: 'layer-1', startBeat: 20, endBeat: 24, blend: 1 },
            });
        });
        focusOn(secondRegion);

        await act(async () => {
            await undo();
        });

        await expect.poll(() => document.activeElement).toBe(firstRegion());
        await pressKey('Delete');
        await expect.poll(() => adjustmentLayerStore.value?.layers[0]?.regions).toEqual([]);
        await expect.poll(() => document.activeElement).toBe(lift());
        expect(clipIds()).toEqual(['clip-1']);
    });

    it('goes to the layer’s row when undo takes its focused only region away, and Delete there takes no clip', async () => {
        seedLayers(layerOf('layer-1', 'Lift', []));
        renderColumn();
        await act(async () => {
            await executeAppAction({
                type: 'addAdjustmentRegion',
                payload: { layerId: 'layer-1', startBeat: 8, endBeat: 12, blend: 1 },
            });
        });
        const onlyRegion = () => within(lift()).getByRole('button', { name: /^Adjustment region/ });
        focusOn(onlyRegion);

        await act(async () => {
            await undo();
        });

        await expect.poll(() => adjustmentLayerStore.value?.layers[0]?.regions).toEqual([]);
        await expect.poll(() => document.activeElement).toBe(lift());
        await pressKey('Delete');
        expect(clipIds()).toEqual(['clip-1']);
        expect(adjustmentLayerStore.value?.layers.map((layer) => layer.id)).toEqual(['layer-1']);
    });

    it.each([
        { gone: 'with a layer above', above: true, focused: () => lift() },
        { gone: 'alone', above: false, focused: () => ruler() },
    ])('goes on from a focused layer $gone that undo takes away', async ({ above, focused }) => {
        if (above) {
            seedLayers(layerOf('layer-1', 'Lift', []));
        } else {
            seedLayers();
        }
        renderColumn();
        await act(async () => {
            await executeAppAction({ type: 'createAdjustmentLayer', payload: { name: 'New', effectType: 'volume' } });
        });
        focusOn(rowOfLayer('New'));

        await act(async () => {
            await undo();
        });

        await expect.poll(() => screen.queryByRole('row', { name: 'New adjustment layer' })).toBeNull();
        await expect.poll(() => document.activeElement).toBe(focused());
    });

    it('mounts and focuses a neighbour scrolled out of view, without scrolling the strip to it', async () => {
        seedLayers(layerOf('layer-1', 'Lift', [regionAt('r1', 0), regionAt('r2', 20)]));
        timelineViewStore.set({ ...timelineViewStore.value!, scrollX: 100 });
        renderColumn();
        expect(within(lift()).queryByRole('button', { name: /beats 0\./ })).toBeNull();
        focusOn(secondRegion);
        const focus = vi.spyOn(HTMLElement.prototype, 'focus');

        await pressKey('Delete');

        await expect
            .poll(() => document.activeElement?.getAttribute('aria-label'))
            .toBe('Adjustment region, beats 0.00 to 4.00');
        expect(focus).toHaveBeenLastCalledWith({ preventScroll: true });
    });

    it.each([
        {
            way: 'the ✕ key',
            remove: () => activate(layerKey(lift, 'Remove layer'), 1),
            gone: () => expect.poll(layerIds).toEqual(['layer-2']),
            announcement: 'Lift adjustment layer removed',
        },
        {
            way: '“Remove Layer” from the row’s menu',
            remove: async () => {
                await rightClick(lift());
                await activate(() => layerMenuItem('Remove Layer'), 1);
            },
            gone: () => expect.poll(layerIds).toEqual(['layer-2']),
            announcement: 'Lift adjustment layer removed',
        },
        {
            way: '“Remove Region” from a menu a key opened',
            remove: async () => {
                await openMenuByKey(firstRegion);
                await activate(() => layerMenuItem('Remove Region'), 1);
            },
            gone: () => expect.poll(regionIds).toEqual(['r2']),
            announcement: 'Adjustment region, beats 8.00 to 12.00 removed',
        },
    ])('takes the focus nowhere new when the pointer removes by $way', async ({ remove, gone, announcement }) => {
        seedTwoLayers();
        renderColumn();
        focusOn(lift);

        await remove();

        await gone();
        await act(async () => {});
        expect(document.body).toHaveFocus();
        await expect.poll(() => saidTimes(announcement)).toBe(1);
    });

    it('lets go of the layer too when the pointer removes a region from a menu a key opened', async () => {
        seedTwoLayers();
        renderColumn();
        await openMenuByKey(firstRegion);
        await activate(() => layerMenuItem('Remove Region'), 1);
        await expect.poll(regionIds).toEqual(['r2']);
        await act(async () => {});
        expect(document.body).toHaveFocus();

        await act(async () => {
            await executeAppAction({ type: 'removeAdjustmentLayer', payload: { layerId: 'layer-1' } });
        });

        await expect.poll(layerIds).toEqual(['layer-2']);
        expect(document.body).toHaveFocus();
    });

    it('keeps the focus another layer holds when the pointer removes a region beside it', async () => {
        seedTwoLayers();
        renderColumn();
        focusOn(dip);
        await rightClick(firstRegion());
        await activate(() => layerMenuItem('Remove Region'), 1);
        await expect.poll(regionIds).toEqual(['r2']);
        await expect.poll(() => document.activeElement).toBe(dip());
        await act(async () => {});

        await act(async () => {
            await executeAppAction({ type: 'removeAdjustmentLayer', payload: { layerId: 'layer-2' } });
        });

        await expect.poll(layerIds).toEqual(['layer-1']);
        await expect.poll(() => document.activeElement).toBe(lift());
    });

    it('moves on from a region whose removal by pointer failed, when it is removed later', async () => {
        seedTwoLayers();
        renderColumn();
        vi.spyOn(getHandlerMap().removeAdjustmentRegion!, 'execute').mockImplementationOnce(() =>
            Promise.reject(new Error('refused'))
        );
        const failures: unknown[] = [];
        const record = (reason: unknown): void => {
            failures.push(reason);
        };
        process.on('unhandledRejection', record);
        try {
            await openMenuByKey(firstRegion);
            await activate(() => layerMenuItem('Remove Region'), 1);
            await expect.poll(() => failures.length).toBe(1);
            expect(saidTimes('removed')).toBe(0);
        } finally {
            process.off('unhandledRejection', record);
        }
        focusOn(flag);
        focusOn(firstRegion);

        await act(async () => {
            await executeAppAction({
                type: 'removeAdjustmentRegion',
                payload: { layerId: 'layer-1', regionId: 'r1' },
            });
        });

        await expect.poll(() => document.activeElement).toBe(secondRegion());
    });

    it('leaves the focus where it is when something is removed while it rests elsewhere', async () => {
        seedTwoLayers();
        renderColumn();
        focusOn(firstRegion);
        focusOn(flag);

        await act(async () => {
            await executeAppAction({ type: 'removeAdjustmentLayer', payload: { layerId: 'layer-1' } });
        });

        await expect.poll(layerIds).toEqual(['layer-2']);
        expect(flag()).toHaveFocus();
    });

    it.each([
        { from: 'row', opener: lift, item: 'Edit Parameters…', dialog: 'Adjustment Layer: Lift' },
        { from: 'row', opener: lift, item: 'Affected Tracks…', dialog: 'Affected tracks for Lift' },
        { from: 'region', opener: firstRegion, item: 'Edit Layer Parameters…', dialog: 'Adjustment Layer: Lift' },
        { from: 'region', opener: firstRegion, item: 'Affected Tracks…', dialog: 'Affected tracks for Lift' },
    ])('returns to the $from from the dialog that “$item” opened by key', async ({ opener, item, dialog }) => {
        renderColumn();
        await openMenuByKey(opener);
        await activate(() => layerMenuItem(item));
        expect(screen.getByRole('dialog', { name: dialog })).toBeInTheDocument();

        await pressKey('Escape');

        await expect.poll(() => screen.queryByRole('dialog')).toBeNull();
        await expect.poll(() => document.activeElement).toBe(opener());
    });

    it('hands the row nothing from a dialog opened out of a menu the pointer opened', async () => {
        renderColumn();
        await rightClick(lift());
        await activate(() => layerMenuItem('Affected Tracks…'), 1);

        await pressKey('Escape');

        await expect.poll(() => screen.queryByRole('dialog')).toBeNull();
        expect(lift()).not.toHaveFocus();
    });

    it.each(['Disable layer', 'Affected tracks', 'Remove layer'])(
        'lets no press on “%s” take the focus',
        async (name) => {
            renderColumn();
            const key = layerKey(lift, name)();
            focusOn(flag);

            await act(async () => {
                pressWithMouse(key);
            });

            expect(key).not.toHaveFocus();
            expect(document.body).toHaveFocus();
        }
    );

    const chordAt = (beat: number) => () => screen.getByRole('button', { name: `C chord at beat ${String(beat)}` });

    it('keeps a chord an arrow moved past the edge, and brings the view after it', async () => {
        chordTrackStore.set({
            enabled: true,
            events: [{ id: 'c1', beat: 9.75, duration: 4, root: 0, quality: 'major' }],
        });
        flushAutomergeStorageWrites();
        vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(100);
        render(<ColumnHost />, { wrapper: TooltipProvider });
        focusOn(chordAt(9.75));

        await pressKey('ArrowRight');

        await expect.poll(() => timelineViewStore.value?.scrollX).toBe(64);
        await expect.poll(() => document.activeElement).toBe(chordAt(10)());

        await act(async () => {
            timelineViewStore.set({ ...timelineViewStore.value!, scrollX: 1000 });
        });
        expect(chordAt(10)()).toHaveFocus();
    });

    const removeChordsFromOutside = async (events: { id: string; beat: number }[]): Promise<void> => {
        await act(async () => {
            chordTrackStore.set({
                ...chordTrackStore.value!,
                events: events.map((event) => ({ ...event, duration: 4, root: 0, quality: 'major' as const })),
            });
            flushAutomergeStorageWrites();
        });
    };

    const addChordAt = async (beat: number): Promise<void> => {
        await act(async () => {
            await executeAppAction({
                type: 'addChordEvent',
                payload: { beat, root: 0, quality: 'major', duration: 4 },
            });
        });
    };

    it('goes to the chord beside when something else removes the focused chord, and Delete takes that chord', async () => {
        chordTrackStore.set({
            enabled: true,
            events: [4, 12].map((beat) => ({
                id: `c${String(beat)}`,
                beat,
                duration: 4,
                root: 0,
                quality: 'major' as const,
            })),
        });
        flushAutomergeStorageWrites();
        renderChordRow(true);
        focusOn(chordAt(12));

        await removeChordsFromOutside([{ id: 'c4', beat: 4 }]);

        await expect.poll(() => document.activeElement).toBe(chordAt(4)());
        await pressKey('Delete');
        await expect.poll(() => chordTrackStore.value?.events).toEqual([]);
        expect(clipIds()).toEqual(['clip-1']);
    });

    it('goes to the ruler when something else removes the focused last chord while the row stays', async () => {
        renderChordRow(true);
        focusOn(chord);

        await removeChordsFromOutside([]);

        await expect.poll(lane).toBeInTheDocument();
        await expect.poll(() => document.activeElement).toBe(ruler());
    });

    it('goes to the chord beside when undo takes the focused chord away, and Delete takes that chord', async () => {
        renderChordRow(true);
        await addChordAt(20);
        focusOn(chordAt(20));

        await act(async () => {
            await undo();
        });

        await expect.poll(() => screen.queryByRole('button', { name: 'C chord at beat 20' })).toBeNull();
        await expect.poll(() => document.activeElement).toBe(chord());
        await pressKey('Delete');
        await expect.poll(() => chordTrackStore.value?.events).toEqual([]);
        expect(clipIds()).toEqual(['clip-1']);
    });

    it('goes to the ruler when undo takes the focused last chord away', async () => {
        chordTrackStore.set({ enabled: false, events: [] });
        flushAutomergeStorageWrites();
        renderChordRow(false);
        await addChordAt(20);
        focusOn(chordAt(20));

        await act(async () => {
            await undo();
        });

        await expect.poll(lane).toBeNull();
        await expect.poll(() => document.activeElement).toBe(ruler());
    });

    it('stays off the options key when a chord the focus has left is removed', async () => {
        renderChordRow(true);
        focusOn(chord);
        focusOn(flag);

        await removeChordsFromOutside([]);

        expect(flag()).toHaveFocus();
    });

    it.each([
        { holder: 'a chord', hold: async () => focusOn(chord) },
        { holder: 'the options key', hold: async () => focusOn(optionsKey) },
        {
            holder: 'the picker opened from it',
            hold: async () => {
                focusOn(optionsKey);
                await pressKey('Enter');
                await activate(() => screen.getByRole('menuitem', { name: 'Add Chord' }));
                await expect
                    .poll(() => document.activeElement?.closest('[role="menu"]')?.getAttribute('aria-label'))
                    .toBe('Choose a chord');
            },
        },
    ])('goes to the ruler when something else takes the row while $holder has the focus', async ({ hold }) => {
        renderChordRow(false);
        await hold();

        await removeChordsFromOutside([]);

        await expect.poll(lane).toBeNull();
        await expect.poll(() => document.activeElement).toBe(ruler());
    });

    it.each([
        { rest: 'on a control outside the row', move: () => focusOn(flag), left: () => flag() },
        { rest: 'nowhere', move: () => {}, left: () => document.body },
    ])('leaves the focus $rest after a chord was deleted from its menu', async ({ move, left }) => {
        chordTrackStore.set({
            ...chordTrackStore.value!,
            events: [4, 8].map((beat) => ({
                id: `c${String(beat)}`,
                beat,
                duration: 4,
                root: 0,
                quality: 'major',
            })),
        });
        renderChordRow(false);
        // A browser removes the chosen item while React commits, which drops the blur. jsdom blurs a
        // disabled or removed control later, from a timer, where React would hear it.
        const dropMenuBlur = (event: FocusEvent): void => {
            const fromMenu = event.target instanceof Element && event.target.matches('[role^="menuitem"]');
            if (fromMenu && event.relatedTarget === null) {
                event.stopPropagation();
            }
        };
        window.addEventListener('focusout', dropMenuBlur, true);
        onTestFinished(() => window.removeEventListener('focusout', dropMenuBlur, true));
        pressWithMouse(chord(), { button: 2, clientX: 50 });
        await act(async () => {
            fireEvent.contextMenu(chord(), { clientX: 50, clientY: 10 });
        });
        await act(async () => {
            fireEvent.click(screen.getByRole('menuitem', { name: 'Delete Chord' }), { detail: 1 });
        });
        await expect.poll(() => chordTrackStore.value?.events.length).toBe(1);
        move();
        // React puts a focused control back after its commit, so the ruler taking it shows only here.
        const taken = vi.fn();
        ruler().addEventListener('focus', taken);

        await removeChordsFromOutside([]);

        await expect.poll(lane).toBeNull();
        expect(taken).not.toHaveBeenCalled();
        expect(left()).toHaveFocus();
    });

    it.each([
        { closed: 'Escape closed', close: () => pressKey('Escape'), held: 1 },
        {
            closed: 'a picked chord closed',
            close: () => activate(() => screen.getByRole('button', { name: 'Cm' })),
            held: 2,
        },
    ])('goes to the ruler when the row goes after $closed its picker', async ({ close, held }) => {
        renderChordRow(false);
        focusOn(optionsKey);
        await pressKey('Enter');
        await activate(() => screen.getByRole('menuitem', { name: 'Add Chord' }));
        await expect
            .poll(() => document.activeElement?.closest('[role="menu"]')?.getAttribute('aria-label'))
            .toBe('Choose a chord');

        await close();

        await expect.poll(() => chordTrackStore.value?.events.length).toBe(held);
        await expect.poll(() => document.activeElement).toBe(optionsKey());
        await act(async () => {});

        await removeChordsFromOutside([]);

        await expect.poll(lane).toBeNull();
        await expect.poll(() => document.activeElement).toBe(ruler());
    });

    it('leaves the focus elsewhere alone when something else takes the row', async () => {
        renderChordRow(false);
        focusOn(chord);
        focusOn(flag);

        await removeChordsFromOutside([]);

        await expect.poll(lane).toBeNull();
        expect(flag()).toHaveFocus();
    });
});
