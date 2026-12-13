import { useLayoutEffect, useRef, useState } from 'react';

import { notifyUser } from '#/utils/Notification/notifyUser';

export function useClipboardFeedback(text: string) {
    const [feedback, setFeedback] = useState({ text, copied: false });
    const attempt = useRef(0);
    const active = useRef(false);
    const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
    if (feedback.text !== text) {
        setFeedback({ text, copied: false });
    }

    useLayoutEffect(() => {
        active.current = true;
        return () => {
            active.current = false;
            attempt.current += 1;
            if (timer.current !== null) {
                clearTimeout(timer.current);
                timer.current = null;
            }
        };
    }, [text]);

    const copy = (): void => {
        const id = ++attempt.current;
        if (timer.current !== null) {
            clearTimeout(timer.current);
            timer.current = null;
        }
        setFeedback({ text, copied: false });
        const isCurrent = (): boolean => active.current && attempt.current === id;
        const failed = (): void => {
            if (isCurrent()) {
                notifyUser('Could not copy to the clipboard.', 'error');
            }
        };
        try {
            if (!navigator.clipboard?.writeText) {
                failed();
                return;
            }
            void navigator.clipboard.writeText(text).then(() => {
                if (!isCurrent()) {
                    return;
                }
                setFeedback({ text, copied: true });
                timer.current = setTimeout(() => {
                    setFeedback({ text, copied: false });
                    timer.current = null;
                }, 2000);
            }, failed);
        } catch {
            failed();
        }
    };
    return { copied: feedback.text === text && feedback.copied, copy };
}
