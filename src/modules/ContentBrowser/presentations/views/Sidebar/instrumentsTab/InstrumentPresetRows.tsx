import { type KeyboardEvent, type ReactElement, useRef, useState } from 'react';

import { DawContextMenuSurface } from '#/components/daw/DawContextMenuSurface';
import { DawMenuButton, DawMenuSeparator } from '#/components/daw/DawMenuParts';
import { useContextMenuDismiss } from '#/utils/UI/useContextMenuDismiss';

import { type SoundPresetView as SoundPreset } from '../../../../models/SoundPresetViewTypes';
import { PresetItem } from '../../../components/Sidebar/PresetItem';
import { type PreviewHandle } from '../../../hooks/usePreviewAudio';

import { focusPresetRow } from './presetRowFocus';
import { type InstrumentPresetActions } from './useInstrumentPresetActions';

type PresetRowsView = {
    selectedTrackId: string | null;
    favorites: Set<string>;
    onToggleFavorite: (id: string) => void;
    preview: PreviewHandle;
    actions: InstrumentPresetActions;
};

type SavedPresetMenuState = { preset: SoundPreset; x: number; y: number };

type SavedPresetMenuProps = {
    menu: SavedPresetMenuState;
    view: PresetRowsView;
    onDelete: (preset: SoundPreset) => void;
    onClose: () => void;
};

function SavedPresetMenu({ menu, view, onDelete, onClose }: SavedPresetMenuProps): ReactElement {
    const { favorites, onToggleFavorite, preview, actions } = view;
    const { preset, x, y } = menu;
    const menuRef = useRef<HTMLDivElement>(null);
    useContextMenuDismiss(menuRef, onClose);
    const isPlaying = preview.playingId === preset.id;

    const run = (command: () => void): void => {
        onClose();
        command();
    };
    const togglePreview = (): void => {
        if (isPlaying) {
            preview.stop();
            return;
        }
        preview.play(preset.id, { kind: 'preset', presetId: preset.id });
    };

    return (
        <DawContextMenuSurface
            ref={menuRef}
            aria-label={`${preset.name} actions`}
            x={x}
            y={y}
            yClampOffset={130}
            onClose={onClose}
            onContextMenu={(event) => event.preventDefault()}
        >
            <DawMenuButton role="menuitem" onClick={() => run(() => actions.handlePresetClick(preset))}>
                Load
            </DawMenuButton>
            <DawMenuButton role="menuitem" onClick={() => run(togglePreview)}>
                {isPlaying ? 'Stop preview' : 'Preview'}
            </DawMenuButton>
            <DawMenuButton role="menuitem" onClick={() => run(() => onToggleFavorite(preset.id))}>
                {favorites.has(preset.id) ? 'Remove from favorites' : 'Add to favorites'}
            </DawMenuButton>
            <DawMenuSeparator />
            <DawMenuButton role="menuitem" tone="danger" onClick={() => run(() => onDelete(preset))}>
                Delete
            </DawMenuButton>
        </DawContextMenuSurface>
    );
}

type InstrumentPresetRowsProps = {
    presets: SoundPreset[];
    view: PresetRowsView;
    hideCategory?: boolean;
};

/** The preset rows of one Instruments list; a saved preset's row also has a menu and can be deleted. */
export function InstrumentPresetRows({ presets, view, hideCategory }: InstrumentPresetRowsProps): ReactElement {
    const { selectedTrackId, favorites, onToggleFavorite, preview, actions } = view;
    const [menu, setMenu] = useState<SavedPresetMenuState | null>(null);

    // The row takes focus first, so whatever opens over it hands focus back to it on closing.
    const openMenu = (preset: SoundPreset, x: number, y: number): void => {
        focusPresetRow(preset.id);
        setMenu({ preset, x, y });
    };
    const askToDelete = (preset: SoundPreset): void => {
        const index = presets.indexOf(preset);
        const neighbour = presets[index + 1] ?? presets[index - 1];
        focusPresetRow(preset.id);
        actions.requestPresetDeletion(preset, neighbour?.id ?? null);
    };
    const handleSavedRowKey = (event: KeyboardEvent<HTMLElement>, preset: SoundPreset): void => {
        if (event.key === 'Delete' || event.key === 'Backspace') {
            // Claimed even when held down, so the window's shortcut layer never deletes clips for this press.
            event.preventDefault();
            event.stopPropagation();
            if (!event.repeat) {
                askToDelete(preset);
            }
            return;
        }
        if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) {
            // Stops the browser raising its own `contextmenu` event for the same press.
            event.preventDefault();
            const row = event.currentTarget.getBoundingClientRect();
            openMenu(preset, row.left, row.bottom);
        }
    };

    return (
        <>
            {presets.map((preset) => (
                <PresetItem
                    key={preset.id}
                    preset={preset}
                    selectedTrackId={selectedTrackId}
                    favorites={favorites}
                    onToggleFavorite={onToggleFavorite}
                    onClick={() => actions.handlePresetClick(preset)}
                    onContextMenu={(event) => {
                        if (!preset.isFactory) {
                            event.preventDefault();
                            openMenu(preset, event.clientX, event.clientY);
                        }
                    }}
                    onKeyDown={(event) => {
                        if (!preset.isFactory) {
                            handleSavedRowKey(event, preset);
                        }
                    }}
                    preview={preview}
                    hideCategory={hideCategory}
                />
            ))}
            {menu ? (
                <SavedPresetMenu menu={menu} view={view} onDelete={askToDelete} onClose={() => setMenu(null)} />
            ) : null}
        </>
    );
}
