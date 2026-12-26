import { type ReactElement, useEffect, useRef, useState } from 'react';

import { ChevronDown, ChevronLeft, ChevronRight } from 'lucide-react';

import { DawMenuButton, DawMenuSeparator } from '#/components/daw/DawMenuParts';
import { Button } from '#/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '#/components/ui/popover';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';
import { TimelineClipNavigator } from '#/modules/Arrangement/presentations/views';
import { cn } from '#/utils/Styles/cn';
import { MENU_PANEL_CLASS_NAME } from '#/utils/Styles/menuShape';

import { PlaybackOptionRows, type PlaybackOptionRowsProps } from './PlaybackOptionRows';

/** `returned` is the options again after the clip browser, so its row takes the focus back. */
type PlaybackOptionsView = 'options' | 'clips' | 'returned';

type PlaybackOptionsProps = PlaybackOptionRowsProps & {
    hasTimelineSurface: boolean;
};

export const PlaybackOptions = ({ hasTimelineSurface, ...rows }: PlaybackOptionsProps): ReactElement => {
    const keyRef = useRef<HTMLButtonElement>(null);
    const surfaceRef = useRef<HTMLDivElement>(null);
    const [open, setOpen] = useState(false);
    const [view, setView] = useState<PlaybackOptionsView>('options');
    const showsClips = view === 'clips' && hasTimelineSurface;

    useEffect(() => {
        if (view === 'clips' && !hasTimelineSurface) {
            setView('options');
            surfaceRef.current?.focus();
        }
    }, [view, hasTimelineSurface]);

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
            <PopoverContent
                ref={surfaceRef}
                align="end"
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
                    <>
                        <DawMenuButton
                            leadingContent={<ChevronLeft className="size-3" aria-hidden="true" />}
                            onClick={() => setView('returned')}
                        >
                            Back
                        </DawMenuButton>
                        <DawMenuSeparator />
                        <div className="px-1 pb-1">
                            <TimelineClipNavigator onClose={closeToKey} />
                        </div>
                    </>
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
