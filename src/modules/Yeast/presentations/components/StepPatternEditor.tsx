/**
 * StepPatternEditor — per-step arp pattern grid.
 *
 * Displays a grid of steps with controls for:
 * - active on/off (click to toggle)
 * - velocity (vertical bar height)
 * - gate (bar width within cell)
 * - octave offset (color/badge)
 * - probability (opacity)
 * - ratchet (subdivisions shown inside cell)
 * - step type and note selector (cycled from the badges below/above the bar)
 *
 * Every field the pattern codec carries is reachable here. A field the codec
 * persists but no gesture can set is dead weight in the document.
 */
import { useRef, type ReactElement } from 'react';

import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';

import { type ArpStep, type NoteSelector, type StepType } from '../../models/ArpPattern';

type StepSource = {
    /** Set when the change came from a velocity paint stroke, so the
     *  dispatcher can coalesce it into the stroke's undo group (#2111).
     *  Discrete edits (toggle, cycles) pass no source. */
    stroke: boolean;
};

type Props = {
    steps: ArpStep[];
    currentStep: number;
    onStepChange: (index: number, step: ArpStep, source?: StepSource) => void;
    onLengthChange: (length: number) => void;
    /** Bracket a velocity paint stroke, so the dispatcher can coalesce every
     *  cell the stroke crosses into one undo group (#2111). `onStrokeStart`
     *  fires before the first cell's `onStepChange`; `onStrokeEnd` after the
     *  last. */
    onStrokeStart?: () => void;
    onStrokeEnd?: () => void;
};

const STEP_WIDTH = 36;
const STEP_HEIGHT = 60;

/** Whether this runtime is macOS, where Ctrl+left-click opens a context menu. */
function isMacPlatform(): boolean {
    return typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform || '');
}

function isPrimaryPaintPress(event: React.PointerEvent<HTMLDivElement>): boolean {
    return event.button === 0 && !(event.ctrlKey && isMacPlatform());
}

/** Cycle order and readout for the step type. `random` re-picks from the pool every pass. */
const STEP_TYPE_CYCLE: readonly { type: StepType; glyph: string; label: string }[] = [
    { type: 'note', glyph: '♪', label: 'Note' },
    { type: 'rest', glyph: '·', label: 'Rest' },
    { type: 'tie', glyph: '~', label: 'Tie' },
    { type: 'chord', glyph: '≡', label: 'Chord' },
    { type: 'random', glyph: '?', label: 'Random' },
];

/** Cycle order and readout for which note of the held chord the step takes. */
const NOTE_SELECTOR_CYCLE: readonly { selector: NoteSelector; glyph: string; label: string }[] = [
    { selector: { type: 'next' }, glyph: '→', label: 'Next' },
    { selector: { type: 'previous' }, glyph: '←', label: 'Previous' },
    { selector: { type: 'lowest' }, glyph: '⌄', label: 'Lowest' },
    { selector: { type: 'highest' }, glyph: '⌃', label: 'Highest' },
    { selector: { type: 'random' }, glyph: '✳', label: 'Random' },
];

export const StepPatternEditor = ({
    steps,
    currentStep,
    onStepChange,
    onLengthChange,
    onStrokeStart,
    onStrokeEnd,
}: Props): ReactElement => {
    // The stroke-active token the velocity paint gesture lacked: pressed on
    // pointer-down, lifted on release or on leaving the grid, so every cell a
    // stroke crosses dispatches once but coalesces into one undo group, while
    // a bare click stays its own single-cell edit.
    const strokeActiveRef = useRef(false);

    const beginStroke = () => {
        strokeActiveRef.current = true;
        onStrokeStart?.();
    };

    const endStroke = () => {
        if (!strokeActiveRef.current) {
            return;
        }
        strokeActiveRef.current = false;
        onStrokeEnd?.();
    };

    const toggleStep = (index: number) => {
        const step = steps[index]!;
        onStepChange(index, { ...step, active: !step.active });
    };

    const paintVelocity = (index: number, event: React.PointerEvent<HTMLDivElement>) => {
        const rect = event.currentTarget.getBoundingClientRect();
        // A collapsed cell (hidden deck, zero-height layout pass) would divide
        // by zero and carry NaN into the stored pattern.
        if (rect.height <= 0) {
            return;
        }
        const y = 1 - (event.clientY - rect.top) / rect.height;
        const vel = Math.max(1, Math.min(127, Math.round(y * 127)));
        onStepChange(index, { ...steps[index]!, velocity: vel, velocityOverride: true }, { stroke: true });
    };

    const cycleOctave = (index: number) => {
        const step = steps[index]!;
        const next = step.octaveOffset >= 2 ? -2 : step.octaveOffset + 1;
        onStepChange(index, { ...step, octaveOffset: next });
    };

    const cycleStepType = (index: number) => {
        const step = steps[index]!;
        const current = STEP_TYPE_CYCLE.findIndex((entry) => entry.type === step.stepType);
        const next = STEP_TYPE_CYCLE[(current + 1) % STEP_TYPE_CYCLE.length]!;
        onStepChange(index, { ...step, stepType: next.type });
    };

    const cycleNoteSelector = (index: number) => {
        const step = steps[index]!;
        const current = NOTE_SELECTOR_CYCLE.findIndex((entry) => entry.selector.type === step.noteSelector.type);
        const next = NOTE_SELECTOR_CYCLE[(current + 1) % NOTE_SELECTOR_CYCLE.length]!;
        onStepChange(index, { ...step, noteSelector: next.selector });
    };

    return (
        <Stack gap={1} onPointerUp={endStroke} onPointerCancel={endStroke} onPointerLeave={endStroke}>
            {/* Step grid */}
            <Row align="stretch" className="gap-1 overflow-x-auto pb-1">
                {steps.map((step, index) => {
                    const isPlaying = index === currentStep;
                    const velNorm = step.velocity / 127;
                    const probOpacity = step.probability;
                    const stepFillClass = () => {
                        if (!step.active) {
                            return 'bg-muted-foreground/10';
                        }
                        if (step.stepType === 'rest') {
                            return 'bg-muted-foreground/20';
                        }
                        if (step.stepType === 'tie') {
                            return 'bg-[var(--color-accent-cyan)]/50';
                        }
                        return 'bg-[var(--color-accent-peach)]';
                    };
                    const octaveBadge = () => {
                        if (step.octaveOffset !== 0) {
                            const octaveLabel =
                                step.octaveOffset > 0 ? `+${step.octaveOffset}` : `${step.octaveOffset}`;
                            return (
                                <Button
                                    variant="bare"
                                    size="bare"
                                    type="button"
                                    aria-label={`Step ${index + 1} octave ${octaveLabel}`}
                                    className="absolute bottom-0.5 left-0.5 text-[5px] font-bold leading-none"
                                    style={{
                                        color:
                                            step.octaveOffset > 0
                                                ? 'var(--color-accent-cyan)'
                                                : 'var(--color-accent-lavender)',
                                    }}
                                    onClick={() => cycleOctave(index)}
                                >
                                    {octaveLabel}
                                </Button>
                            );
                        } else {
                            return null;
                        }
                    };

                    const stepTypeEntry =
                        STEP_TYPE_CYCLE.find((entry) => entry.type === step.stepType) ?? STEP_TYPE_CYCLE[0]!;
                    const selectorEntry =
                        NOTE_SELECTOR_CYCLE.find((entry) => entry.selector.type === step.noteSelector.type) ??
                        NOTE_SELECTOR_CYCLE[0]!;

                    return (
                        <div
                            key={index}
                            className={`flex flex-col items-center gap-0.5 select-none ${isPlaying ? 'daw-forced-on ring-1 ring-[var(--color-accent-peach)] rounded-sm' : ''}`}
                            style={{ width: STEP_WIDTH }}
                        >
                            {/* Which note of the held chord this step takes. */}
                            <Button
                                variant="bare"
                                size="bare"
                                type="button"
                                aria-label={`Step ${index + 1} note selector`}
                                title={`Note selector: ${selectorEntry.label}`}
                                className="flex min-h-6 w-full items-center justify-center rounded-sm border border-border/30 bg-surface-base/50 font-medium leading-none text-muted-foreground hover:border-border/60 hover:text-foreground cursor-pointer"
                                onClick={() => cycleNoteSelector(index)}
                            >
                                <span className="text-nano leading-none">{selectorEntry.glyph}</span>
                            </Button>
                            {/* Velocity bar. Pressing starts a paint stroke;
                                dragging across cells repaints each one it
                                crosses; the keyboard has no height, so
                                Enter/Space performs the same on/off toggle
                                the right-click gesture does. The octave
                                badge is the cell's sibling, so pressing it
                                never starts a stroke. */}
                            <div className="relative">
                                <div
                                    role="button"
                                    tabIndex={0}
                                    aria-label={`Step ${index + 1}`}
                                    aria-pressed={step.active}
                                    className="relative bg-surface-inset rounded-sm overflow-hidden"
                                    style={{
                                        width: STEP_WIDTH - 4,
                                        height: STEP_HEIGHT,
                                        opacity: step.active ? probOpacity : 0.2,
                                    }}
                                    onPointerDown={(event) => {
                                        if (!isPrimaryPaintPress(event)) {
                                            return;
                                        }
                                        beginStroke();
                                        paintVelocity(index, event);
                                    }}
                                    onPointerEnter={(event) => {
                                        if (!strokeActiveRef.current) {
                                            return;
                                        }
                                        paintVelocity(index, event);
                                    }}
                                    onKeyDown={(event) => {
                                        if (event.key !== 'Enter' && event.key !== ' ') {
                                            return;
                                        }
                                        event.preventDefault();
                                        toggleStep(index);
                                    }}
                                    onContextMenu={(event) => {
                                        event.preventDefault();
                                        endStroke();
                                        toggleStep(index);
                                    }}
                                >
                                    {/* Fill */}
                                    <div
                                        className={`absolute bottom-0 left-0 right-0 rounded-sm transition-all ${stepFillClass()}`}
                                        style={{
                                            height: `${velNorm * 100}%`,
                                            width: `${Math.min(100, step.gateMul * 100)}%`,
                                        }}
                                    />

                                    {/* Ratchet indicator */}
                                    {step.ratchet > 1 ? (
                                        <div className="absolute top-0.5 right-0.5 text-[5px] font-bold text-[var(--color-accent-peach)]">
                                            ×{step.ratchet}
                                        </div>
                                    ) : null}
                                </div>
                                {octaveBadge()}
                            </div>
                            {/* Step number doubles as the step-type cycle. */}
                            <Button
                                variant="bare"
                                size="bare"
                                type="button"
                                aria-label={`Step ${index + 1} type`}
                                title={`Step type: ${stepTypeEntry.label}`}
                                className={`flex min-h-6 w-full items-center justify-center gap-0.5 rounded-sm border border-border/30 bg-surface-base/50 font-medium leading-none cursor-pointer hover:border-border/60 hover:text-foreground ${isPlaying ? 'text-[var(--color-accent-peach)]' : 'text-muted-foreground'}`}
                                onClick={() => cycleStepType(index)}
                            >
                                <span className="text-nano tabular-nums leading-none">{index + 1}</span>
                                <span className="text-nano leading-none">{stepTypeEntry.glyph}</span>
                            </Button>
                        </div>
                    );
                })}

                {/* Add step button */}
                <Button
                    variant="bare"
                    size="bare"
                    type="button"
                    className="flex items-center justify-center text-micro text-muted-foreground/40 hover:text-muted-foreground border border-dashed border-border/20 rounded cursor-pointer"
                    style={{ width: STEP_WIDTH, height: STEP_HEIGHT }}
                    onClick={() => onLengthChange(steps.length + 1)}
                >
                    +
                </Button>
            </Row>
            {/* Length control */}
            <Row gap={2} className="px-1">
                <span className="text-nano text-muted-foreground">Steps: {steps.length}</span>
                <Button
                    variant="bare"
                    size="bare"
                    type="button"
                    className="text-nano text-muted-foreground hover:text-foreground cursor-pointer"
                    onClick={() => onLengthChange(Math.max(1, steps.length - 1))}
                >
                    −
                </Button>
                <Button
                    variant="bare"
                    size="bare"
                    type="button"
                    className="text-nano text-muted-foreground hover:text-foreground cursor-pointer"
                    onClick={() => onLengthChange(steps.length + 1)}
                >
                    +
                </Button>
                {[4, 8, 16, 32].map((len) => (
                    <Button
                        variant="bare"
                        size="bare"
                        key={len}
                        type="button"
                        className={`text-nano px-1 rounded cursor-pointer ${steps.length === len ? 'text-[var(--color-accent-peach)]' : 'text-muted-foreground/50 hover:text-muted-foreground'}`}
                        onClick={() => onLengthChange(len)}
                    >
                        {len}
                    </Button>
                ))}
            </Row>
        </Stack>
    );
};
