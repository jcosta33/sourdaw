import { type KeyboardEvent, type MouseEvent, type ReactElement, useId } from 'react';

import { Star } from 'lucide-react';

import {
    BROWSER_ROW_EDGE_CLASS_NAME,
    BROWSER_ROW_HEIGHT_CLASS_NAME,
    BROWSER_ROW_HOVER_CLASS_NAME,
    DawBrowserRowButton,
    DawBrowserRowTooltip,
} from '#/components/daw/DawBrowserRow';
import { FOCUS_ROW_CLASS_NAME } from '#/components/daw/rowState';
import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import { type SoundPresetView as SoundPreset } from '../../../models/SoundPresetViewTypes';
import { type PreviewHandle } from '../../hooks/usePreviewAudio';

import { type MenuOwnerAttributes, PreviewButton } from './PreviewButton';
import { CATEGORY_ICONS, formatCategoryLabel } from './sidebarConstants';

/** The row's buttons; a `data-preset-control` attribute marks those that are not the row itself. */
export type PresetControl = 'row' | 'preview' | 'favorite';

type PresetItemProps = {
    preset: SoundPreset;
    selectedTrackId: string | null;
    favorites: Set<string>;
    onToggleFavorite: (id: string) => void;
    onClick: () => void;
    onContextMenu?: (e: MouseEvent) => void;
    onKeyDown?: (e: KeyboardEvent<HTMLElement>) => void;
    /** Set while this row's context menu is open: the button it was opened from and the menu's id. */
    menuOwner?: { control: PresetControl; menuId: string };
    preview: PreviewHandle;
    /** Hide the category (when already inside that category's view) */
    hideCategory?: boolean;
};

const ROW_CLASS_NAME = cn(
    'flex w-full min-w-0 items-center gap-3 py-0 text-left transition-colors',
    BROWSER_ROW_EDGE_CLASS_NAME,
    BROWSER_ROW_HEIGHT_CLASS_NAME,
    BROWSER_ROW_HOVER_CLASS_NAME,
    'group-hover:bg-[var(--color-browser-row-hover)]',
    FOCUS_ROW_CLASS_NAME,
    FORCED_EDGE_CLASS_NAME
);

// A key that is out of sight takes no pointer press, so a press there reaches the row.
const HIDDEN_KEY_CLASS_NAME =
    'pointer-events-none opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-has-[[aria-expanded=true]]:pointer-events-auto group-has-[[aria-expanded=true]]:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100';
const SHOWN_KEY_CLASS_NAME = 'pointer-events-auto opacity-100';

// The glyph gives way whenever the preview key that lies over it shows.
const COVERED_GLYPH_CLASS_NAME =
    'group-hover:opacity-0 group-focus-within:opacity-0 group-has-[[aria-expanded=true]]:opacity-0 [@media(hover:none)]:opacity-0';

// The favorite key lies over the category on pointer devices, so the category gives way to it.
const CATEGORY_UNDER_KEY_CLASS_NAME =
    '[@media(hover:hover)]:group-hover:opacity-0 [@media(hover:hover)]:group-focus-within:opacity-0 [@media(hover:hover)]:group-has-[[aria-expanded=true]]:opacity-0';

const STAR_SLOT_CLASS_NAME = '-ml-1.5 size-3.5 shrink-0';

type PresetRowContentProps = {
    preset: SoundPreset;
    chain: string;
    ids: { category: string; kind: string; chain: string };
    isPlaying: boolean;
    isFavorite: boolean;
    showCategory: boolean;
};

/** The glyph, name and category, with room for the favorite key, and the hidden parts of the description. */
const PresetRowContent = ({
    preset,
    chain,
    ids,
    isPlaying,
    isFavorite,
    showCategory,
}: PresetRowContentProps): ReactElement => {
    const CategoryIcon = CATEGORY_ICONS[preset.category];
    // A touch screen always shows the star, so it keeps its room there even when the row has no star.
    const starSlotVisibility = isFavorite || !showCategory ? 'block' : 'hidden [@media(hover:none)]:block';
    const categoryClassName = cn(
        'shrink-0 text-[11px] leading-[1.3] text-[var(--color-browser-row-meta)] transition-opacity',
        !isFavorite && CATEGORY_UNDER_KEY_CLASS_NAME
    );

    return (
        <>
            <CategoryIcon
                className={cn(
                    'size-4 shrink-0 text-[var(--color-browser-row-glyph)] transition-opacity',
                    COVERED_GLYPH_CLASS_NAME,
                    isPlaying && 'opacity-0'
                )}
                strokeWidth={1.2}
                aria-hidden="true"
            />
            <span className="min-w-0 flex-1 truncate text-[13px] leading-[1.3] text-text-name group-hover:text-text-primary">
                {preset.name}
            </span>
            {showCategory ? (
                <>
                    <span className={categoryClassName}>{formatCategoryLabel(preset.category)}</span>
                    <span id={ids.category} hidden>
                        {preset.category}
                    </span>
                </>
            ) : null}
            <span className={cn(STAR_SLOT_CLASS_NAME, starSlotVisibility)} aria-hidden="true" />
            <span id={ids.kind} hidden>
                {preset.trackKind === 'midi' ? 'MIDI track' : 'Audio track'}
            </span>
            <span id={ids.chain} hidden>
                {chain}
            </span>
        </>
    );
};

type FavoriteToggleProps = {
    presetName: string;
    isFavorite: boolean;
    onToggle: () => void;
    menuOwner?: MenuOwnerAttributes;
};

const FavoriteToggle = ({ presetName, isFavorite, onToggle, menuOwner }: FavoriteToggleProps): ReactElement => (
    <Button
        variant="bare"
        size="bare"
        type="button"
        data-preset-control="favorite"
        className={cn(
            'group/fav absolute top-1 right-[5px] size-6 rounded transition-opacity hover:bg-accent',
            HIDDEN_KEY_CLASS_NAME,
            isFavorite && SHOWN_KEY_CLASS_NAME
        )}
        onClick={onToggle}
        aria-label={isFavorite ? `Remove ${presetName} from favorites` : `Add ${presetName} to favorites`}
        {...menuOwner}
    >
        <Star
            className={cn(
                'size-3 transition-colors',
                isFavorite
                    ? 'text-[var(--color-accent-peach)] fill-[var(--color-accent-peach)]'
                    : 'text-muted-foreground group-hover/fav:text-foreground'
            )}
        />
    </Button>
);

// Claimed on every preset row, whatever is held with it, so the shortcut layer never deletes timeline clips.
function claimDeleteKeys(event: KeyboardEvent<HTMLElement>): void {
    if (event.key === 'Delete' || event.key === 'Backspace') {
        event.preventDefault();
        event.stopPropagation();
    }
}

export const PresetItem = ({
    preset,
    selectedTrackId,
    favorites,
    onToggleFavorite,
    onClick,
    onContextMenu,
    onKeyDown,
    menuOwner,
    preview,
    hideCategory,
}: PresetItemProps): ReactElement => {
    const baseId = useId();
    const ids = { category: `${baseId}-category`, kind: `${baseId}-kind`, chain: `${baseId}-chain` };
    const trackDescriptionIds = `${ids.kind} ${ids.chain}`;
    const descriptionIds = hideCategory ? trackDescriptionIds : `${ids.category} ${trackDescriptionIds}`;
    const chain = preset.devices.map((data) => data.name).join(' → ');
    const action = selectedTrackId ? 'Click to load onto selected track' : 'Click to create a new track';
    const tooltip = chain === '' ? action : `${chain}. ${action}`;
    const isPlaying = preview.playingId === preset.id;
    const isFavorite = favorites.has(preset.id);
    // The shortcut layer reads these to keep Space on the transport when a pointer-opened menu hands focus back.
    const openedFrom = (control: PresetControl): MenuOwnerAttributes | undefined =>
        menuOwner?.control === control ? { 'aria-expanded': true, 'aria-controls': menuOwner.menuId } : undefined;

    const handleKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
        claimDeleteKeys(event);
        onKeyDown?.(event);
    };

    // The preview and favorite keys lie over the row as its siblings, so no button is inside another.
    return (
        <Row className="group relative" onContextMenu={onContextMenu} onKeyDown={handleKeyDown}>
            <div
                data-preset-control="preview"
                className={cn(
                    'absolute top-1 left-2 z-10 flex size-6 transition-opacity [&>button]:size-6',
                    HIDDEN_KEY_CLASS_NAME,
                    isPlaying && SHOWN_KEY_CLASS_NAME
                )}
            >
                <PreviewButton
                    menuOwner={openedFrom('preview')}
                    isPlaying={isPlaying}
                    itemName={preset.name}
                    onPlay={() => preview.play(preset.id, { kind: 'preset', presetId: preset.id })}
                    onStop={preview.stop}
                />
            </div>
            <DawBrowserRowTooltip text={tooltip}>
                <DawBrowserRowButton
                    descriptionId={descriptionIds}
                    isSinglePress
                    className={ROW_CLASS_NAME}
                    onClick={onClick}
                    data-preset-row={preset.id}
                    aria-label={preset.name}
                    {...openedFrom('row')}
                >
                    <PresetRowContent
                        preset={preset}
                        chain={chain}
                        ids={ids}
                        isPlaying={isPlaying}
                        isFavorite={isFavorite}
                        showCategory={!hideCategory}
                    />
                </DawBrowserRowButton>
            </DawBrowserRowTooltip>
            <FavoriteToggle
                presetName={preset.name}
                isFavorite={isFavorite}
                onToggle={() => onToggleFavorite(preset.id)}
                menuOwner={openedFrom('favorite')}
            />
        </Row>
    );
};
