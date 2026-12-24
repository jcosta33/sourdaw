import { type ReactElement, type RefObject, useEffect, useLayoutEffect, useRef, useState } from 'react';

import { Grid, Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { MAX_AUDIBLE_FREQ_HZ, MIN_AUDIBLE_FREQ_HZ } from '#/utils/audioSpectrum';
import { padColorStyle } from '#/utils/UI/padColors';

import { TOASTER_PAD_COUNT, type PadState } from '../../models/ToasterKit';

export type SixteenLevelsTarget = 'velocity' | 'tune' | 'decay' | 'filter';

type PadGridProps = {
    pads: PadState[];
    selectedIndex: number;
    onSelectPad: (index: number) => void;
    onTriggerPad: (index: number) => void;
    sixteenLevelsTarget?: SixteenLevelsTarget | null;
    targetPadName?: string;
    onReleasePad?: (index: number) => void;
};

type PadHold = { source: 'mouse'; index: number } | { source: 'keyboard'; index: number; key: string };

function releasePadHold(hold: RefObject<PadHold | null>, onReleasePad: PadGridProps['onReleasePad']): void {
    const current = hold.current;
    if (current === null) {
        return;
    }
    hold.current = null;
    onReleasePad?.(current.index);
}

function getLevelText(target: SixteenLevelsTarget, index: number): string {
    const fraction = (index + 1) / TOASTER_PAD_COUNT;
    switch (target) {
        case 'velocity':
            return `Vel ${Math.round(fraction * 127)}`;
        case 'tune':
            return `${(-24 + fraction * 48).toFixed(1)}st`;
        case 'decay':
            return `${Math.round(fraction * 100)}%`;
        case 'filter':
            return `${Math.round(MIN_AUDIBLE_FREQ_HZ * (MAX_AUDIBLE_FREQ_HZ / MIN_AUDIBLE_FREQ_HZ) ** fraction)}Hz`;
        default:
            return '';
    }
}

export const PadGrid = ({
    pads,
    selectedIndex,
    onSelectPad,
    onTriggerPad,
    sixteenLevelsTarget,
    targetPadName,
    onReleasePad,
}: PadGridProps): ReactElement => {
    const [flashingPads, setFlashingPads] = useState<Set<number>>(new Set());
    const flashTimers = useRef<Map<number, ReturnType<typeof setTimeout>>>(new Map());
    const heldPadRef = useRef<PadHold | null>(null);
    const mouseActivationRef = useRef<number | null>(null);
    const keyboardActivationRef = useRef<number | null>(null);
    const releasePadRef = useRef(onReleasePad);

    useLayoutEffect(() => {
        releasePadRef.current = onReleasePad;
    }, [onReleasePad]);

    function triggerFlash(index: number): void {
        setFlashingPads((previous) => new Set(previous).add(index));
        const existingTimer = flashTimers.current.get(index);
        if (existingTimer) {
            clearTimeout(existingTimer);
        }

        flashTimers.current.set(
            index,
            setTimeout(() => {
                setFlashingPads((previous) => {
                    const next = new Set(previous);
                    next.delete(index);
                    return next;
                });
                flashTimers.current.delete(index);
            }, 120)
        );
    }

    // Prune the pending flash timer for any pad that leaves the rendered list
    // so its deferred callback can't call setFlashingPads for a removed pad
    // (Finding #33). A stale entry left in flashingPads for a departed index is
    // harmless — it is only read for live indices in the render loop below.
    // Effect re-runs whenever the set of live indices changes; the unmount
    // cleanup clears any survivors.
    const liveCount = Math.min(pads.length, TOASTER_PAD_COUNT);
    useEffect(() => {
        for (const [index, timer] of flashTimers.current) {
            if (index >= liveCount) {
                clearTimeout(timer);
                flashTimers.current.delete(index);
            }
        }
    }, [liveCount]);

    useEffect(() => {
        const timers = flashTimers.current;
        return () => {
            for (const timer of timers.values()) {
                clearTimeout(timer);
            }
        };
    }, []);

    useEffect(() => {
        function handleWindowBlur(): void {
            releasePadHold(heldPadRef, releasePadRef.current);
        }

        window.addEventListener('blur', handleWindowBlur);
        return () => window.removeEventListener('blur', handleWindowBlur);
    }, []);

    function releaseMouse(index: number): void {
        const held = heldPadRef.current;
        if (held?.source === 'mouse' && held.index === index) {
            releasePadHold(heldPadRef, onReleasePad);
        }
    }

    return (
        <Grid cols={4} gap={1.5} className="@container flex-1">
            {pads.slice(0, TOASTER_PAD_COUNT).map((pad, index) => {
                const targetPad = pads[selectedIndex] ?? pads[0];
                const activeColor = sixteenLevelsTarget ? (targetPad?.color ?? pad.color) : pad.color;
                const isSelected = index === selectedIndex;
                const isFlashing = flashingPads.has(index);
                const baseGlow = isSelected
                    ? 'color-mix(in srgb, var(--pad-line) 33%, transparent)'
                    : 'color-mix(in srgb, var(--pad-line) 13%, transparent)';
                const effectivePadName = targetPadName ?? pad.name;
                const levelText = sixteenLevelsTarget ? getLevelText(sixteenLevelsTarget, index) : null;
                const ariaLabel = sixteenLevelsTarget
                    ? `Trigger level ${index + 1} (${levelText}) of ${effectivePadName}`
                    : `Trigger ${pad.name}`;

                return (
                    <Button
                        variant="bare"
                        size="bare"
                        key={pad.id}
                        type="button"
                        data-testid={`toaster-pad-${index}`}
                        className="pad-tint relative min-h-[clamp(64px,18cqw,96px)] min-w-0 items-stretch rounded-[16px] border whitespace-normal transition-all select-none"
                        aria-label={ariaLabel}
                        title={ariaLabel}
                        aria-pressed={sixteenLevelsTarget ? undefined : isSelected}
                        style={{
                            ...padColorStyle(activeColor),
                            background: isFlashing
                                ? 'linear-gradient(180deg, var(--pad-line), rgba(255,255,255,0.16))'
                                : 'linear-gradient(180deg, color-mix(in srgb, var(--pad-line) 15%, transparent), rgba(0,0,0,0.18))',
                            borderColor:
                                isSelected && !sixteenLevelsTarget
                                    ? 'color-mix(in srgb, var(--pad-line) 53%, transparent)'
                                    : 'color-mix(in srgb, var(--pad-line) 20%, transparent)',
                            boxShadow:
                                isSelected && !sixteenLevelsTarget
                                    ? `inset 0 1px 0 rgba(255,255,255,0.12), 0 0 22px ${baseGlow}`
                                    : 'inset 0 1px 0 rgba(255,255,255,0.08), 0 0 12px color-mix(in srgb, var(--pad-line) 7%, transparent)',
                            transform: isFlashing ? 'scale(0.97)' : 'scale(1)',
                        }}
                        onClick={(event) => {
                            const activation = event.detail > 0 ? mouseActivationRef : keyboardActivationRef;
                            if (activation.current === index) {
                                activation.current = null;
                                if (!sixteenLevelsTarget) {
                                    onSelectPad(index);
                                }
                                return;
                            }
                            if (sixteenLevelsTarget) {
                                onTriggerPad(index);
                                triggerFlash(index);
                            } else {
                                onSelectPad(index);
                            }
                        }}
                        onMouseDown={(event) => {
                            if (event.button === 0) {
                                // The click can arrive after blur or leave has already ended the hold.
                                mouseActivationRef.current = index;
                                heldPadRef.current = { source: 'mouse', index };
                                onTriggerPad(index);
                                triggerFlash(index);
                            }
                        }}
                        onMouseUp={(event) => {
                            if (event.button === 0) {
                                releaseMouse(index);
                            }
                        }}
                        onMouseLeave={() => releaseMouse(index)}
                        onKeyDown={(event) => {
                            // Enter/Space also selects via the button's native
                            // click; here we add the trigger + flash so keyboard
                            // users get the same activation as a mouse press.
                            if (event.key === 'Enter' || event.key === ' ') {
                                if (event.repeat) {
                                    return;
                                }
                                heldPadRef.current = { source: 'keyboard', index, key: event.key };
                                keyboardActivationRef.current = index;
                                onTriggerPad(index);
                                triggerFlash(index);
                            }
                        }}
                        onKeyUp={(event) => {
                            const held = heldPadRef.current;
                            if (held?.source === 'keyboard' && held.index === index && held.key === event.key) {
                                releasePadHold(heldPadRef, onReleasePad);
                            }
                        }}
                        onBlur={() => {
                            if (keyboardActivationRef.current === index) {
                                keyboardActivationRef.current = null;
                            }
                            const held = heldPadRef.current;
                            if (held?.source === 'keyboard' && held.index === index) {
                                releasePadHold(heldPadRef, onReleasePad);
                            }
                        }}
                    >
                        <div className="absolute inset-[1px] rounded-[14px] bg-black/30" />
                        <Stack justify="between" className="relative z-10 min-w-0 flex-1 px-2 py-2 text-left">
                            <Row align="start" justify="between" gap={1}>
                                {sixteenLevelsTarget && levelText ? (
                                    <Stack gap={0.5} className="min-w-0 flex-1">
                                        <span
                                            className="min-w-0 flex-1 wrap-anywhere text-[11px] font-semibold leading-tight"
                                            style={{
                                                color: isFlashing
                                                    ? '#fff'
                                                    : 'color-mix(in srgb, var(--pad-line) 93%, transparent)',
                                            }}
                                        >
                                            {levelText}
                                        </span>
                                        <span className="wrap-anywhere text-caption leading-tight text-white/60">
                                            {effectivePadName}
                                        </span>
                                    </Stack>
                                ) : (
                                    <span
                                        className="min-w-0 flex-1 wrap-anywhere text-[11px] font-semibold leading-tight"
                                        style={{
                                            color: isFlashing
                                                ? '#fff'
                                                : 'color-mix(in srgb, var(--pad-line) 93%, transparent)',
                                        }}
                                    >
                                        {pad.name}
                                    </span>
                                )}
                                {!sixteenLevelsTarget && pad.chokeGroup > 0 ? (
                                    <span
                                        className="shrink-0 rounded-full border px-1 py-0.5 text-[8px] font-medium text-white/60"
                                        style={{ borderColor: 'color-mix(in srgb, var(--pad-line) 33%, transparent)' }}
                                    >
                                        C{pad.chokeGroup}
                                    </span>
                                ) : null}
                            </Row>

                            <Stack gap={1} className="min-w-0">
                                {!sixteenLevelsTarget && pad.muted ? (
                                    <span className="self-start rounded bg-black/75 px-1 text-[8px] font-semibold uppercase text-white/80">
                                        Mute
                                    </span>
                                ) : null}
                                <Row
                                    justify="between"
                                    gap={1}
                                    className="text-[8px] uppercase tracking-wide text-white/55"
                                >
                                    <span
                                        className="min-w-0 flex-1 truncate"
                                        title={
                                            sixteenLevelsTarget
                                                ? (targetPad?.engineType ?? pad.engineType)
                                                : pad.engineType
                                        }
                                    >
                                        {(sixteenLevelsTarget
                                            ? (targetPad?.engineType ?? pad.engineType)
                                            : pad.engineType
                                        )
                                            .replace(/^(kick|snare|hihat|modal)-/, '')
                                            .slice(0, 8)}
                                    </span>
                                    <span className="shrink-0">
                                        {Math.round(
                                            (sixteenLevelsTarget ? (targetPad?.volume ?? pad.volume) : pad.volume) * 100
                                        )}
                                        %
                                    </span>
                                </Row>
                                <div className="h-1.5 rounded-full bg-white/8">
                                    <div
                                        className="h-full rounded-full"
                                        style={{
                                            width: sixteenLevelsTarget
                                                ? `${Math.round(((index + 1) / TOASTER_PAD_COUNT) * 100)}%`
                                                : `${Math.round(pad.volume * 100)}%`,
                                            backgroundColor: 'var(--pad-line)',
                                            opacity: isFlashing ? 1 : 0.85,
                                        }}
                                    />
                                </div>
                            </Stack>
                        </Stack>
                    </Button>
                );
            })}
        </Grid>
    );
};
