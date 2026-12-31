import { useEffect, useState } from 'react';

import { readOutputFigures } from '#/modules/AudioEngine/useCases';

const REFRESH_MS = 1_000;

/** The engine's output figures, read again once a second while the caller is mounted. */
export function useOutputFigures(): ReturnType<typeof readOutputFigures> {
    const [figures, setFigures] = useState(readOutputFigures);

    useEffect(() => {
        const refresh = (): void => {
            const next = readOutputFigures();
            // Unchanged figures keep the object in state, so React has nothing to draw.
            setFigures((current) => (JSON.stringify(current) === JSON.stringify(next) ? current : next));
        };
        refresh();
        const timer = window.setInterval(refresh, REFRESH_MS);
        return () => window.clearInterval(timer);
    }, []);

    return figures;
}
