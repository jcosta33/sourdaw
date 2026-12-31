import { type ReactElement, useRef } from 'react';

import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '#/components/ui/dialog';
import { cn } from '#/utils/Styles/cn';

import { DIALOG_SERVICE_LAYER } from './dialogServiceLayer';
import { FateLines } from './FateLines';
import { QuestionText } from './QuestionText';
import { QUESTION_TITLE, QUESTION_WINDOW } from './questionWindow';
import { useConfirmationDialog } from './useConfirmationDialog';
import { useFocusEachRequest } from './useFocusEachRequest';

/**
 * Async confirmation dialog. Subscribes to the `ui.confirm` event bus
 * channel; `confirmUser(...)` from `#/utils/Notification/confirmUser`
 * is the producer side. Replaces `window.confirm` (§183.1 / §196.1)
 * which blocks the JS event loop and causes audible dropouts.
 *
 * Mounted once at the top of AppShell, next to NotificationToast.
 */
export const ConfirmDialog = (): ReactElement => {
    const { pending, confirm, cancel } = useConfirmationDialog();
    const isDanger = pending?.variant === 'danger';
    const cancelRef = useRef<HTMLButtonElement>(null);
    const { contentRef, onOpenAutoFocus } = useFocusEachRequest(pending, () => {
        cancelRef.current?.focus();
    });

    return (
        <Dialog
            open={Boolean(pending)}
            onOpenChange={(open) => {
                if (!open) {
                    cancel();
                }
            }}
        >
            {pending ? (
                <DialogContent
                    showCloseButton={false}
                    role="dialog"
                    aria-modal="true"
                    aria-label={pending.title ?? pending.message}
                    ref={contentRef}
                    onOpenAutoFocus={onOpenAutoFocus}
                    onKeyDown={(event) => {
                        // This dialog portals to <body> with a focused
                        // button, so an unstopped Delete/Backspace reaches
                        // the window-level shortcut layer and deletes the
                        // selected clips with no confirmation (#3602).
                        // Enter/Escape must keep bubbling: Radix dismiss and
                        // the Enter-confirm path listen above this content.
                        if (event.key === 'Delete' || event.key === 'Backspace') {
                            event.stopPropagation();
                        }
                        if (event.key === 'Enter') {
                            // A Return held since before the focus came here, from a notice just dismissed or the
                            // control that asked, is not an answer. Cancelling it keeps the button from being pressed.
                            if (event.repeat) {
                                event.preventDefault();
                                return;
                            }
                            if (event.target instanceof HTMLElement && event.target.tagName === 'BUTTON') {
                                return;
                            }
                            // A destructive choice is never the keyboard default
                            // (macOS HIG, every DAW's save-on-close prompt), so
                            // Enter answers a danger question with Cancel, the
                            // button that holds initial focus.
                            if (isDanger) {
                                cancel();
                                return;
                            }
                            confirm();
                        }
                    }}
                    overlayClassName={DIALOG_SERVICE_LAYER}
                    className={cn(QUESTION_WINDOW, DIALOG_SERVICE_LAYER)}
                >
                    <QuestionText requestId={pending.id}>
                        {pending.title ? <DialogTitle className={QUESTION_TITLE}>{pending.title}</DialogTitle> : null}
                        {pending.fate ? (
                            <FateLines fate={pending.fate} />
                        ) : (
                            <DialogDescription className="mt-[10px] text-[13px] leading-[19px] text-text-secondary first:mt-0">
                                {pending.message}
                            </DialogDescription>
                        )}
                    </QuestionText>
                    <Row data-slot="dialog-footer" wrap justify="end" gap={3} className="mt-[22px]">
                        <Button
                            ref={cancelRef}
                            size="question"
                            className={isDanger ? 'text-text-primary' : undefined}
                            onClick={cancel}
                        >
                            {pending.cancelLabel ?? 'Cancel'}
                        </Button>
                        <Button variant={isDanger ? 'destructive' : 'primary'} size="question" onClick={confirm}>
                            {pending.confirmLabel ?? 'OK'}
                        </Button>
                    </Row>
                </DialogContent>
            ) : null}
        </Dialog>
    );
};
