/** What the chord lane hands its controls, its blocks and its menu. */

import { type ChordTrackBlocksProps } from './ChordTrackBlock';
import { type ChordTrackControlsProps } from './ChordTrackControls';
import { type ChordTrackMenuProps } from './ChordTrackMenu';
import { type ChordContextMenu } from './chordTrackModel';
import { type ChordTrackController, type ChordTrackHandlers } from './useChordTrackController';

export const buildChordTrackControlsProps = (
    controller: ChordTrackController,
    handlers: ChordTrackHandlers
): Omit<ChordTrackControlsProps, 'addRef'> => ({
    enabled: controller.state.enabled,
    eventCount: controller.state.events.length,
    pending: controller.pending,
    showAddMenu: controller.showAddMenu,
    useFlats: controller.useFlats,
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
): Omit<ChordTrackBlocksProps, 'focusedChordId'> => ({
    events: controller.state.events,
    dragState: controller.dragState,
    expandedChordId: controller.contextMenu.kind === 'chord' ? controller.contextMenu.event.id : null,
    pending: controller.pending,
    pixelsPerBeat: controller.pixelsPerBeat,
    scrollX: controller.scrollX,
    viewportWidth: controller.viewportWidth,
    useFlats: controller.useFlats,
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
    useFlats: controller.useFlats,
    onFocusLeave: () => controller.setContextMenu({ kind: 'none' }),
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
