import { type ReactElement, useRef, useState } from 'react';

import { Popover, PopoverContent, PopoverTrigger } from '#/components/ui/popover';

import { getEngineLampClassName } from '../helpers/getEngineLampClassName';
import { type StatusBarMetricRefs } from '../hooks/useStatusBarMetrics';

import { AudioStatusFoot } from './AudioStatusFoot';
import { AudioStatusMetrics } from './AudioStatusMetrics';
import { StatusBarKey } from './StatusBarKey';

type AudioStatusProps = {
    refs: StatusBarMetricRefs;
    onOpenLicenses: () => void;
};

// The status bar can take focus only while it holds the focus given here. Were it focusable at other times,
// a click on its empty space would focus it, and Tab would no longer run the app's Tab shortcut.
const focusStatusBar = (statusBar: HTMLElement): void => {
    statusBar.tabIndex = -1;
    statusBar.addEventListener('blur', () => statusBar.removeAttribute('tabindex'), { once: true });
    statusBar.focus();
};

/** The engine's lamp and word, as the key that opens the Audio status card. */
export const AudioStatus = ({ refs, onOpenLicenses }: AudioStatusProps): ReactElement => {
    const [open, setOpen] = useState(false);
    const cardRef = useRef<HTMLDivElement>(null);
    // How the card was last used: pointer or keyboard. A click with neither behind it, as assistive
    // technology sends one, leaves it as it was.
    const usedByPointerRef = useRef(false);
    // Set by what closes the card. A key left focused by a mouse user would take Space and Enter from the
    // transport, so focus goes to the status bar instead. Otherwise Radix places it.
    const closeToStatusBarRef = useRef(false);

    const changeOpen = (next: boolean): void => {
        if (next) {
            closeToStatusBarRef.current = false;
        }
        setOpen(next);
    };

    return (
        <Popover open={open} onOpenChange={changeOpen}>
            <PopoverTrigger asChild>
                <StatusBarKey
                    ref={refs.engineState}
                    className="gap-[7px]"
                    title="Engine: suspended"
                    onClick={(event) => {
                        usedByPointerRef.current = event.detail > 0;
                    }}
                >
                    <span ref={refs.engineLamp} aria-hidden="true" className={getEngineLampClassName('muted')} />
                    {/* Two unseen rows hold the widths of "starting" and "running", whichever is wider in the font in
                        use, so that ready, starting and running move nothing beside them. They add no text to the page
                        or to the key's name. A shorter word starts the width rather than sitting centred in it, as a
                        button's text would. */}
                    <span className="grid text-start before:invisible before:h-0 before:overflow-hidden before:content-['Audio_starting'_/_''] after:invisible after:h-0 after:overflow-hidden after:content-['Audio_running'_/_'']">
                        <span ref={refs.engineWord}>Audio starting</span>
                    </span>
                </StatusBarKey>
            </PopoverTrigger>
            <PopoverContent
                ref={cardRef}
                side="top"
                align="start"
                aria-label="Audio status"
                className="w-64"
                onPointerDownCapture={() => {
                    usedByPointerRef.current = true;
                }}
                onKeyDownCapture={(event) => {
                    // Escape closes the card, so it must read how the card was used before it.
                    if (event.key !== 'Escape') {
                        usedByPointerRef.current = false;
                    }
                }}
                onOpenAutoFocus={(event) => {
                    // On the history key, a mouse user's first Space would toggle the history.
                    if (usedByPointerRef.current) {
                        event.preventDefault();
                        cardRef.current?.focus();
                    }
                }}
                onEscapeKeyDown={() => {
                    closeToStatusBarRef.current = usedByPointerRef.current;
                }}
                onCloseAutoFocus={(event) => {
                    const statusBar = refs.engineState.current?.closest('footer');
                    if (closeToStatusBarRef.current && statusBar) {
                        event.preventDefault();
                        focusStatusBar(statusBar);
                    }
                }}
            >
                <AudioStatusMetrics refs={refs} />
                {/* The undo history opens outside the card, which would otherwise keep the keyboard inside. */}
                <AudioStatusFoot
                    onOpenLicenses={onOpenLicenses}
                    onToggleUndoHistory={() => {
                        closeToStatusBarRef.current = usedByPointerRef.current;
                        setOpen(false);
                    }}
                />
            </PopoverContent>
        </Popover>
    );
};
