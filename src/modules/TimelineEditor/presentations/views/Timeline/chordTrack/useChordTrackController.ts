import {
    type Dispatch,
    type KeyboardEvent,
    type MouseEvent,
    type PointerEvent,
    type RefObject,
    type SetStateAction,
    useEffect,
    useRef,
    useState,
} from 'react';

import { useLongPress } from '#/components/daw/useLongPress';
import { useStore } from '#/infra/store/useStore';
import { revealTimelineSpan } from '#/modules/Arrangement/useCases';
import { executeAppAction, isAppActionCommittedError } from '#/modules/Command/useCases';
import { chordTrackStore } from '#/modules/MIDI/stores';
import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';
import { keyUsesFlats } from '#/utils/Music/MusicalScale';
import { isMacPlatform } from '#/utils/platformCapabilities';
import { createDragTracker } from '#/utils/UI/dragThreshold';
import { keepFocusOnPress, releaseHeaderFocus } from '#/utils/UI/keepFocusOnPress';

import { type LanePointerPosition, useLaneDragSession } from '../../../hooks/useLaneDragSession';

import { getChordEventName } from './chordLabel';
import { handleChordMenuKeyDown } from './chordMenuKeys';
import {
    type ActionEffects,
    type ChordQuality,
    type ChordTrackEvent,
    type ChordTrackViewState,
    type ContextMenuState,
    type DragState,
    findChordEventAtLocalX,
    getDraggedBeat,
    getNextChordBeat,
    opensChordMenuFromKey,
    resolveChordMenuAnchor,
    showsChordRow,
} from './chordTrackModel';
import { useChordOutsidePress } from './useChordOutsidePress';

type ChordTrackUiState = {
    contextMenu: ContextMenuState;
    setContextMenu: Dispatch<SetStateAction<ContextMenuState>>;
    dragState: DragState | null;
    setDragState: Dispatch<SetStateAction<DragState | null>>;
    showAddMenu: boolean;
    setShowAddMenu: Dispatch<SetStateAction<boolean>>;
    pending: boolean;
    setPending: Dispatch<SetStateAction<boolean>>;
    actionError: string | null;
    setActionError: Dispatch<SetStateAction<string | null>>;
    actionStatus: string | null;
    setActionStatus: Dispatch<SetStateAction<string | null>>;
};

type ChordTrackRefs = {
    menuRef: RefObject<HTMLDivElement | null>;
    addRef: RefObject<HTMLDivElement | null>;
    menuOpenerRef: RefObject<HTMLElement | null>;
    /** The control Tab steps on from when it leaves the chord menu. */
    menuAnchorRef: RefObject<HTMLElement | null>;
    /** A menu opened by pointer only gives focus back; it takes it to nothing new. */
    menuByPointerRef: RefObject<boolean>;
    restoreAddFocusRef: RefObject<boolean>;
    /** A removal the lane itself asked for is in flight, and it says where the focus goes. */
    ownRemovalRef: RefObject<boolean>;
    mountedRef: RefObject<boolean>;
    pendingRef: RefObject<boolean>;
    mouseDragRef: RefObject<boolean>;
    suppressDragMenuRef: RefObject<boolean>;
    pixelsPerBeatRef: RefObject<number>;
    eventsRef: RefObject<ChordTrackEvent[]>;
    useFlatsRef: RefObject<boolean>;
};

type ChordTrackControllerOptions = {
    state: ChordTrackViewState;
    pixelsPerBeat: number;
    scrollX: number;
    viewportWidth: number;
    /**
     * Told of the change that takes the chord row away, and the lane with it. A removal passes what to
     * say of it; switching following off removes nothing and passes none.
     */
    onRowGone?: (byKey: boolean, removalText?: string) => void;
};

export type ChordTrackController = ChordTrackUiState &
    ChordTrackRefs & {
        state: ChordTrackViewState;
        pixelsPerBeat: number;
        scrollX: number;
        viewportWidth: number;
        useFlats: boolean;
        onRowGone?: ChordTrackControllerOptions['onRowGone'];
        dragSession: ReturnType<typeof useLaneDragSession>;
        longPress: ReturnType<typeof useLongPress>;
    };

export const useChordTrackController = (options: ChordTrackControllerOptions): ChordTrackController => {
    const [contextMenu, setContextMenu] = useState<ContextMenuState>({ kind: 'none' });
    const [dragState, setDragState] = useState<DragState | null>(null);
    const [showAddMenu, setShowAddMenu] = useState(false);
    const [pending, setPending] = useState(false);
    const [actionError, setActionError] = useState<string | null>(null);
    const [actionStatus, setActionStatus] = useState<string | null>(null);
    const menuRef = useRef<HTMLDivElement>(null);
    const addRef = useRef<HTMLDivElement>(null);
    const menuOpenerRef = useRef<HTMLElement | null>(null);
    const menuAnchorRef = useRef<HTMLElement | null>(null);
    const menuByPointerRef = useRef(false);
    const restoreAddFocusRef = useRef(false);
    const ownRemovalRef = useRef(false);
    const mountedRef = useRef(true);
    const pendingRef = useRef(false);
    const mouseDragRef = useRef(false);
    const suppressDragMenuRef = useRef(false);
    // A drag's move closure outlives the render that armed it; the zoom, chords, and key spelling can change mid-drag.
    const pixelsPerBeatRef = useRef(options.pixelsPerBeat);
    const eventsRef = useRef(options.state.events);
    const { keyRoot, scaleName } = useStore(projectStore, defaultProjectStoreState);
    const useFlats = keyUsesFlats(keyRoot, scaleName);
    const useFlatsRef = useRef(useFlats);
    useEffect(() => {
        pixelsPerBeatRef.current = options.pixelsPerBeat;
        eventsRef.current = options.state.events;
        useFlatsRef.current = useFlats;
    });

    const isOpen = contextMenu.kind !== 'none' || showAddMenu;
    useChordOutsidePress({ menuRef, addRef, isOpen, setContextMenu, setShowAddMenu });

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
            pendingRef.current = false;
        };
    }, []);

    // Declared after the mount effect so that on unmount `mountedRef` is already false when the
    // session's own teardown commits an armed drag: a drag cut off by unmounting is abandoned.
    useEffect(() => {
        const clearPendingMenu = (): void => {
            suppressDragMenuRef.current = false;
        };
        window.addEventListener('blur', clearPendingMenu);
        window.addEventListener('pointerdown', clearPendingMenu, true);
        window.addEventListener('keydown', clearPendingMenu, true);
        return () => {
            window.removeEventListener('blur', clearPendingMenu);
            window.removeEventListener('pointerdown', clearPendingMenu, true);
            window.removeEventListener('keydown', clearPendingMenu, true);
        };
    }, []);

    const dragSession = useLaneDragSession();
    const longPress = useLongPress();

    useEffect(() => {
        if (contextMenu.kind !== 'none') {
            menuRef.current?.querySelector<HTMLButtonElement>('[role^="menuitem"]:not(:disabled)')?.focus();
        }
    }, [contextMenu]);

    useEffect(() => {
        if (!pending && restoreAddFocusRef.current) {
            restoreAddFocusRef.current = false;
            addRef.current?.querySelector<HTMLButtonElement>('button')?.focus();
        }
    }, [pending]);

    return {
        ...options,
        contextMenu,
        setContextMenu,
        dragState,
        setDragState,
        showAddMenu,
        setShowAddMenu,
        pending,
        setPending,
        actionError,
        setActionError,
        actionStatus,
        setActionStatus,
        menuRef,
        addRef,
        menuOpenerRef,
        menuAnchorRef,
        menuByPointerRef,
        restoreAddFocusRef,
        ownRemovalRef,
        mountedRef,
        pendingRef,
        mouseDragRef,
        suppressDragMenuRef,
        pixelsPerBeatRef,
        eventsRef,
        useFlatsRef,
        useFlats,
        dragSession,
        longPress,
    };
};

/** Opens the chord picker for a control outside the lane, which gets the focus back when it closes. */
export const openChordPicker = (
    controller: Pick<ChordTrackController, 'menuOpenerRef' | 'setShowAddMenu'>,
    opener: HTMLElement | null
): void => {
    controller.menuOpenerRef.current = opener;
    controller.setShowAddMenu(true);
};

type DispatchChordAction = (action: Parameters<typeof executeAppAction>[0], effects?: ActionEffects) => Promise<void>;

export type ChordTrackActionContext = ChordTrackController & {
    dispatchAction: DispatchChordAction;
    closeContextMenu: (restoreFocus: boolean) => void;
};

const createDispatchAction = (controller: ChordTrackController): DispatchChordAction => {
    const { pendingRef, mountedRef, setPending, setActionError, setActionStatus } = controller;
    return async (action, effects = {}) => {
        if (pendingRef.current) {
            return;
        }
        pendingRef.current = true;
        setPending(true);
        setActionError(null);
        setActionStatus(null);
        let didCommit = false;
        const applied = (): void => {
            effects.onCommitted?.(didCommit);
            if (mountedRef.current) {
                effects.onApplied?.(didCommit);
            }
        };
        try {
            await executeAppAction(action, {
                onCommitted: () => {
                    didCommit = true;
                },
            });
            applied();
        } catch (error) {
            const isCommitted = isAppActionCommittedError(error);
            if (isCommitted) {
                didCommit = true;
                applied();
            }
            if (mountedRef.current) {
                if (isCommitted) {
                    setActionStatus(null);
                    setActionError('Chord change applied, but undo history could not be recorded.');
                } else {
                    setActionError('Chord change failed. Try again.');
                }
            }
        } finally {
            pendingRef.current = false;
            if (mountedRef.current) {
                effects.onSettled?.();
                setPending(false);
            }
        }
    };
};

const buildActionContext = (controller: ChordTrackController): ChordTrackActionContext => {
    const dispatchAction = createDispatchAction(controller);
    const closeContextMenu = (restoreFocus: boolean): void => {
        controller.setContextMenu({ kind: 'none' });
        if (restoreFocus || controller.menuByPointerRef.current) {
            controller.menuOpenerRef.current?.focus();
        }
    };
    return { ...controller, dispatchAction, closeContextMenu };
};

// ── Drag handling ─────────────────────────────────────────────────
// The session owns capture, the Escape cancel, the drag mark and the blur/hidden/unmount
// teardown; this lane only says what a move, a commit and a cancel do to the chord.
const handleChordPointerDown = (
    context: ChordTrackActionContext,
    pointerEvent: PointerEvent<HTMLButtonElement>,
    event: ChordTrackEvent
): void => {
    // A second finger or pen asks for nothing while another pointer drags a chord.
    if (context.dragSession.hasActiveDrag()) {
        return;
    }
    // Before the guard: a mouse press must reset what the last long press left behind.
    const block = pointerEvent.currentTarget;
    context.longPress.start(pointerEvent, ({ clientX, clientY }) => {
        context.dragSession.cancelDrag();
        openChordMenuAt(context, { lane: block, target: block, clientX, clientY, eventId: event.id });
    });
    // Ctrl+left on macOS is a secondary click: the context menu that follows is all it asks for.
    const isSecondary = pointerEvent.button !== 0 || (pointerEvent.ctrlKey && isMacPlatform());
    if (isSecondary || context.pendingRef.current) {
        return;
    }
    pointerEvent.stopPropagation();
    const readDelta = createDragTracker(pointerEvent.clientX);
    let previewBeat = event.beat;

    const move = ({ clientX }: LanePointerPosition): void => {
        previewBeat = getDraggedBeat(event.beat, readDelta(clientX), context.pixelsPerBeatRef.current);
        context.setDragState({ eventId: event.id, previewBeat });
    };

    const commit = (): void => {
        if (!context.mountedRef.current) {
            return;
        }
        // An undo or a collaborator may have moved or removed the chord during the drag.
        const stored = chordTrackStore.value?.events.find((current) => current.id === event.id);
        if (stored?.beat !== event.beat || context.pendingRef.current || previewBeat === event.beat) {
            context.setDragState(null);
            return;
        }
        void context.dispatchAction(
            { type: 'moveChordEvent', payload: { eventId: event.id, beat: previewBeat } },
            { onSettled: () => context.setDragState(null) }
        );
    };

    const cancel = (): void => context.setDragState(null);

    context.mouseDragRef.current = pointerEvent.pointerType === 'mouse';
    context.dragSession.beginDrag({
        pointerId: pointerEvent.pointerId,
        captureTarget: pointerEvent.currentTarget,
        move,
        commit,
        cancel,
    });
    context.setDragState({ eventId: event.id, previewBeat });
};

// ── Context menu ──────────────────────────────────────────────────
type ChordMenuRequest = {
    /** The element whose left edge the beats are read from: the lane. */
    lane: Element;
    target: EventTarget;
    clientX: number;
    clientY: number;
    /** The chord that was pressed; without one, the chord under the point, if any. */
    eventId?: string;
};

/** The chord the menu was asked for by id, else the one under the point. */
const findPressedChord = (context: ChordTrackActionContext, eventId: string | undefined, localX: number) => {
    if (eventId === undefined) {
        return findChordEventAtLocalX(context.state.events, localX, context.pixelsPerBeat, context.scrollX);
    }
    return context.eventsRef.current.find((current) => current.id === eventId);
};

/** Opens the menu of a chord, or the one that adds at the pointed beat of the empty lane. */
function openChordMenuAt(context: ChordTrackActionContext, request: ChordMenuRequest): void {
    const { lane, target, clientX, clientY, eventId } = request;
    if (context.pendingRef.current) {
        return;
    }
    // Only the pointer asks here; a chord's keys open its menu themselves.
    releaseHeaderFocus();
    const focused = document.activeElement;
    context.menuByPointerRef.current = true;
    context.menuOpenerRef.current = focused instanceof HTMLElement && focused !== document.body ? focused : null;
    context.menuAnchorRef.current = resolveChordMenuAnchor(context.addRef);
    const localX = clientX - lane.getBoundingClientRect().left;
    const hitEvent = findPressedChord(context, eventId, localX);

    if (hitEvent) {
        const opener = target instanceof Element ? target.closest<HTMLButtonElement>('button') : null;
        if (opener?.dataset.chordEventId === hitEvent.id) {
            context.menuAnchorRef.current = opener;
        }
        context.setContextMenu({ kind: 'chord', x: clientX, y: clientY, event: hitEvent });
    } else if (eventId === undefined) {
        const beat = (localX + context.scrollX) / context.pixelsPerBeat;
        context.setContextMenu({ kind: 'empty', x: clientX, y: clientY, beat });
    }
}

/** The open menu lies over chords that a press on it does not ask for. */
const isInChordMenu = (context: ChordTrackActionContext, target: EventTarget): boolean =>
    target instanceof Node && context.menuRef.current?.contains(target) === true;

const handleChordContextMenu = (context: ChordTrackActionContext, event: MouseEvent<HTMLDivElement>): void => {
    event.preventDefault();
    if (context.suppressDragMenuRef.current) {
        context.suppressDragMenuRef.current = false;
        return;
    }
    // The long press that already opened the menu is not asked twice.
    if (context.longPress.hasFired() || isInChordMenu(context, event.target)) {
        return;
    }
    if (context.longPress.isWaiting()) {
        context.longPress.settle();
        context.dragSession.cancelDrag();
    } else if (context.dragSession.hasActiveDrag()) {
        context.dragSession.cancelDrag();
        return;
    }
    openChordMenuAt(context, {
        lane: event.currentTarget,
        target: event.target,
        clientX: event.clientX,
        clientY: event.clientY,
    });
};

/** A long press on the lane itself; a chord's own press is taken by its block. */
const handleLanePointerDown = (context: ChordTrackActionContext, event: PointerEvent<HTMLDivElement>): void => {
    const { target, currentTarget: lane } = event;
    if (!(target instanceof Element) || isInChordMenu(context, target) || context.dragSession.hasActiveDrag()) {
        return;
    }
    if (target.closest('[data-chord-event-id]')) {
        return;
    }
    context.longPress.start(event, ({ clientX, clientY }) => {
        openChordMenuAt(context, { lane, target, clientX, clientY });
    });
};

/**
 * A press on a chord takes no focus. The mouse events a browser emulates after a long press also
 * stop here, so that they do not close its menu as outside presses.
 */
const handleLaneMouseDown = (context: ChordTrackActionContext, event: MouseEvent<HTMLDivElement>): void => {
    if (
        event.button === 2 &&
        (event.buttons & 1) !== 0 &&
        context.mouseDragRef.current &&
        context.dragSession.hasActiveDrag()
    ) {
        context.suppressDragMenuRef.current = true;
        context.dragSession.cancelDrag();
        return;
    }
    const { target } = event;
    if (!(target instanceof Element) || isInChordMenu(context, target)) {
        return;
    }
    if (context.longPress.swallowEmulatedPress(event)) {
        return;
    }
    if (target.closest('[data-chord-event-id]')) {
        keepFocusOnPress(event);
    }
};

const openChordMenuFromKeyboard = (
    context: ChordTrackActionContext,
    keyboardEvent: KeyboardEvent<HTMLButtonElement>,
    event: ChordTrackEvent
): void => {
    if (!opensChordMenuFromKey(keyboardEvent)) {
        return;
    }
    keyboardEvent.preventDefault();
    keyboardEvent.stopPropagation();
    if (context.pendingRef.current) {
        return;
    }
    const rect = keyboardEvent.currentTarget.getBoundingClientRect();
    context.menuByPointerRef.current = false;
    context.menuOpenerRef.current = keyboardEvent.currentTarget;
    context.menuAnchorRef.current = keyboardEvent.currentTarget;
    context.setContextMenu({ kind: 'chord', x: rect.left + rect.width / 2, y: rect.bottom, event });
};

/** Whether what was just written takes the chord row, and with it the lane, off the timeline. */
const isChordRowGone = (): boolean => {
    const stored = chordTrackStore.value;
    return stored !== null && !showsChordRow(stored);
};

/**
 * Runs a write of the lane's own that may take the chord row. Should it, `onRowGone` says where the
 * focus goes, by key or by pointer, so the leaving lane must not.
 */
const dispatchRemoval = (context: ChordTrackActionContext, ...write: Parameters<DispatchChordAction>): void => {
    context.ownRemovalRef.current = true;
    void context.dispatchAction(...write).finally(() => {
        context.ownRemovalRef.current = false;
    });
};

/** A removal asked by key goes on to the add key; one asked by pointer takes focus nowhere new. */
const removeChord = (context: ChordTrackActionContext, event: ChordTrackEvent): void => {
    const byKey = !context.menuByPointerRef.current;
    const text = `Removed ${getChordEventName(event, context.useFlatsRef.current)} chord at beat ${String(event.beat)}.`;
    dispatchRemoval(
        context,
        { type: 'removeChordEvent', payload: { eventId: event.id } },
        {
            onCommitted: (didCommit) => {
                if (isChordRowGone()) {
                    context.onRowGone?.(byKey, didCommit ? text : undefined);
                }
            },
            onApplied: (didCommit) => {
                context.restoreAddFocusRef.current = byKey && !isChordRowGone();
                context.closeContextMenu(false);
                if (didCommit) {
                    context.setActionStatus(text);
                }
            },
        }
    );
};

/** A chord an arrow moved past the edge takes the view after it, as a section does. */
const followChord = (context: ChordTrackActionContext, beat: number, duration: number): void => {
    revealTimelineSpan({
        startBeat: beat,
        endBeat: beat + duration,
        pixelsPerBeat: context.pixelsPerBeat,
        scrollX: context.scrollX,
        viewWidth: context.viewportWidth > 0 ? context.viewportWidth : Infinity,
    });
};

const handleChordKeyDown = (
    context: ChordTrackActionContext,
    keyboardEvent: KeyboardEvent<HTMLButtonElement>,
    event: ChordTrackEvent
): void => {
    if (keyboardEvent.key === 'ArrowLeft' || keyboardEvent.key === 'ArrowRight') {
        keyboardEvent.preventDefault();
        keyboardEvent.stopPropagation();
        if (context.pendingRef.current) {
            return;
        }
        let direction = 1;
        if (keyboardEvent.key === 'ArrowLeft') {
            direction = -1;
        }
        const beat = Math.max(0, event.beat + direction * 0.25);
        if (beat === event.beat) {
            return;
        }
        void context.dispatchAction(
            { type: 'moveChordEvent', payload: { eventId: event.id, beat } },
            {
                onApplied: () => {
                    followChord(context, beat, event.duration);
                    context.setActionStatus(
                        `Moved ${getChordEventName(event, context.useFlatsRef.current)} chord to beat ${String(beat)}.`
                    );
                },
            }
        );
        return;
    }
    if (keyboardEvent.key === 'Delete' || keyboardEvent.key === 'Backspace') {
        keyboardEvent.preventDefault();
        keyboardEvent.stopPropagation();
        if (context.pendingRef.current) {
            return;
        }
        context.menuByPointerRef.current = false;
        removeChord(context, event);
        return;
    }
    openChordMenuFromKeyboard(context, keyboardEvent, event);
};

// ── Add chord at beat from context menu ───────────────────────────
const handleAddAtBeat = (context: ChordTrackActionContext, beat: number, root: number, quality: ChordQuality): void => {
    void context.dispatchAction(
        {
            type: 'addChordEvent',
            payload: { beat: Math.max(0, Math.floor(beat)), root, quality, duration: 4 },
        },
        { onApplied: () => context.closeContextMenu(false) }
    );
};

// ── Add chord from top-bar "+" button ─────────────────────────────
const handleQuickAdd = (context: ChordTrackActionContext, root: number, quality: ChordQuality): void => {
    const beat = getNextChordBeat(context.state.events);
    void context.dispatchAction(
        { type: 'addChordEvent', payload: { beat, root, quality, duration: 4 } },
        { onApplied: () => context.setShowAddMenu(false) }
    );
};

const pickChordQuality = (context: ChordTrackActionContext, quality: ChordQuality): void => {
    if (context.contextMenu.kind !== 'chord') {
        return;
    }
    void context.dispatchAction(
        { type: 'updateChordEvent', payload: { eventId: context.contextMenu.event.id, quality } },
        { onApplied: () => context.closeContextMenu(true) }
    );
};

const pickChordRoot = (context: ChordTrackActionContext, root: number): void => {
    if (context.contextMenu.kind !== 'chord') {
        return;
    }
    void context.dispatchAction(
        { type: 'updateChordEvent', payload: { eventId: context.contextMenu.event.id, root } },
        { onApplied: () => context.closeContextMenu(true) }
    );
};

const deleteChordFromMenu = (context: ChordTrackActionContext): void => {
    if (context.contextMenu.kind !== 'chord') {
        return;
    }
    removeChord(context, context.contextMenu.event);
};

/** Following switched off with no chords left takes the row, as the removal of the last chord does. */
const toggleFollowing = (context: ChordTrackActionContext, byKey: boolean, effects?: ActionEffects): void => {
    dispatchRemoval(
        context,
        { type: 'toggleChordTrack', payload: { enabled: !context.state.enabled } },
        {
            onCommitted: () => {
                if (isChordRowGone()) {
                    context.onRowGone?.(byKey);
                }
            },
            ...effects,
        }
    );
};

/** A clear that takes the row is told like the removal of the last chord; else the lane says it. */
const clearChords = (context: ChordTrackActionContext, byKey: boolean, effects?: ActionEffects): void => {
    const text = 'Removed all chords.';
    dispatchRemoval(
        context,
        { type: 'clearChordTrack' },
        {
            onCommitted: () => {
                if (isChordRowGone()) {
                    context.onRowGone?.(byKey, text);
                }
            },
            onApplied: (didCommit) => {
                context.setActionStatus(text);
                effects?.onApplied?.(didCommit);
            },
        }
    );
};

/** Closes the lane menu after a choice that may have taken the row. */
const closeLaneMenu = (context: ChordTrackActionContext, byKey: boolean): void => {
    // Where the row goes, a key has gone on to the ruler; giving the menu's opener the focus back would
    // take it away again.
    if (byKey && isChordRowGone()) {
        context.setContextMenu({ kind: 'none' });
        return;
    }
    context.closeContextMenu(true);
};

export type ChordTrackHandlers = {
    handleContextMenu: (event: MouseEvent<HTMLDivElement>) => void;
    handleLanePointerDown: (event: PointerEvent<HTMLDivElement>) => void;
    handleLaneMouseDown: (event: MouseEvent<HTMLDivElement>) => void;
    handleMenuKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
    handleChordKeyDown: (keyboardEvent: KeyboardEvent<HTMLButtonElement>, event: ChordTrackEvent) => void;
    handlePointerDown: (pointerEvent: PointerEvent<HTMLButtonElement>, event: ChordTrackEvent) => void;
    handleAddAtBeat: (beat: number, root: number, quality: ChordQuality) => void;
    handleQuickAdd: (root: number, quality: ChordQuality) => void;
    onPickQuality: (quality: ChordQuality) => void;
    onPickRoot: (root: number) => void;
    onDeleteChord: () => void;
    onToggleEnabled: (byKey: boolean) => void;
    onOpenAddMenu: () => void;
    onClear: (byKey: boolean) => void;
    onMenuToggleEnabled: (byKey: boolean) => void;
    onMenuClear: (byKey: boolean) => void;
};

export const buildChordTrackHandlers = (controller: ChordTrackController): ChordTrackHandlers => {
    const context = buildActionContext(controller);
    return {
        handleContextMenu: (event) => handleChordContextMenu(context, event),
        handleLanePointerDown: (event) => handleLanePointerDown(context, event),
        handleLaneMouseDown: (event) => handleLaneMouseDown(context, event),
        handleMenuKeyDown: (event) => handleChordMenuKeyDown(context, event),
        handleChordKeyDown: (keyboardEvent, event) => handleChordKeyDown(context, keyboardEvent, event),
        handlePointerDown: (pointerEvent, event) => handleChordPointerDown(context, pointerEvent, event),
        handleAddAtBeat: (beat, root, quality) => handleAddAtBeat(context, beat, root, quality),
        handleQuickAdd: (root, quality) => handleQuickAdd(context, root, quality),
        onPickQuality: (quality) => pickChordQuality(context, quality),
        onPickRoot: (root) => pickChordRoot(context, root),
        onDeleteChord: () => deleteChordFromMenu(context),
        onToggleEnabled: (byKey) => toggleFollowing(context, byKey),
        // Asked from the options menu, so the options key is what the picker hands the focus back to.
        onOpenAddMenu: () =>
            openChordPicker(context, context.addRef.current?.querySelector<HTMLButtonElement>('button') ?? null),
        onClear: (byKey) => clearChords(context, byKey),
        onMenuToggleEnabled: (byKey) =>
            toggleFollowing(context, byKey, { onApplied: () => closeLaneMenu(context, byKey) }),
        onMenuClear: (byKey) => clearChords(context, byKey, { onApplied: () => closeLaneMenu(context, byKey) }),
    };
};
