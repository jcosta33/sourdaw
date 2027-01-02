import { type KeyboardEvent, type ReactElement, type RefObject, useEffect, useId, useRef, useState } from 'react';

import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';

import { type ProofTarget } from '../../models/ProofPatch';
import {
    PROOF_LOUDNESS_DEFAULT_WIDTH,
    PROOF_LOUDNESS_PLOT_HEIGHT,
    PROOF_LOUDNESS_PLOT_LEFT,
    PROOF_LOUDNESS_RIGHT_GUTTER,
    PROOF_LOUDNESS_SCREEN_HEIGHT,
    PROOF_LOUDNESS_TARGETS,
    PROOF_LOUDNESS_TICKS,
    PROOF_LOUDNESS_TIME_MARKS,
    buildLoudnessBarPaths,
    formatLoudnessRange,
    formatLoudnessValue,
    formatTargetDelta,
    formatTargetLufsValue,
    hasIntegratedReading,
    lufsToPlotY,
} from '../helpers/proofChainLoudnessMath';

export type ProofChainLoudnessDisplayProps = {
    samples: readonly number[];
    target: ProofTarget;
    targetLufs: number;
    integratedLufs: number;
    shortTermLufs: number;
    lra: number;
    alertText: string | null;
    onSelectTarget: (target: ProofTarget) => void;
    onResetLoudness: () => void;
};

type ProofLoudnessSvgProps = {
    screenWidth: number;
    samples: readonly number[];
    target: ProofTarget;
    targetLufs: number;
    integratedLufs: number;
    hasIntegrated: boolean;
};

type ProofLoudnessAnnotationsProps = {
    plotLeft: number;
    plotRight: number;
    plotWidth: number;
    plotHeight: number;
    target: ProofTarget;
    targetLufs: number;
};

type ProofWholeStatusProps = {
    alertText: string | null;
    hasIntegrated: boolean;
    integratedLufs: number;
    targetLufs: number;
};

type ProofWholeReadoutProps = {
    alertText: string | null;
    hasIntegrated: boolean;
    integratedLufs: number;
    targetLufs: number;
    shortTermLufs: number;
    lra: number;
    onResetLoudness: () => void;
};

function getNextTargetIndex(key: string, currentIndex: number, count: number): number | null {
    if (key === 'ArrowDown' || key === 'ArrowRight') {
        return (currentIndex + 1) % count;
    }
    if (key === 'ArrowUp' || key === 'ArrowLeft') {
        return (currentIndex - 1 + count) % count;
    }
    if (key === 'Home') {
        return 0;
    }
    if (key === 'End') {
        return count - 1;
    }
    return null;
}

const atPlotY = (lufs: number): number => Math.round(lufsToPlotY(lufs)) + 0.5;

function useLoudnessScreenWidth(): {
    screenRef: RefObject<HTMLElement | null>;
    screenWidth: number;
} {
    const screenRef = useRef<HTMLElement | null>(null);
    const [screenWidth, setScreenWidth] = useState(PROOF_LOUDNESS_DEFAULT_WIDTH);

    useEffect(() => {
        const element = screenRef.current;
        if (!element || typeof ResizeObserver === 'undefined') {
            return undefined;
        }

        const observer = new ResizeObserver((entries) => {
            const entry = entries[0];
            if (!entry) {
                return;
            }
            const rounded = Math.round(entry.contentRect.width);
            if (rounded >= 320) {
                setScreenWidth((current) => (current === rounded ? current : rounded));
            }
        });
        observer.observe(element);
        return () => {
            observer.disconnect();
        };
    }, []);

    return { screenRef, screenWidth };
}

const ProofLoudnessAnnotations = ({
    plotLeft,
    plotRight,
    plotWidth,
    plotHeight,
    target,
    targetLufs,
}: ProofLoudnessAnnotationsProps): ReactElement => {
    const legendX = plotRight + 40;
    const headingRightX = plotRight + 150;
    let headingLabel = 'Target';
    let headingUnit = 'LUFS';
    if (target === 'custom') {
        headingLabel = 'Custom';
        headingUnit = `${formatTargetLufsValue(targetLufs)} LUFS`;
    }

    return (
        <>
            <path d={`M${plotLeft} ${plotHeight + 0.5}H${plotRight}`} stroke="var(--proof-axis)" />
            {PROOF_LOUDNESS_TICKS.map((tick) => (
                <text key={tick} x={25} y={atPlotY(tick) + 3.5} textAnchor="end">
                    {`−${-tick}`}
                </text>
            ))}
            <text x={plotLeft} y={225}>
                30 s
            </text>
            {PROOF_LOUDNESS_TIME_MARKS.map((seconds) => (
                <text key={seconds} x={plotRight - (seconds / 30) * plotWidth} y={225} textAnchor="middle">
                    {`${seconds} s`}
                </text>
            ))}
            <text x={plotRight} y={225} textAnchor="end">
                Now
            </text>
            <text x={legendX} y={17}>
                {headingLabel}
            </text>
            <text x={headingRightX} y={17} textAnchor="end">
                {headingUnit}
            </text>
            <g transform={`translate(${legendX} 189)`}>
                <path d="M0 -8h7v7h-7z" fill="var(--proof-dev)" />
                <text x={15}>Momentary</text>
            </g>
            <g transform={`translate(${legendX} 207)`}>
                <path d="M0 -8h7v7h-7z" fill="var(--proof-over)" />
                <text x={15}>Above target</text>
            </g>
            <g transform={`translate(${legendX} 225)`}>
                <path d="M0 -4l8 -4v8z" fill="var(--proof-mark)" />
                <text x={15}>Integrated</text>
            </g>
        </>
    );
};

const ProofLoudnessSvg = ({
    screenWidth,
    samples,
    target,
    targetLufs,
    integratedLufs,
    hasIntegrated,
}: ProofLoudnessSvgProps): ReactElement => {
    const gradientId = useId();
    const plotLeft = PROOF_LOUDNESS_PLOT_LEFT;
    const plotWidth = Math.max(100, screenWidth - plotLeft - PROOF_LOUDNESS_RIGHT_GUTTER);
    const plotRight = plotLeft + plotWidth;
    const plotHeight = PROOF_LOUDNESS_PLOT_HEIGHT;
    const targetY = atPlotY(targetLufs);
    const gridPath = PROOF_LOUDNESS_TICKS.map((tick) => `M${plotLeft} ${atPlotY(tick)}H${plotRight}`).join('');
    const { body, cap, hot, hotCap } = buildLoudnessBarPaths({ samples, targetLufs, plotLeft, plotWidth });
    const integratedY = lufsToPlotY(integratedLufs);

    return (
        <svg
            width={screenWidth}
            height={PROOF_LOUDNESS_SCREEN_HEIGHT}
            role="img"
            aria-label="Output loudness, last 30 seconds, against the delivery target"
        >
            <defs>
                <linearGradient id={gradientId} gradientUnits="userSpaceOnUse" x1="0" y1="40" x2="0" y2={plotHeight}>
                    <stop stopColor="var(--proof-dev)" stopOpacity="var(--proof-body)" />
                    <stop offset="1" stopColor="var(--proof-dev)" stopOpacity="var(--proof-foot)" />
                </linearGradient>
            </defs>
            <path d={gridPath} stroke="var(--proof-grid)" />
            <path d={body} fill={`url(#${gradientId})`} />
            <path d={cap} fill="var(--proof-dev)" />
            <path d={hot} fill="var(--proof-over)" opacity="var(--proof-hot)" />
            <path d={hotCap} fill="var(--proof-over)" />
            <path d={`M${plotLeft} ${targetY}H${plotRight + 4}`} stroke="var(--proof-mark)" />
            {PROOF_LOUDNESS_TARGETS.map((item, index) => (
                <path
                    key={item.id}
                    d={`M${plotRight + 4} ${atPlotY(item.lufs)}h5L${plotRight + 20} ${40.5 + index * 28}h7`}
                    fill="none"
                    stroke={item.id === target ? 'var(--proof-mark)' : 'var(--proof-lead)'}
                />
            ))}
            {hasIntegrated ? (
                <path
                    data-testid="integrated-marker"
                    d={`M${plotRight + 1} ${integratedY}l8 -4v8z`}
                    fill="var(--proof-mark)"
                />
            ) : null}
            <ProofLoudnessAnnotations
                plotLeft={plotLeft}
                plotRight={plotRight}
                plotWidth={plotWidth}
                plotHeight={plotHeight}
                target={target}
                targetLufs={targetLufs}
            />
        </svg>
    );
};

const ProofWholeStatus = ({
    alertText,
    hasIntegrated,
    integratedLufs,
    targetLufs,
}: ProofWholeStatusProps): ReactElement => {
    if (alertText !== null) {
        return (
            <p role="alert" aria-live="polite" className="proof-whole-alert">
                {alertText}
            </p>
        );
    }
    if (hasIntegrated) {
        return <p className="proof-whole-delta">{formatTargetDelta(integratedLufs, targetLufs)}</p>;
    }
    return (
        <p className="proof-whole-delta" aria-hidden="true">
            {'\u00A0'}
        </p>
    );
};

const ProofWholeReadout = ({
    alertText,
    hasIntegrated,
    integratedLufs,
    targetLufs,
    shortTermLufs,
    lra,
    onResetLoudness,
}: ProofWholeReadoutProps): ReactElement => {
    const wholeClassName = cn('proof-whole', alertText !== null && 'proof-whole-has-alert');

    return (
        <section className={wholeClassName} aria-label="Whole song">
            <div className="proof-whole-header">
                <h2 className="proof-whole-title">Integrated</h2>
                <Button
                    type="button"
                    size="panel"
                    lamp={false}
                    title="Reset integrated loudness, true peak and loudness range"
                    onClick={onResetLoudness}
                >
                    Reset loudness
                </Button>
            </div>
            <output className="proof-whole-big" aria-label="Integrated loudness">
                {formatLoudnessValue(integratedLufs)}
                <small>LUFS</small>
            </output>
            <ProofWholeStatus
                alertText={alertText}
                hasIntegrated={hasIntegrated}
                integratedLufs={integratedLufs}
                targetLufs={targetLufs}
            />
            <dl className="proof-whole-dl">
                <div className="proof-whole-row">
                    <dt>Short-term</dt>
                    <dd>{`${formatLoudnessValue(shortTermLufs)} LUFS`}</dd>
                </div>
                <div className="proof-whole-row">
                    <dt>Loudness range</dt>
                    <dd>{`${formatLoudnessRange(lra)} LU`}</dd>
                </div>
            </dl>
        </section>
    );
};

/** Pure presentation leaf for Proof's Chain loudness screen, delivery target list, and integrated readout. */
export const ProofChainLoudnessDisplay = ({
    samples,
    target,
    targetLufs,
    integratedLufs,
    shortTermLufs,
    lra,
    alertText,
    onSelectTarget,
    onResetLoudness,
}: ProofChainLoudnessDisplayProps): ReactElement => {
    const { screenRef, screenWidth } = useLoudnessScreenWidth();
    const targetButtonsRef = useRef<Array<HTMLButtonElement | null>>([]);

    const handleTargetKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number): void => {
        const nextIndex = getNextTargetIndex(event.key, index, PROOF_LOUDNESS_TARGETS.length);
        if (nextIndex === null) {
            return;
        }
        const nextTarget = PROOF_LOUDNESS_TARGETS[nextIndex];
        if (!nextTarget) {
            return;
        }
        event.preventDefault();
        targetButtonsRef.current[nextIndex]?.focus();
        onSelectTarget(nextTarget.id);
    };

    const hasIntegrated = hasIntegratedReading(integratedLufs);

    return (
        <div className="proof-loudness-top">
            <section ref={screenRef} className="proof-loudness-screen" aria-label="Loudness">
                <ProofLoudnessSvg
                    screenWidth={screenWidth}
                    samples={samples}
                    target={target}
                    targetLufs={targetLufs}
                    integratedLufs={integratedLufs}
                    hasIntegrated={hasIntegrated}
                />
                <div className="proof-loudness-targets" role="radiogroup" aria-label="Target">
                    {PROOF_LOUDNESS_TARGETS.map((item, index) => (
                        <button
                            key={item.id}
                            ref={(node) => {
                                targetButtonsRef.current[index] = node;
                            }}
                            type="button"
                            role="radio"
                            aria-checked={target === item.id}
                            className="proof-loudness-target"
                            onClick={() => onSelectTarget(item.id)}
                            onKeyDown={(event) => handleTargetKeyDown(event, index)}
                        >
                            <span>{item.label}</span>
                            <span>{formatTargetLufsValue(item.lufs)}</span>
                        </button>
                    ))}
                </div>
            </section>
            <ProofWholeReadout
                alertText={alertText}
                hasIntegrated={hasIntegrated}
                integratedLufs={integratedLufs}
                targetLufs={targetLufs}
                shortTermLufs={shortTermLufs}
                lra={lra}
                onResetLoudness={onResetLoudness}
            />
        </div>
    );
};
