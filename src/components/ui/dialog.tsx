import { type ComponentProps, createContext, use, useState } from 'react';

import { XIcon } from 'lucide-react';
import { Dialog as DialogPrimitive } from 'radix-ui';

import { Button } from '#/components/ui/button';
import { carryDialogTabToNotice, DialogNoticeBranch, isNoticeEvent } from '#/components/ui/dialogNotice';
import { leaveEscapeToPendingEdit } from '#/components/ui/pending-edit-escape';
import { usePortalContainer } from '#/components/ui/portalContainer';
import { cn } from '#/utils/Styles/cn';
import { isHtmlElement } from '#/utils/UI/domRealm';

export function Dialog({ ...props }: ComponentProps<typeof DialogPrimitive.Root>) {
    const [wasOpen, setWasOpen] = useState(false);
    const [opener, setOpener] = useState<FocusOpener | null>(null);
    const portalContainer = usePortalContainer();
    const targetDoc = portalContainer?.ownerDocument ?? document;
    const isOpen = props.open === true;
    if (isOpen !== wasOpen) {
        setWasOpen(isOpen);
        if (isOpen) {
            setOpener(readFocusOpener(targetDoc));
        }
    }

    return (
        <FocusOpenerContext value={opener}>
            <DialogPrimitive.Root data-slot="dialog" {...props} />
        </FocusOpenerContext>
    );
}

export function DialogTrigger({ ...props }: ComponentProps<typeof DialogPrimitive.Trigger>) {
    return <DialogPrimitive.Trigger data-slot="dialog-trigger" {...props} />;
}

export function DialogPortal({ container, ...props }: ComponentProps<typeof DialogPrimitive.Portal>) {
    const portalContainer = usePortalContainer();
    return (
        <DialogPrimitive.Portal
            data-slot="dialog-portal"
            container={container ?? portalContainer ?? undefined}
            {...props}
        />
    );
}

export function DialogClose({ ...props }: ComponentProps<typeof DialogPrimitive.Close>) {
    return <DialogPrimitive.Close data-slot="dialog-close" {...props} />;
}

export function DialogOverlay({ className, ...props }: ComponentProps<typeof DialogPrimitive.Overlay>) {
    return (
        <DialogPrimitive.Overlay
            data-slot="dialog-overlay"
            className={cn('fixed inset-0 z-50 bg-bg-scrim', className)}
            {...props}
        />
    );
}

/** Marks the element focus falls back to when a dialog's opener no longer exists. */
const FOCUS_LANDMARK_SELECTOR = '[data-focus-landmark]';

type FocusOpener = {
    element: HTMLElement | null;
    /** Trigger of the menu or popover the opener lives in; that surface closes when its control opens a dialog. */
    surfaceTrigger: (() => HTMLElement | null) | null;
};

/** `null` while the dialog was never opened through its `open` prop; Radix then keeps its own trigger handling. */
const FocusOpenerContext = createContext<FocusOpener | null>(null);

/** A menu names its trigger through `aria-labelledby`; a popover's trigger names the popover through `aria-controls`. */
const readSurfaceTrigger = (element: HTMLElement, targetDoc: Document): (() => HTMLElement | null) | null => {
    const menuTriggerId = element.closest('[role="menu"]')?.getAttribute('aria-labelledby');
    if (menuTriggerId) {
        return () => targetDoc.getElementById(menuTriggerId);
    }
    const popoverId = element.closest('[role="dialog"]')?.id;
    if (!popoverId) {
        return null;
    }
    const popoverTrigger = targetDoc.querySelector<HTMLElement>(`[aria-controls="${CSS.escape(popoverId)}"]`);
    return () => popoverTrigger;
};

const readFocusOpener = (targetDoc: Document): FocusOpener => {
    const active = targetDoc.activeElement;
    if (!isHtmlElement(active) || active === targetDoc.body) {
        return { element: null, surfaceTrigger: null };
    }
    return { element: active, surfaceTrigger: readSurfaceTrigger(active, targetDoc) };
};

const findFocusLandmark = (targetDoc: Document = document): HTMLElement | null =>
    targetDoc.querySelector<HTMLElement>(FOCUS_LANDMARK_SELECTOR);

/** Moves focus to the workspace landmark unless it already rests on a live element. */
export const focusLandmarkIfUnfocused = (): void => {
    const active = document.activeElement;
    if (active === null || active === document.body) {
        findFocusLandmark(document)?.focus();
    }
};

const focusReturnCandidates = (
    { element, surfaceTrigger }: FocusOpener,
    targetDoc: Document
): (HTMLElement | null)[] => [element, surfaceTrigger?.() ?? null, findFocusLandmark(targetDoc)];

/** A disabled or hidden candidate stays connected but refuses focus, so success is read back from the document. */
const focusFirstAccepting = (candidates: (HTMLElement | null)[], targetDoc: Document): boolean => {
    for (const candidate of candidates) {
        candidate?.focus();
        if (candidate !== null && targetDoc.activeElement === candidate) {
            return true;
        }
    }
    return false;
};

const hasLiveFocus = (targetDoc: Document): boolean => {
    const active = targetDoc.activeElement;
    return active !== null && active !== targetDoc.body && active !== targetDoc.documentElement && active.isConnected;
};

/**
 * Radix's modal dialog answers `onCloseAutoFocus` by cancelling FocusScope's own restore and focusing
 * `Dialog.Trigger` only. A dialog opened from a store flag, a shortcut or a menu item has no trigger, so
 * focus fell to <body>. If focus has already moved to a live element before the close timer runs, it stays
 * there and Radix's own restore is cancelled; otherwise return to the element that was focused when `open`
 * turned true (read while rendering, because the content moves focus inside as soon as it mounts), else to
 * the trigger of the menu or popover it lived in, else to the workspace landmark: the first that accepts
 * focus wins, and if none does Radix's own restore is left alone.
 */
function useFocusReturn({
    onCloseAutoFocus,
}: Pick<ComponentProps<typeof DialogPrimitive.Content>, 'onCloseAutoFocus'>) {
    const opener = use(FocusOpenerContext);
    const portalContainer = usePortalContainer();
    const targetDoc = portalContainer?.ownerDocument ?? document;

    return {
        onCloseAutoFocus: (event: Event) => {
            onCloseAutoFocus?.(event);
            if (event.defaultPrevented || opener === null) {
                return;
            }
            if (hasLiveFocus(targetDoc)) {
                event.preventDefault();
                return;
            }
            if (focusFirstAccepting(focusReturnCandidates(opener, targetDoc), targetDoc)) {
                event.preventDefault();
            }
        },
    };
}

const DIALOG_SIZE_CLASS_NAMES = {
    default: '',
    lg: 'sm:max-w-[640px]',
    workspace:
        'h-[640px] max-h-[calc(100dvh-4rem)] w-[920px] max-w-[calc(100vw-4rem)] gap-0 overflow-hidden p-0 sm:max-w-[calc(100vw-4rem)]',
} as const;

const DIALOG_FRAME_CLASS_NAMES = {
    sheet: 'daw-floating-surface [--sheet-edge:var(--color-edge-sheet)] [--sheet-shadow:var(--shadow-sheet-dialog)]',
    flush: 'daw-floating-surface p-0 gap-0 overflow-hidden [--sheet-edge:var(--color-edge-sheet)] [--sheet-shadow:var(--shadow-sheet-dialog)]',
    none: 'p-0 border-none bg-transparent bg-none shadow-none',
} as const;

export function DialogContent({
    className,
    children,
    overlayClassName,
    showCloseButton = true,
    size = 'default',
    frame = 'sheet',
    container,
    onCloseAutoFocus,
    onKeyDown,
    onEscapeKeyDown,
    ...props
}: ComponentProps<typeof DialogPrimitive.Content> & {
    /** Classes for the scrim, which has to share a raised layer with its content. */
    overlayClassName?: string;
    showCloseButton?: boolean;
    size?: keyof typeof DIALOG_SIZE_CLASS_NAMES;
    /** `sheet` draws the card; `flush` drops its padding for a body that fills it; `none` leaves the card to the caller. */
    frame?: keyof typeof DIALOG_FRAME_CLASS_NAMES;
    container?: ComponentProps<typeof DialogPrimitive.Portal>['container'];
}) {
    const focusReturn = useFocusReturn({ onCloseAutoFocus });

    return (
        <DialogPortal data-slot="dialog-portal" container={container}>
            <DialogOverlay className={overlayClassName} />
            <DialogPrimitive.Content
                data-slot="dialog-content"
                {...focusReturn}
                className={cn(
                    'fixed top-[50%] left-[50%] z-50 grid w-full max-w-[calc(100%-2rem)] translate-x-[-50%] translate-y-[-50%] gap-4 rounded-lg p-6 outline-none sm:max-w-lg',
                    DIALOG_SIZE_CLASS_NAMES[size],
                    DIALOG_FRAME_CLASS_NAMES[frame],
                    className
                )}
                {...props}
                onKeyDown={(event) => {
                    onKeyDown?.(event);
                    carryDialogTabToNotice(event);
                }}
                onEscapeKeyDown={(event) => {
                    // On the notice, Escape is the notice's to answer.
                    if (isNoticeEvent(event)) {
                        event.preventDefault();
                        return;
                    }
                    leaveEscapeToPendingEdit(onEscapeKeyDown)(event);
                }}
            >
                <DialogNoticeBranch />
                {children}
                {showCloseButton ? (
                    <DialogPrimitive.Close
                        data-slot="dialog-close"
                        className="absolute top-[22px] right-4 rounded-xs opacity-70 ring-offset-background transition-opacity hover:opacity-100 focus:ring-1 focus:ring-ring focus:ring-offset-2 focus:outline-hidden disabled:pointer-events-none data-[state=open]:bg-accent data-[state=open]:text-muted-foreground [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4"
                    >
                        <XIcon />
                        <span className="sr-only">Close</span>
                    </DialogPrimitive.Close>
                ) : null}
            </DialogPrimitive.Content>
        </DialogPortal>
    );
}

export function DialogHeader({ className, ...props }: ComponentProps<'div'>) {
    return (
        <div
            data-slot="dialog-header"
            className={cn('flex flex-col gap-2 text-center sm:text-left', className)}
            {...props}
        />
    );
}

export function DialogFooter({
    className,
    showCloseButton = false,
    children,
    ...props
}: ComponentProps<'div'> & {
    showCloseButton?: boolean;
}) {
    return (
        <div
            data-slot="dialog-footer"
            className={cn('flex flex-col-reverse gap-2 sm:flex-row sm:justify-end', className)}
            {...props}
        >
            {children}
            {showCloseButton ? (
                <DialogPrimitive.Close asChild>
                    <Button variant="default">Close</Button>
                </DialogPrimitive.Close>
            ) : null}
        </div>
    );
}

export function DialogTitle({ className, ...props }: ComponentProps<typeof DialogPrimitive.Title>) {
    return (
        <DialogPrimitive.Title data-slot="dialog-title" className={cn('text-lg leading-none', className)} {...props} />
    );
}

export function DialogDescription({ className, ...props }: ComponentProps<typeof DialogPrimitive.Description>) {
    return (
        <DialogPrimitive.Description
            data-slot="dialog-description"
            className={cn('text-sm text-muted-foreground', className)}
            {...props}
        />
    );
}
