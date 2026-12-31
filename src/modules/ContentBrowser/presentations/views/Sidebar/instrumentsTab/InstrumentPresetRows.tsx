import { type KeyboardEvent, type ReactElement, useId, useRef, useState } from 'react';

import { DawContextMenuSurface } from '#/components/daw/DawContextMenuSurface';
import { DawMenuButton, DawMenuSeparator } from '#/components/daw/DawMenuParts';
import { useContextMenuDismiss } from '#/utils/UI/useContextMenuDismiss';

import { type SoundPresetView as SoundPreset } from '../../../../models/SoundPresetViewTypes';
import { type PresetControl, PresetItem } from '../../../components/Sidebar/PresetItem';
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

/** What a menu was opened from. `button` is a pressed preview or favorite button; when null the row takes focus. */
type MenuOpener = { button: HTMLButtonElement | null; control: PresetControl };

const ROW_OPENER: MenuOpener = { button: null, control: 'row' };

function findPressedOpener(target: EventTarget): MenuOpener {
    const button = target instanceof Element ? target.closest('button') : null;
    const control = button?.closest('[data-preset-control]')?.getAttribute('data-preset-control');
    return control === 'preview' || control === 'favorite' ? { button, control } : ROW_OPENER;
}

type SavedPresetMenuState = { preset: SoundPreset; x: number; y: number; control: PresetControl };

type SavedPresetMenuProps = {
    id: string;
    menu: SavedPresetMenuState;
    view: PresetRowsView;
    onDelete: (preset: SoundPreset) => void;
    onClose: () => void;
};

function isPlainFirstPress({ repeat, metaKey, ctrlKey, altKey, shiftKey }: KeyboardEvent): boolean {
    return !(repeat || metaKey || ctrlKey || altKey || shiftKey);
}

function SavedPresetMenu({ id, menu, view, onDelete, onClose }: SavedPresetMenuProps): ReactElement {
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
            id={id}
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
    const menuId = useId();

    // The opener takes focus first, so whatever opens over it hands focus back to it on closing.
    const openMenu = (preset: SoundPreset, x: number, y: number, { button, control }: MenuOpener): void => {
        if (button) {
            button.focus();
        } else {
            focusPresetRow(preset.id);
        }
        setMenu({ preset, x, y, control });
    };
    const askToDelete = (preset: SoundPreset): void => {
        const index = presets.indexOf(preset);
        const neighbour = presets[index + 1] ?? presets[index - 1];
        focusPresetRow(preset.id);
        actions.requestPresetDeletion(preset, neighbour?.id ?? null);
    };
    const handleRowKey = (event: KeyboardEvent<HTMLElement>, preset: SoundPreset): void => {
        if (event.key === 'Delete' || event.key === 'Backspace') {
            // Claimed on every preset row, whatever is held with it, so the shortcut layer never deletes clips.
            event.preventDefault();
            event.stopPropagation();
            if (!preset.isFactory && isPlainFirstPress(event)) {
                askToDelete(preset);
            }
            return;
        }
        const asksForMenu = event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey);
        if (asksForMenu && !preset.isFactory) {
            // Stops the browser raising its own `contextmenu` event for the same press.
            event.preventDefault();
            const row = event.currentTarget.getBoundingClientRect();
            openMenu(preset, row.left, row.bottom, ROW_OPENER);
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
                            openMenu(preset, event.clientX, event.clientY, findPressedOpener(event.target));
                        }
                    }}
                    onKeyDown={(event) => handleRowKey(event, preset)}
                    menuOwner={menu?.preset.id === preset.id ? { control: menu.control, menuId } : undefined}
                    preview={preview}
                    hideCategory={hideCategory}
                />
            ))}
            {menu ? (
                <SavedPresetMenu
                    id={menuId}
                    menu={menu}
                    view={view}
                    onDelete={askToDelete}
                    onClose={() => setMenu(null)}
                />
            ) : null}
        </>
    );
}
