import { useRef } from 'react';

import { type StatusBarMetricRefs } from './useStatusBarMetrics';

/** One ref per element the status bar's frame tick writes. */
export const useStatusBarMetricRefs = (): StatusBarMetricRefs => {
    const cpuBar = useRef<HTMLDivElement>(null);
    const cpuText = useRef<HTMLSpanElement>(null);
    const cpuAlert = useRef<HTMLSpanElement>(null);
    const memContainer = useRef<HTMLDivElement>(null);
    const memText = useRef<HTMLSpanElement>(null);
    const sampleRate = useRef<HTMLSpanElement>(null);
    const cardSampleRate = useRef<HTMLSpanElement>(null);
    const latency = useRef<HTMLSpanElement>(null);
    const cardLatency = useRef<HTMLSpanElement>(null);
    const masterLevelBar = useRef<HTMLDivElement>(null);
    const masterLevelText = useRef<HTMLSpanElement>(null);
    const engineState = useRef<HTMLButtonElement>(null);
    const engineLamp = useRef<HTMLSpanElement>(null);
    const engineWord = useRef<HTMLSpanElement>(null);
    const cardEngineWord = useRef<HTMLSpanElement>(null);
    const cardEngineHelp = useRef<HTMLParagraphElement>(null);

    return {
        cpuBar,
        cpuText,
        cpuAlert,
        memContainer,
        memText,
        sampleRate,
        cardSampleRate,
        latency,
        cardLatency,
        masterLevelBar,
        masterLevelText,
        engineState,
        engineLamp,
        engineWord,
        cardEngineWord,
        cardEngineHelp,
    };
};
