import { type AriaAttributes, type ReactElement } from 'react';

import { Play, Square } from 'lucide-react';

import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';

/** Set on the button a row's context menu was opened from, while that menu is open. */
export type MenuOwnerAttributes = Pick<AriaAttributes, 'aria-expanded' | 'aria-controls'>;

type PreviewButtonProps = {
    menuOwner?: MenuOwnerAttributes;
    isPlaying: boolean;
    /** Name of the row this button previews; each row's button needs its own accessible name. */
    itemName: string;
    onPlay: () => void;
    onStop: () => void;
};

export const PreviewButton = ({ isPlaying, itemName, onPlay, onStop, menuOwner }: PreviewButtonProps): ReactElement => (
    <Button
        variant="bare"
        size="bare"
        type="button"
        className={cn(
            'size-4 shrink-0 flex items-center justify-center rounded transition-colors',
            isPlaying ? 'text-lit hover:text-lit/80' : 'text-[var(--color-browser-row-glyph)] hover:text-foreground'
        )}
        onClick={(event) => {
            event.stopPropagation();
            if (isPlaying) {
                onStop();
            } else {
                onPlay();
            }
        }}
        aria-label={isPlaying ? `Stop previewing ${itemName}` : `Preview ${itemName}`}
        {...menuOwner}
    >
        {isPlaying ? <Square className="size-2.5 fill-current" /> : <Play className="size-2.5 fill-current" />}
    </Button>
);
