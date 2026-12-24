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

import { executeAppAction, isAppActionCommittedError } from '#/modules/Command/useCases';
import { chordTrackStore } from '#/modules/MIDI/stores';
import { formatChordName } from '#/modules/MIDI/useCases';
import { isMacPlatform } from '#/utils/platformCapabilities';
import { createDragTracker } from '#/utils/UI/dragThreshold';
import { keepFocusOnPress, releaseHeaderFocus } from '#/utils/UI/keepFocusOnPress';
import { useLongPress } from '#/utils/UI/useLongPress';

import { type LanePointerPosition, useLaneDragSession } from '../../../hooks/useLaneDragSession';

import { type ChordTrackBlocksProps } from './ChordTrackBlock';
import { type ChordTrackControlsProps } from './ChordTrackControls';
import { type ChordTrackMenuProps } from './ChordTrackMenu';
import {
    type ActionEffects,
    type ChordContextMenu,
    type ChordQuality,
    type ChordTrackEvent,
    type ChordTrackViewState,
    type ContextMenuState,
    type DragState,
    PAGE_CONTROL_SELECTOR,
    findChordEventAtLocalX,
    getNextChordBeat,
} from './chordTrackModel';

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
    mountedRef: RefObject<boolean>;
    pendingRef: RefObject<boolean>;
    pixelsPerBeatRef: RefObject<number>;
    eventsRef: RefObject<ChordTrackEvent[]>;
};

type OutsideClickContext = {
    menuRef: RefObject<HTMLDivElement | null>;
    addRef: RefObject<HTMLDivElement | null>;
    setContextMenu: Dispatch<SetStateAction<ContextMenuState>>;
    setShowAddMenu: Dispatch<SetStateAction<boolean>>;
};

const handleChordOutsideClick = (context: OutsideClickContext, event: globalThis.MouseEvent): void => {
    if (context.menuRef.current && !context.menuRef.current.contains(event.target as Node)) {
        context.setContextMenu({ kind: 'none' });
    }
    if (context.addRef.current && !context.addRef.current.contains(event.target as Node)) {
        context.setShowAddMenu(false);
    }
};

type ChordTrackControllerOptions = {
    state: ChordTrackViewState;
    pixelsPerBeat: number;
    scrollX: number;
    viewportWidth: number;
};

export type ChordTrackController = ChordTrackUiState &
    ChordTrackRefs & {
        state: ChordTrackViewState;
        pixelsPerBeat: number;
        scrollX: number;
        viewportWidth: number;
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
    const mountedRef = useRef(true);
    const pendingRef = useRef(false);
    // A drag's move closure outlives the render that armed it; the zoom can change mid-drag.
    const pixelsPerBeatRef = useRef(options.pixelsPerBeat);
    useEffect(() => {
        pixelsPerBeatRef.current = options.pixelsPerBeat;
    });
    // Likewise the chords: a drag's commit must see whether its chord is still there when it ends.
    const eventsRef = useRef(options.state.events);
    useEffect(() => {
        eventsRef.current = options.state.events;
    });

    useEffect(() => {
        if (contextMenu.kind === 'none' && !showAddMenu) {
            return () => {};
        }
        const handleClick = (event: globalThis.MouseEvent): void =>
            handleChordOutsideClick({ menuRef, addRef, setContextMenu, setShowAddMenu }, event);
        window.addEventListener('mousedown', handleClick);
        return () => window.removeEventListener('mousedown', handleClick);
    }, [contextMenu.kind, showAddMenu]);

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
            pendingRef.current = false;
        };
    }, []);

    // Declared after the mount effect so that on unmount `mountedRef` is already false when the
    // session's own teardown commits an armed drag: a drag cut off by unmounting is abandoned.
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
        mountedRef,
        pendingRef,
        pixelsPerBeatRef,
        eventsRef,
        state: options.state,
        pixelsPerBeat: options.pixelsPerBeat,
        scrollX: options.scrollX,
        viewportWidth: options.viewportWidth,
        dragSession,
        longPress,
    };
};

/** Opens the chord picker for a control outside the lane, which gets the focus back when it closes. */
export const openChordPicker = (controller: ChordTrackController, opener: HTMLElement | null): void => {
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
        try {
            await executeAppAction(action);
            if (mountedRef.current) {
                effects.onApplied?.();
            }
        } catch (error) {
            if (mountedRef.current) {
                if (isAppActionCommittedError(error)) {
                    effects.onApplied?.();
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

const nextMenuItemIndex = (key: string, currentIndex: number, length: number): number | null => {
    if (key === 'ArrowDown') {
        return (currentIndex + 1) % length;
    }
    if (key === 'ArrowUp') {
        return (currentIndex - 1 + length) % length;
    }
    if (key === 'Home') {
        return 0;
    }
    if (key === 'End') {
        return length - 1;
    }
    return null;
};

const handleMenuTab = (context: ChordTrackActionContext, event: KeyboardEvent<HTMLDivElement>): void => {
    event.preventDefault();
    event.stopPropagation();
    const opener = context.menuAnchorRef.current;
    const pageControls = Array.from(document.querySelectorAll<HTMLElement>(PAGE_CONTROL_SELECTOR)).filter(
        (control) => control.tabIndex >= 0 && !context.menuRef.current?.contains(control)
    );
    const openerIndex = opener ? pageControls.indexOf(opener) : -1;
    const nextIndex = openerIndex + (event.shiftKey ? -1 : 1);
    const nextControl = openerIndex >= 0 ? pageControls[nextIndex] : undefined;
    // Tab moves on by itself, so nothing is given back first.
    context.setContextMenu({ kind: 'none' });
    nextControl?.focus();
};

const focusNextMenuItem = (context: ChordTrackActionContext, event: KeyboardEvent<HTMLDivElement>): void => {
    const items = Array.from(
        context.menuRef.current?.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]:not(:disabled)') ?? []
    );
    const currentIndex = items.indexOf(document.activeElement as HTMLButtonElement);
    const nextIndex = nextMenuItemIndex(event.key, currentIndex, items.length);
    if (nextIndex === null) {
        return;
    }
    event.preventDefault();
    event.stopPropagation();
    items[nextIndex]?.focus();
};

const handleChordMenuKeyDown = (context: ChordTrackActionContext, event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        context.closeContextMenu(true);
        return;
    }
    if (event.key === 'Tab') {
        handleMenuTab(context, event);
        return;
    }
    if (event.key === 'Enter' || event.key === ' ') {
        event.stopPropagation();
        return;
    }
    focusNextMenuItem(context, event);
};

// ── Drag handling ─────────────────────────────────────────────────
// The session owns capture, the Escape cancel, the drag mark and the blur/hidden/unmount
// teardown; this lane only says what a move, a commit and a cancel do to the chord.
const handleChordPointerDown = (
    context: ChordTrackActionContext,
    pointerEvent: PointerEvent<HTMLButtonElement>,
    event: ChordTrackEvent
): void => {
    // Before the guard: a mouse press must reset what the last long press left behind.
    const block = pointerEvent.currentTarget;
    context.longPress.start(pointerEvent, ({ clientX, clientY }) => {
        context.dragSession.cancelDrag();
        openChordMenuAt(context, { lane: block, target: block, clientX, clientY, eventId: event.id });
    });
    // Ctrl+left on macOS is a secondary click: the context menu that follows is all it asks for.
    const isSecondary = pointerEvent.button !== 0 || (pointerEvent.ctrlKey && isMacPlatform());
    if (isSecondary || context.pendingRef.current || context.dragSession.hasActiveDrag()) {
        return;
    }
    pointerEvent.stopPropagation();
    const readDelta = createDragTracker(pointerEvent.clientX);
    let previewBeat = event.beat;

    const move = ({ clientX }: LanePointerPosition): void => {
        const deltaPx = readDelta(clientX);
        previewBeat =
            deltaPx === null
                ? event.beat
                : Math.max(0, Math.round((event.beat + deltaPx / context.pixelsPerBeatRef.current) * 4) / 4);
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

    context.dragSession.beginDrag({
        pointerId: pointerEvent.pointerId,
        captureTarget: pointerEvent.currentTarget,
        move,
        commit,
        cancel,
    });
    context.setDragState({ eventId: event.id, previewBeat });
};

const resolveMenuAnchor = (context: ChordTrackActionContext): HTMLElement | null => {
    const activeElement = document.activeElement;
    if (
        activeElement instanceof HTMLElement &&
        activeElement.matches(PAGE_CONTROL_SELECTOR) &&
        activeElement.tabIndex >= 0
    ) {
        return activeElement;
    }
    return context.addRef.current?.querySelector<HTMLButtonElement>('button') ?? null;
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
    context.menuAnchorRef.current = resolveMenuAnchor(context);
    const localX = clientX - lane.getBoundingClientRect().left;
    const hitEvent =
        eventId === undefined
            ? findChordEventAtLocalX(context.state.events, localX, context.pixelsPerBeat, context.scrollX)
            : context.eventsRef.current.find((current) => current.id === eventId);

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

const handleChordContextMenu = (context: ChordTrackActionContext, event: MouseEvent<HTMLDivElement>): void => {
    event.preventDefault();
    // The long press that already opened the menu is not asked twice.
    if (context.longPress.hasFired()) {
        return;
    }
    if (context.longPress.isWaiting()) {
        context.longPress.settle();
        context.dragSession.cancelDrag();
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
    // The menu is portalled out of the lane, but React still bubbles its presses here.
    if (!(target instanceof Element) || !lane.contains(target) || target.closest('[data-chord-event-id]')) {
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
    const { target, currentTarget } = event;
    // The menu is portalled out of the lane, but React still bubbles its presses here.
    if (!(target instanceof Element) || !currentTarget.contains(target)) {
        return;
    }
    if (context.longPress.swallowEmulatedPress(event)) {
        return;
    }
    if (target.closest('[data-chord-event-id]')) {
        keepFocusOnPress(event);
    }
};

const opensChordMenuFromKey = (keyboardEvent: KeyboardEvent<HTMLButtonElement>): boolean => {
    if (keyboardEvent.key === 'ContextMenu') {
        return true;
    }
    if (keyboardEvent.shiftKey && keyboardEvent.key === 'F10') {
        return true;
    }
    return keyboardEvent.key === 'Enter' || keyboardEvent.key === ' ';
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
    const rect = keyboardEvent.currentTarget.getBoundingClientRect();
    context.menuByPointerRef.current = false;
    context.menuOpenerRef.current = keyboardEvent.currentTarget;
    context.menuAnchorRef.current = keyboardEvent.currentTarget;
    context.setContextMenu({ kind: 'chord', x: rect.left + rect.width / 2, y: rect.bottom, event });
};

/** A removal asked by key goes on to the add key; one asked by pointer takes focus nowhere new. */
const finishRemoval = (context: ChordTrackActionContext, event: ChordTrackEvent): void => {
    context.restoreAddFocusRef.current = !context.menuByPointerRef.current;
    context.closeContextMenu(false);
    context.setActionStatus(`Removed ${formatChordName(event)} chord at beat ${String(event.beat)}.`);
};

const handleChordKeyDown = (
    context: ChordTrackActionContext,
    keyboardEvent: KeyboardEvent<HTMLButtonElement>,
    event: ChordTrackEvent
): void => {
    if (context.pendingRef.current) {
        return;
    }
    if (keyboardEvent.key === 'ArrowLeft' || keyboardEvent.key === 'ArrowRight') {
        keyboardEvent.preventDefault();
        keyboardEvent.stopPropagation();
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
                onApplied: () =>
                    context.setActionStatus(`Moved ${formatChordName(event)} chord to beat ${String(beat)}.`),
            }
        );
        return;
    }
    if (keyboardEvent.key === 'Delete' || keyboardEvent.key === 'Backspace') {
        keyboardEvent.preventDefault();
        keyboardEvent.stopPropagation();
        context.menuByPointerRef.current = false;
        void context.dispatchAction(
            { type: 'removeChordEvent', payload: { eventId: event.id } },
            { onApplied: () => finishRemoval(context, event) }
        );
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
    const event = context.contextMenu.event;
    void context.dispatchAction(
        { type: 'removeChordEvent', payload: { eventId: event.id } },
        { onApplied: () => finishRemoval(context, event) }
    );
};

const toggleFollowing = (context: ChordTrackActionContext, effects?: ActionEffects): void => {
    void context.dispatchAction({ type: 'toggleChordTrack', payload: { enabled: !context.state.enabled } }, effects);
};

const clearChords = (context: ChordTrackActionContext, effects?: ActionEffects): void => {
    void context.dispatchAction({ type: 'clearChordTrack' }, effects);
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
    onToggleEnabled: () => void;
    onOpenAddMenu: () => void;
    onClear: () => void;
    onMenuToggleEnabled: () => void;
    onMenuClear: () => void;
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
        onToggleEnabled: () => toggleFollowing(context),
        // Asked from the options menu, so the options key is what the picker hands the focus back to.
        onOpenAddMenu: () =>
            openChordPicker(context, context.addRef.current?.querySelector<HTMLButtonElement>('button') ?? null),
        onClear: () => clearChords(context),
        onMenuToggleEnabled: () => toggleFollowing(context, { onApplied: () => context.closeContextMenu(true) }),
        onMenuClear: () => clearChords(context, { onApplied: () => context.closeContextMenu(true) }),
    };
};

export const buildChordTrackControlsProps = (
    controller: ChordTrackController,
    handlers: ChordTrackHandlers
): Omit<ChordTrackControlsProps, 'addRef'> => ({
    enabled: controller.state.enabled,
    eventCount: controller.state.events.length,
    pending: controller.pending,
    showAddMenu: controller.showAddMenu,
    onToggleEnabled: handlers.onToggleEnabled,
    pickerOpenerRef: controller.menuOpenerRef,
    onOpenAddMenu: handlers.onOpenAddMenu,
    onCloseAddMenu: () => controller.setShowAddMenu(false),
    onQuickAdd: handlers.handleQuickAdd,
    onClear: handlers.onClear,
});

export const buildChordTrackBlocksProps = (
    controller: ChordTrackController,
    handlers: ChordTrackHandlers
): ChordTrackBlocksProps => ({
    events: controller.state.events,
    dragState: controller.dragState,
    expandedChordId: controller.contextMenu.kind === 'chord' ? controller.contextMenu.event.id : null,
    pending: controller.pending,
    pixelsPerBeat: controller.pixelsPerBeat,
    scrollX: controller.scrollX,
    viewportWidth: controller.viewportWidth,
    dragHandlers: controller.dragSession.dragHandlers,
    onChordKeyDown: handlers.handleChordKeyDown,
    onChordPointerDown: handlers.handlePointerDown,
});

export const buildChordTrackMenuProps = (
    controller: ChordTrackController,
    handlers: ChordTrackHandlers,
    contextMenu: ChordContextMenu
): Omit<ChordTrackMenuProps, 'menuRef'> => ({
    contextMenu,
    pending: controller.pending,
    onKeyDown: handlers.handleMenuKeyDown,
    onAddAtBeat: handlers.handleAddAtBeat,
    onPickQuality: handlers.onPickQuality,
    onPickRoot: handlers.onPickRoot,
    onDeleteChord: handlers.onDeleteChord,
    enabled: controller.state.enabled,
    eventCount: controller.state.events.length,
    onToggleEnabled: handlers.onMenuToggleEnabled,
    onClear: handlers.onMenuClear,
});
