import { type KeyboardEvent, useRef, useState } from 'react';

import { formatSetlistDuration } from '../../useCases/setlist/formatSetlistDuration';
import { parseSetlistDuration } from '../../useCases/setlist/parseSetlistDuration';
import { updateSetlistItem } from '../../useCases/setlist/updateSetlistItem';

export type DurationEditSession = {
    sessionId: number;
    itemId: string;
    initialDraft: string;
    draft: string;
    invalid: boolean;
};

/**
 * One duration field at a time. A session that has ended ignores whatever its field still sends.
 * `onClose` hears which song's field closed.
 */
export const useSetlistDurationEdit = (onClose: (itemId: string) => void) => {
    const nextSessionIdRef = useRef(1);
    const activeSessionIdRef = useRef<number | null>(null);
    const [session, setSession] = useState<DurationEditSession | null>(null);

    const start = (itemId: string, durationSeconds: number): void => {
        const sessionId = nextSessionIdRef.current++;
        activeSessionIdRef.current = sessionId;
        const initialDraft = formatSetlistDuration(durationSeconds);
        setSession({ sessionId, itemId, initialDraft, draft: initialDraft, invalid: false });
    };

    const close = ({ sessionId, itemId }: DurationEditSession): void => {
        if (activeSessionIdRef.current === sessionId) {
            activeSessionIdRef.current = null;
        }
        setSession((current) => (current?.sessionId === sessionId ? null : current));
        onClose(itemId);
    };

    const commit = (edited: DurationEditSession, rawValue: string, keepOpen: boolean): void => {
        if (activeSessionIdRef.current !== edited.sessionId) {
            return;
        }
        if (rawValue === edited.initialDraft) {
            close(edited);
            return;
        }
        const parsed = parseSetlistDuration(rawValue);
        if (parsed === null && keepOpen) {
            setSession((current) =>
                current?.sessionId === edited.sessionId ? { ...current, invalid: true } : current
            );
            return;
        }
        close(edited);
        if (parsed !== null) {
            updateSetlistItem(edited.itemId, { estimatedDuration: parsed });
        }
    };

    const change = (sessionId: number, value: string): void => {
        setSession((current) =>
            current?.sessionId === sessionId ? { ...current, draft: value, invalid: false } : current
        );
    };

    const blur = (edited: DurationEditSession, rawValue: string): void => {
        commit(edited, rawValue, false);
    };

    const keyDown = (event: KeyboardEvent<HTMLInputElement>, edited: DurationEditSession): void => {
        event.stopPropagation();
        if (event.nativeEvent.isComposing) {
            return;
        }
        if (event.key === 'Enter') {
            event.preventDefault();
            commit(edited, event.currentTarget.value, true);
        } else if (event.key === 'Escape') {
            event.preventDefault();
            close(edited);
        }
    };

    return { session, start, change, blur, keyDown };
};
