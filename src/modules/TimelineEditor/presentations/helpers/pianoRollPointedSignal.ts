/** The row under the pointer, and the note there if any. */
export type PianoRollPointed = { pitch: number; noteId: string | null };

export type PianoRollPointedSignal = {
    get: () => PianoRollPointed | null;
    set: (pointed: PianoRollPointed | null) => void;
    subscribe: (listener: () => void) => () => void;
};

/** Pointer movement is frequent, so it travels outside React state: only its readers react. */
export const createPianoRollPointedSignal = (): PianoRollPointedSignal => {
    let current: PianoRollPointed | null = null;
    const listeners = new Set<() => void>();

    return {
        get: () => current,
        set: (pointed) => {
            if (pointed?.pitch === current?.pitch && pointed?.noteId === current?.noteId) {
                return;
            }
            current = pointed;
            for (const listener of listeners) {
                listener();
            }
        },
        subscribe: (listener) => {
            listeners.add(listener);
            return () => {
                listeners.delete(listener);
            };
        },
    };
};
