import { useLayoutEffect, useRef, useState } from 'react';

import { notifyUser } from '#/utils/Notification/notifyUser';

export function useClipboardFeedback(text: string) {
    const [feedback, setFeedback] = useState({ text, copied: false });
    const attemptRef = useRef(0);
    const activeRef = useRef(false);
    const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    if (feedback.text !== text) {
        setFeedback({ text, copied: false });
    }

    useLayoutEffect(() => {
        activeRef.current = true;
        return () => {
            activeRef.current = false;
            attemptRef.current += 1;
            if (timerRef.current !== null) {
                clearTimeout(timerRef.current);
                timerRef.current = null;
            }
        };
    }, [text]);

    const copyAsync = async (): Promise<void> => {
        const id = ++attemptRef.current;
        if (timerRef.current !== null) {
            clearTimeout(timerRef.current);
            timerRef.current = null;
        }
        setFeedback({ text, copied: false });
        const isCurrent = (): boolean => activeRef.current && attemptRef.current === id;
        const failed = (): void => {
            if (isCurrent()) {
                notifyUser('Could not copy to the clipboard.', 'error');
            }
        };
        try {
            await navigator.clipboard.writeText(text);
        } catch {
            failed();
            return;
        }
        if (!isCurrent()) {
            return;
        }
        setFeedback({ text, copied: true });
        timerRef.current = setTimeout(() => {
            setFeedback({ text, copied: false });
            timerRef.current = null;
        }, 2000);
    };
    const copy = (): void => {
        void copyAsync();
    };
    return { copied: feedback.text === text && feedback.copied, copy };
}
