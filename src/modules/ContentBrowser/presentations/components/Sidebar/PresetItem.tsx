import { type KeyboardEvent, type MouseEvent, type ReactElement, useId } from 'react';

import { Star, Piano, Waves } from 'lucide-react';

import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';

import { type SoundPresetView as SoundPreset } from '../../../models/SoundPresetViewTypes';
import { type PreviewHandle } from '../../hooks/usePreviewAudio';

import { type MenuOwnerAttributes, PreviewButton } from './PreviewButton';
import { CATEGORY_COLORS } from './sidebarConstants';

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
    /** Hide the category badge (when already inside that category's view) */
    hideCategory?: boolean;
};

const TrackKindIcon = ({ id, kind }: { id: string; kind: SoundPreset['trackKind'] }): ReactElement =>
    kind === 'midi' ? (
        <Piano id={id} className="size-3 text-[var(--color-accent-lavender)] shrink-0" aria-label="MIDI track" />
    ) : (
        <Waves id={id} className="size-3 text-[var(--color-accent-mint)] shrink-0" aria-label="Audio track" />
    );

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
            'relative z-10 size-4 flex items-center justify-center shrink-0 rounded hover:bg-accent opacity-0 group-hover:opacity-100 focus-visible:opacity-100 transition-all',
            isFavorite ? 'opacity-100 scale-100' : 'scale-95'
        )}
        onClick={onToggle}
        aria-label={isFavorite ? `Remove ${presetName} from favorites` : `Add ${presetName} to favorites`}
        {...menuOwner}
    >
        <Star
            className={cn(
                'size-3 transition-colors',
                isFavorite
                    ? 'text-[var(--color-accent-peach)] fill-[var(--color-accent-peach)] drop-shadow-sm'
                    : 'text-muted-foreground hover:text-foreground'
            )}
        />
    </Button>
);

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
    const categoryId = `${baseId}-category`;
    const kindId = `${baseId}-kind`;
    const chainId = `${baseId}-chain`;
    const chain = preset.devices.map((data) => data.name).join(' → ');
    // The shortcut layer reads these to keep Space on the transport when a pointer-opened menu hands focus back.
    const openedFrom = (control: PresetControl): MenuOwnerAttributes | undefined =>
        menuOwner?.control === control ? { 'aria-expanded': true, 'aria-controls': menuOwner.menuId } : undefined;

    // The card's main action is a full-size button (its ::after covers the whole
    // card); preview and favorite are sibling buttons raised above that cover, so
    // none nests inside another interactive element.
    return (
        <Row
            gap={2}
            align="start"
            className="group relative rounded-md px-3 py-2.5 bg-gradient-to-br from-surface-raised to-surface-base border border-border/20 transition-colors hover:from-surface-overlay hover:border-border/40 shadow-sm"
            onContextMenu={onContextMenu}
            onKeyDown={onKeyDown}
        >
            <div
                data-preset-control="preview"
                className="pointer-events-none relative z-10 opacity-70 group-hover:opacity-100 transition-opacity [&>button]:pointer-events-auto"
            >
                <PreviewButton
                    menuOwner={openedFrom('preview')}
                    isPlaying={preview.playingId === preset.id}
                    itemName={preset.name}
                    onPlay={() => preview.play(preset.id, { kind: 'preset', presetId: preset.id })}
                    onStop={preview.stop}
                />
            </div>
            <Button
                variant="bare"
                size="bare"
                type="button"
                className="flex min-w-0 flex-1 cursor-pointer justify-start text-left focus-visible:outline-none after:absolute after:-inset-px after:rounded-md after:content-[''] focus-visible:after:outline-1 focus-visible:after:-outline-offset-2 focus-visible:after:outline-ring"
                onClick={onClick}
                data-preset-row={preset.id}
                aria-label={preset.name}
                aria-describedby={hideCategory ? `${kindId} ${chainId}` : `${categoryId} ${kindId} ${chainId}`}
                title={selectedTrackId ? 'Click to load onto selected track' : 'Click to create a new track'}
                {...openedFrom('row')}
            >
                <Stack gap={1.5} className="w-full min-w-0">
                    <Row gap={2} className="min-w-0">
                        <span className="flex-1 text-[12px] font-semibold text-text-name group-hover:text-text-primary truncate drop-shadow-sm">
                            {preset.name}
                        </span>
                        {!hideCategory ? (
                            <span
                                id={categoryId}
                                className={cn(
                                    'shrink-0 rounded px-1.5 py-[2px] text-[11px] font-semibold tracking-wide uppercase',
                                    CATEGORY_COLORS[preset.category] || 'bg-accent text-muted-foreground'
                                )}
                            >
                                {preset.category}
                            </span>
                        ) : null}
                    </Row>
                    <Row gap={1.5} className="min-w-0">
                        <TrackKindIcon id={kindId} kind={preset.trackKind} />
                        <span
                            id={chainId}
                            className="text-[11px] text-muted-foreground group-hover:text-foreground transition-colors truncate"
                        >
                            {chain}
                        </span>
                    </Row>
                </Stack>
            </Button>
            <FavoriteToggle
                presetName={preset.name}
                isFavorite={favorites.has(preset.id)}
                onToggle={() => onToggleFavorite(preset.id)}
                menuOwner={openedFrom('favorite')}
            />
        </Row>
    );
};
