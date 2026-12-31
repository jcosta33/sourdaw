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

    /** Whether the field closed. */
    const commit = (edited: DurationEditSession, rawValue: string, keepOpen: boolean): boolean => {
        if (activeSessionIdRef.current !== edited.sessionId) {
            return false;
        }
        if (rawValue === edited.initialDraft) {
            close(edited);
            return true;
        }
        const parsed = parseSetlistDuration(rawValue);
        if (parsed === null && keepOpen) {
            setSession((current) =>
                current?.sessionId === edited.sessionId ? { ...current, invalid: true } : current
            );
            return false;
        }
        close(edited);
        if (parsed !== null) {
            updateSetlistItem(edited.itemId, { estimatedDuration: parsed });
        }
        return true;
    };

    const change = (sessionId: number, value: string): void => {
        setSession((current) =>
            current?.sessionId === sessionId ? { ...current, draft: value, invalid: false } : current
        );
    };

    const blur = (edited: DurationEditSession, rawValue: string): void => {
        commit(edited, rawValue, false);
    };

    /** Whether the key closed the field. */
    const keyDown = (event: KeyboardEvent<HTMLInputElement>, edited: DurationEditSession): boolean => {
        event.stopPropagation();
        if (event.nativeEvent.isComposing) {
            return false;
        }
        if (event.key === 'Enter') {
            event.preventDefault();
            return commit(edited, event.currentTarget.value, true);
        }
        if (event.key === 'Escape') {
            event.preventDefault();
            close(edited);
            return true;
        }
        return false;
    };

    return { session, start, change, blur, keyDown };
};
