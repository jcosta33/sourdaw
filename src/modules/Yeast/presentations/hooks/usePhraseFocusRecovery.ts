import { type FocusEvent, useLayoutEffect, useRef } from 'react';

export function usePhraseFocusRecovery({ hasArp, active }: { hasArp: boolean; active: boolean }) {
    const addArpeggiatorRef = useRef<HTMLButtonElement>(null);
    const phraseModeRef = useRef<HTMLSelectElement>(null);
    const focusedPhraseRef = useRef<HTMLElement>(null);

    // A pattern edit or undo can shrink the steps while the same arpeggiator stays, so recover after every commit.
    useLayoutEffect(() => {
        const focused = focusedPhraseRef.current;
        if (!focused || focused.isConnected) {
            return;
        }
        focusedPhraseRef.current = null;
        if (
            !active ||
            (document.activeElement !== document.body && document.activeElement !== document.documentElement)
        ) {
            return;
        }
        (hasArp ? phraseModeRef.current : addArpeggiatorRef.current)?.focus();
    });

    function handlePhraseFocus(event: FocusEvent<HTMLDivElement>): void {
        if (event.target instanceof HTMLElement) {
            focusedPhraseRef.current = event.target;
        }
    }

    function handlePhraseBlur(event: FocusEvent<HTMLDivElement>): void {
        const focused = focusedPhraseRef.current;
        if (!focused) {
            return;
        }
        if (event.relatedTarget !== null) {
            focusedPhraseRef.current = null;
            return;
        }
        // Chromium may blur with no related target before removing the focused node.
        queueMicrotask(() => {
            if (focusedPhraseRef.current === focused && focused.isConnected && document.activeElement !== focused) {
                focusedPhraseRef.current = null;
            }
        });
    }

    return { addArpeggiatorRef, phraseModeRef, handlePhraseFocus, handlePhraseBlur };
}
