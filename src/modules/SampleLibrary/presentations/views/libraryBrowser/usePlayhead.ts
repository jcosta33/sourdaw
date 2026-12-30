import { useEffect, useState } from 'react';

import { type LibraryPreview } from '../libraryPreviewTypes';

/** The seconds into the sounding sample, read once a frame; zero when `playingId` names none. */
export function usePlayhead(playingId: string | null, readSeconds: LibraryPreview['playheadSeconds']): number {
    const [position, setPosition] = useState<{ id: string | null; seconds: number }>({ id: null, seconds: 0 });

    useEffect(() => {
        if (playingId === null) {
            return undefined;
        }
        let frame = requestAnimationFrame(function read() {
            const seconds = readSeconds() ?? 0;
            setPosition((previous) => {
                if (previous.id === playingId && previous.seconds === seconds) {
                    return previous;
                }
                return { id: playingId, seconds };
            });
            frame = requestAnimationFrame(read);
        });
        return () => cancelAnimationFrame(frame);
    }, [playingId, readSeconds]);

    return position.id === playingId ? position.seconds : 0;
}
