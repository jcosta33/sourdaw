import { type ReactNode, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';

import { useStoreSelector } from '#/infra/store/useStoreSelector';
import { type Track } from '#/modules/Arrangement/stores';
import { automationStore } from '#/modules/Automation/stores';
import { formatGainDb } from '#/utils/audioLevelLaw';
import { animationScheduler } from '#/utils/DOM/AnimationScheduler';

import { transportStore } from '../../stores/transportStore';
import {
    readAppliedMixerAutomationValue,
    type MixerAutomationParameter,
} from '../../useCases/scheduling/applyAutomation/readAppliedMixerAutomationValue';

type PlayingMixerReadingProps = {
    trackId: string;
    automationMode: Track['automationMode'];
    parameter: MixerAutomationParameter;
    /** Receives every 60fps value change imperatively, without waiting for text throttling. */
    onValue?: (value: number | null) => void;
    /** Draws what is playing, or `null` while automation drives nothing. */
    children: (reading: PlayingReading | null) => ReactNode;
};

type PlayingReading = {
    /** The number as a readout writes it, a gain in dB without its unit. */
    text: string;
    /** In the control's own units, as it stood when `text` last changed. */
    value: number;
};

type LaneReadingProps = Omit<PlayingMixerReadingProps, 'automationMode'>;

function formatPlayingValue(parameter: MixerAutomationParameter, value: number): string {
    if (parameter === 'gain') {
        return formatGainDb(value);
    }
    const rounded = Math.round(value);
    if (rounded === 0) {
        return 'C';
    }
    if (rounded > 0) {
        return `R${rounded}`;
    }
    return `L${Math.abs(rounded)}`;
}

function ActivePlayingMixerReading({ trackId, parameter, onValue, children }: LaneReadingProps): ReactNode {
    const id = useId();
    const [reading, setReading] = useState<PlayingReading | null>(null);
    const onValueRef = useRef(onValue);

    useLayoutEffect(() => {
        onValueRef.current = onValue;
    });

    useEffect(() => {
        let lastRead: number | null = null;
        let previousText: string | null = null;
        let previousValue: number | null = null;
        const sample = (time: DOMHighResTimeStamp): void => {
            const value = readAppliedMixerAutomationValue(trackId, parameter);
            const nextValue = value ?? null;
            if (!Object.is(nextValue, previousValue)) {
                previousValue = nextValue;
                onValueRef.current?.(nextValue);
            }

            if (lastRead !== null && time - lastRead < 1000 / 30) {
                return;
            }
            lastRead = time;

            let next: PlayingReading | null = null;
            let text: string | null = null;
            if (value !== undefined) {
                text = formatPlayingValue(parameter, value);
                next = { text, value };
            }
            if (text !== previousText) {
                previousText = text;
                setReading(next);
            }
        };

        animationScheduler.register(`playing-mixer-${id}`, sample);
        return () => {
            animationScheduler.unregister(`playing-mixer-${id}`);
            onValueRef.current?.(null);
        };
    }, [id, parameter, trackId]);

    return children(reading);
}

function CandidatePlayingMixerReading({ trackId, parameter, onValue, children }: LaneReadingProps): ReactNode {
    const hasLane = useStoreSelector(
        automationStore,
        (state) =>
            state?.lanes.some(
                (lane) => lane.trackId === trackId && lane.parameterId === parameter && lane.enabled !== false
            ) ?? false
    );
    if (!hasLane) {
        return children(null);
    }

    return (
        <ActivePlayingMixerReading
            key={`${trackId}-${parameter}`}
            trackId={trackId}
            parameter={parameter}
            onValue={onValue}
        >
            {children}
        </ActivePlayingMixerReading>
    );
}

export function PlayingMixerReading({
    trackId,
    automationMode,
    parameter,
    onValue,
    children,
}: PlayingMixerReadingProps): ReactNode {
    const isPlaying = useStoreSelector(transportStore, (state) => state?.isPlaying ?? false);
    if (!isPlaying || automationMode !== 'read') {
        return children(null);
    }

    return (
        <CandidatePlayingMixerReading
            key={`${trackId}-${parameter}`}
            trackId={trackId}
            parameter={parameter}
            onValue={onValue}
        >
            {children}
        </CandidatePlayingMixerReading>
    );
}
