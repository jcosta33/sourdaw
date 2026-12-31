import { type ReactElement, type Ref, useEffect, useRef, useState } from 'react';

import { ChevronDown, ChevronLeft, ChevronRight } from 'lucide-react';

import { DawMenuButton, DawMenuSeparator } from '#/components/daw/DawMenuParts';
import { Button } from '#/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '#/components/ui/popover';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';
import { TimelineClipNavigator } from '#/modules/Arrangement/presentations/views';
import { cn } from '#/utils/Styles/cn';
import { MENU_PANEL_CLASS_NAME } from '#/utils/Styles/menuShape';

import { PlaybackOptionRows, type PlaybackOptionRowsProps } from './PlaybackOptionRows';

const OPTIONS_CLEARS_TRANSPORT_BAR_OFFSET = 15;

/**
 * `returned` is the options again after the clip browser, so its row takes the focus back.
 * `withdrawn` is the options after the Timeline left from under the browser, so they take it.
 */
type PlaybackOptionsView = 'options' | 'clips' | 'returned' | 'withdrawn';

type PlaybackOptionsProps = PlaybackOptionRowsProps & {
    hasTimelineSurface: boolean;
};

/** The key that opens the options. It must render inside their `Popover`. */
const PlaybackOptionsKey = ({ keyRef }: { keyRef: Ref<HTMLButtonElement> }): ReactElement => (
    <Tooltip>
        <TooltipTrigger asChild>
            <PopoverTrigger asChild>
                <Button
                    ref={keyRef}
                    variant="default"
                    size="bare"
                    aria-label="Playback options"
                    data-testid="playback-options"
                    className="transport-bar__options-key"
                    onKeyDown={(event) => {
                        if (event.key === 'Enter' || event.key === ' ') {
                            event.stopPropagation();
                        }
                    }}
                >
                    <ChevronDown className="size-3" aria-hidden="true" />
                </Button>
            </PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent>Playback options</TooltipContent>
    </Tooltip>
);

/** The clip browser that takes the options' place, with its row back to them. */
const ClipBrowserView = ({ onBack, onClose }: { onBack: () => void; onClose: () => void }): ReactElement => (
    <>
        <DawMenuButton leadingContent={<ChevronLeft className="size-3" aria-hidden="true" />} onClick={onBack}>
            Back
        </DawMenuButton>
        <DawMenuSeparator />
        <div className="px-1 pb-1">
            <TimelineClipNavigator onClose={onClose} />
        </div>
    </>
);

export const PlaybackOptions = ({ hasTimelineSurface, ...rows }: PlaybackOptionsProps): ReactElement => {
    const keyRef = useRef<HTMLButtonElement>(null);
    const surfaceRef = useRef<HTMLDivElement>(null);
    const [open, setOpen] = useState(false);
    const [view, setView] = useState<PlaybackOptionsView>('options');
    const showsClips = view === 'clips' && hasTimelineSurface;

    // Dropped during render, so the browser cannot come back stale with the Timeline.
    if (view === 'clips' && !hasTimelineSurface) {
        setView('withdrawn');
    }

    useEffect(() => {
        if (view === 'withdrawn') {
            surfaceRef.current?.focus();
        }
    }, [view]);

    const changeOpen = (nextOpen: boolean): void => {
        if (nextOpen) {
            setView('options');
        }
        setOpen(nextOpen);
    };

    const closeToKey = (): void => {
        setOpen(false);
        keyRef.current?.focus();
    };

    // Radix hears Escape first, so what is open inside claims it here.
    const claimEscape = (event: globalThis.KeyboardEvent): void => {
        const editing = event.target instanceof HTMLElement && event.target.dataset.pendingEdit !== undefined;
        if (event.isComposing || editing) {
            event.preventDefault();
            return;
        }
        if (showsClips) {
            event.preventDefault();
            event.stopPropagation();
            setView('returned');
        }
    };

    return (
        <Popover open={open} onOpenChange={changeOpen}>
            <PlaybackOptionsKey keyRef={keyRef} />
            <PopoverContent
                ref={surfaceRef}
                align="end"
                sideOffset={OPTIONS_CLEARS_TRANSPORT_BAR_OFFSET}
                aria-label="Playback options"
                className={cn(MENU_PANEL_CLASS_NAME, 'daw-sheet-focus w-[280px]')}
                // A first control's tooltip would open with focus and take the first Escape.
                onOpenAutoFocus={(event) => {
                    event.preventDefault();
                    surfaceRef.current?.focus();
                }}
                onEscapeKeyDown={claimEscape}
            >
                {showsClips ? (
                    <ClipBrowserView onBack={() => setView('returned')} onClose={closeToKey} />
                ) : (
                    <>
                        <PlaybackOptionRows {...rows} />
                        <DawMenuSeparator />
                        <DawMenuButton
                            autoFocus={view === 'returned'}
                            disabled={!hasTimelineSurface}
                            trailingContent={<ChevronRight className="size-3" aria-hidden="true" />}
                            onClick={() => setView('clips')}
                        >
                            Clips in the Timeline
                        </DawMenuButton>
                    </>
                )}
            </PopoverContent>
        </Popover>
    );
};
