import { type ReactElement, type RefObject, useEffect, useRef } from 'react';

import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '#/components/ui/dialog';
import { Input } from '#/components/ui/input';
import { cn } from '#/utils/Styles/cn';

import { DIALOG_SERVICE_LAYER } from './dialogServiceLayer';
import { QuestionText } from './QuestionText';
import { QUESTION_TITLE, QUESTION_WINDOW } from './questionWindow';
import { useFocusEachRequest } from './useFocusEachRequest';
import { usePromptDialog } from './usePromptDialog';

function usePreserveComposingEscape(open: boolean, inputRef: RefObject<HTMLInputElement | null>): void {
    useEffect(() => {
        if (!open) {
            return undefined;
        }

        function stopComposingEscape(event: KeyboardEvent) {
            if (event.key === 'Escape' && event.isComposing && event.target === inputRef.current) {
                event.stopPropagation();
            }
        }

        // Window capture runs before Radix's document capture and preserves the IME's default action.
        window.addEventListener('keydown', stopComposingEscape, true);
        return () => window.removeEventListener('keydown', stopComposingEscape, true);
    }, [open, inputRef]);
}

/**
 * Async single-field text-prompt dialog. Subscribes to the `ui.prompt` event
 * bus channel; `promptUser(...)` from `#/utils/Notification/promptUser` is the
 * producer side. Themed sibling of `ConfirmDialog` — replaces `window.prompt`,
 * which blocks the JS event loop.
 *
 * Mounted once at the top of AppShell, next to ConfirmDialog.
 */
export const PromptDialog = (): ReactElement => {
    const { pending, value, setValue, submit, cancel } = usePromptDialog();
    const inputRef = useRef<HTMLInputElement>(null);
    const { contentRef, onOpenAutoFocus } = useFocusEachRequest(pending, () => {
        inputRef.current?.focus();
        inputRef.current?.select();
    });

    const open = Boolean(pending);
    usePreserveComposingEscape(open, inputRef);

    return (
        <Dialog
            open={open}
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
                        // Focus on a key of this dialog would let either reach the window shortcut layer,
                        // which deletes the selected clips. The field still edits its text.
                        if (event.key === 'Delete' || event.key === 'Backspace') {
                            event.stopPropagation();
                        }
                        if (event.nativeEvent.isComposing) {
                            return;
                        }
                        if (event.key === 'Enter') {
                            if (event.target instanceof HTMLElement && event.target.tagName === 'BUTTON') {
                                return;
                            }
                            submit();
                        }
                    }}
                    overlayClassName={DIALOG_SERVICE_LAYER}
                    className={cn(QUESTION_WINDOW, DIALOG_SERVICE_LAYER)}
                >
                    <QuestionText requestId={pending.id}>
                        {pending.title ? <DialogTitle className={QUESTION_TITLE}>{pending.title}</DialogTitle> : null}
                        <DialogDescription className="mt-3 mb-[5px] text-[11px] leading-[15px] text-text-tertiary first:mt-0">
                            {pending.message}
                        </DialogDescription>
                    </QuestionText>
                    {/* The field belongs to the foot, so that a notice does not cover it. */}
                    <Stack data-slot="dialog-footer">
                        <Input
                            ref={inputRef}
                            variant="question"
                            value={value}
                            onChange={(event) => setValue(event.target.value)}
                            placeholder={pending.placeholder}
                            aria-label={pending.title ?? pending.message}
                        />
                        <Row wrap justify="end" gap={3} className="mt-[22px]">
                            <Button size="question" onClick={cancel}>
                                {pending.cancelLabel ?? 'Cancel'}
                            </Button>
                            <Button variant="primary" size="question" onClick={submit}>
                                {pending.confirmLabel ?? 'OK'}
                            </Button>
                        </Row>
                    </Stack>
                </DialogContent>
            ) : null}
        </Dialog>
    );
};
