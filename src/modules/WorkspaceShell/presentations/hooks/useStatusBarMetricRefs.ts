import { useRef } from 'react';

import { useStatusBarMetrics, type StatusBarMetricRefs } from './useStatusBarMetrics';

type StatusBarElementRefs = { [Key in keyof StatusBarMetricRefs as `${Key}Ref`]: StatusBarMetricRefs[Key] };

/**
 * One ref per element the status bar's frame tick writes, with the tick running on them. Each is returned on its
 * own, for the component that draws its element.
 */
export const useStatusBarMetricRefs = (): StatusBarElementRefs => {
    const cpuBarRef = useRef<HTMLDivElement>(null);
    const cpuTextRef = useRef<HTMLSpanElement>(null);
    const cpuAlertRef = useRef<HTMLSpanElement>(null);
    const memContainerRef = useRef<HTMLDivElement>(null);
    const memTextRef = useRef<HTMLSpanElement>(null);
    const sampleRateRef = useRef<HTMLSpanElement>(null);
    const cardSampleRateRef = useRef<HTMLSpanElement>(null);
    const latencyRef = useRef<HTMLSpanElement>(null);
    const cardLatencyRef = useRef<HTMLSpanElement>(null);
    const engineStateRef = useRef<HTMLButtonElement>(null);
    const engineLampRef = useRef<HTMLSpanElement>(null);
    const engineWordRef = useRef<HTMLSpanElement>(null);
    const cardEngineWordRef = useRef<HTMLSpanElement>(null);
    const cardEngineHelpRef = useRef<HTMLParagraphElement>(null);

    useStatusBarMetrics({
        cpuBar: cpuBarRef,
        cpuText: cpuTextRef,
        cpuAlert: cpuAlertRef,
        memContainer: memContainerRef,
        memText: memTextRef,
        sampleRate: sampleRateRef,
        cardSampleRate: cardSampleRateRef,
        latency: latencyRef,
        cardLatency: cardLatencyRef,
        engineState: engineStateRef,
        engineLamp: engineLampRef,
        engineWord: engineWordRef,
        cardEngineWord: cardEngineWordRef,
        cardEngineHelp: cardEngineHelpRef,
    });

    return {
        cpuBarRef,
        cpuTextRef,
        cpuAlertRef,
        memContainerRef,
        memTextRef,
        sampleRateRef,
        cardSampleRateRef,
        latencyRef,
        cardLatencyRef,
        engineStateRef,
        engineLampRef,
        engineWordRef,
        cardEngineWordRef,
        cardEngineHelpRef,
    };
};
