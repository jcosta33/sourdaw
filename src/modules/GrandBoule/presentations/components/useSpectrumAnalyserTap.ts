import { useEffect, useState } from 'react';

import { SPECTRUM_FFT_SIZE, SPECTRUM_SMOOTHING } from '../helpers/grandBouleSpectrumModel';

type AnalyserContextLike = {
    createAnalyser?: () => AnalyserNode;
};

type AnalyserTapState = {
    readonly source: AnalyserNode;
    readonly dedicated: AnalyserNode;
};

export function useSpectrumAnalyserTap(sourceAnalyser: AnalyserNode | null, active: boolean): AnalyserNode | null {
    const [tap, setTap] = useState<AnalyserTapState | null>(null);

    useEffect(() => {
        if (!active || sourceAnalyser === null) {
            return undefined;
        }

        const context: AnalyserContextLike | undefined = sourceAnalyser.context;
        if (context === undefined || typeof context.createAnalyser !== 'function') {
            return undefined;
        }

        const dedicated = context.createAnalyser();
        dedicated.fftSize = SPECTRUM_FFT_SIZE;
        dedicated.smoothingTimeConstant = SPECTRUM_SMOOTHING;

        try {
            sourceAnalyser.connect(dedicated);
        } catch (error) {
            void error;
            return undefined;
        }

        let cancelled = false;
        queueMicrotask(() => {
            if (!cancelled) {
                setTap({ source: sourceAnalyser, dedicated });
            }
        });

        return () => {
            cancelled = true;
            try {
                sourceAnalyser.disconnect(dedicated);
            } catch (error) {
                void error;
            }
        };
    }, [sourceAnalyser, active]);

    if (!active || sourceAnalyser === null || tap === null || tap.source !== sourceAnalyser) {
        return null;
    }
    return tap.dedicated;
}
