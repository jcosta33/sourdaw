/**
 * What a pad's own release leaves for its live region to say. It is empty before a release, and again once the
 * text has been spoken, so that whoever reads on through the pad does not meet the same values twice.
 */
import { useEffect, useState } from 'react';

/** Long enough for polite speech to have taken the text. */
const RELEASE_SPOKEN_MS = 1000;

/** The released value, `null` when nothing is to be said, and the setter a release and the next press use. */
export function useReleaseSpeech<Released>() {
    const [released, setReleased] = useState<Released | null>(null);

    useEffect(() => {
        if (released === null) {
            return undefined;
        }
        const timer = setTimeout(() => setReleased(null), RELEASE_SPOKEN_MS);
        return () => clearTimeout(timer);
    }, [released]);

    return [released, setReleased] as const;
}
