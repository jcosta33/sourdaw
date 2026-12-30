import { type ReactElement, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react';

import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { useStore } from '#/infra/store/useStore';
import { OFFERED_MODULATOR_KINDS } from '#/modules/Automation/presentations/views';
import { cn } from '#/utils/Styles/cn';
import { LIFTED_SURFACE_CLASS_NAME } from '#/utils/UI/liftedSurface';

import { defaultOnboardingState, onboardingStore } from '../../stores/onboardingStore';
import { advanceOnboardingStep } from '../../useCases/advanceOnboardingStep';
import { dismissOnboardingTour } from '../../useCases/dismissOnboardingTour';
import { regressOnboardingStep } from '../../useCases/regressOnboardingStep';

const modulatorKindNames = new Intl.ListFormat('en', { style: 'long', type: 'conjunction' }).format(
    OFFERED_MODULATOR_KINDS.map(({ label }) => label)
);

type OnboardingAnchor =
    | 'transport-play'
    | 'track-list'
    | 'empty-arrange'
    | 'timeline'
    | 'view-menu'
    | 'inspector'
    | 'inspector-button'
    | 'mixer-button'
    | 'add-track'
    | 'loop-station-tab'
    | 'setlist-tab'
    | 'modulation-tab'
    | 'command-field';

type OnboardingTarget = {
    anchor: OnboardingAnchor;
    /** Replaces the step's text where that would be untrue of this target. */
    description?: string;
};

type OnboardingStep = {
    /** In order of preference: the step points at the first one on screen. */
    targets: readonly OnboardingTarget[];
    title: string;
    description: string;
};

const TOUR_STEPS: OnboardingStep[] = [
    {
        targets: [{ anchor: 'transport-play' }],
        title: 'Transport',
        description:
            'This is the transport. Press space to play/pause. Tracks with recorded or imported material play back from here.',
    },
    {
        targets: [
            { anchor: 'track-list' },
            {
                anchor: 'empty-arrange',
                description:
                    'Tracks live here. Add your first one with Audio or MIDI, or drop audio/MIDI files here. After that, the + button in the track list adds more.',
            },
            {
                anchor: 'view-menu',
                description:
                    'Tracks live in the track list, which is hidden. Show it from the View menu, add more via its + button, or drag audio/MIDI files directly onto the timeline.',
            },
        ],
        title: 'Track list',
        description:
            'Tracks live here. Add more via the + button, or drag audio/MIDI files directly onto the timeline.',
    },
    {
        targets: [
            { anchor: 'inspector' },
            {
                anchor: 'inspector-button',
                description:
                    'Open the inspector, then click any track. Tweak gain, pan, sends, devices, and automation modes from there.',
            },
        ],
        title: 'Inspector',
        description:
            'Click any track to open the inspector. Tweak gain, pan, sends, devices, and automation modes from here.',
    },
    {
        targets: [{ anchor: 'mixer-button' }],
        title: 'Mixer',
        description:
            'The mixer shows every track strip with faders and meters; the ⋯ menu beside the dock tabs shows their inserts, sends, inputs and outputs. Use VCA groups to control related tracks together.',
    },
    {
        // A project with no layers has no strip to point at; the "Add track" menu makes the first one.
        targets: [{ anchor: 'add-track' }, { anchor: 'empty-arrange' }, { anchor: 'view-menu' }],
        title: 'Adjustment Layers',
        description:
            'Non-destructive effect regions that span multiple tracks. Drop an EQ, compressor, or reverb that affects everything below it — perfect for bus-style processing without rewiring routing.',
    },
    {
        targets: [{ anchor: 'loop-station-tab' }, { anchor: 'mixer-button' }],
        title: 'Loop Station',
        description:
            'Ableton-style clip slots — record loops into slots and fire them live with the QWERTY grid. Great for building up ideas without committing to a timeline position.',
    },
    {
        targets: [{ anchor: 'setlist-tab' }, { anchor: 'mixer-button' }],
        title: 'Setlist',
        description:
            'Performance cue list — drag to reorder, auto-advance for live sets. Build a sequence of sections, intros, and songs you can trigger seamlessly on stage.',
    },
    {
        targets: [{ anchor: 'modulation-tab' }, { anchor: 'mixer-button' }],
        title: 'Modulation Matrix',
        description: `Add ${modulatorKindNames} modulators, then route them to any device parameter. Assign once, automate forever — modulation travels with the source.`,
    },
    {
        targets: [{ anchor: 'timeline' }, { anchor: 'empty-arrange' }],
        title: 'AI Generation',
        description:
            'Once you have a track, right-click empty space on the timeline to generate a drum pattern, chord progression, or melody, or right-click a MIDI clip for a bassline that follows it. Great for breaking writer’s block or laying down a starting point.',
    },
    {
        targets: [{ anchor: 'command-field' }],
        title: 'Command palette',
        description:
            'Press ⌘K (or Ctrl+K on Windows) anywhere to search commands and jump to any action. Press ? for all keyboard shortcuts.',
    },
];

const CARD_GAP = 10;
const WINDOW_EDGE = 16;
const SPOTLIGHT_PADDING = 6;
const SPOTLIGHT_RADIUS = 6;

type Size = {
    width: number;
    height: number;
};

type Rect = Size & {
    top: number;
    left: number;
};

type FoundTarget = {
    target: OnboardingTarget;
    rect: Rect;
};

const isOnScreen = (rect: DOMRect): boolean =>
    rect.width > 0 &&
    rect.height > 0 &&
    rect.right > 0 &&
    rect.bottom > 0 &&
    rect.left < window.innerWidth &&
    rect.top < window.innerHeight;

// An element can stand for several anchors, so its attribute is a space-separated list.
const getAnchorRect = (anchor: OnboardingAnchor): Rect | null => {
    const rect = Array.from(document.querySelectorAll<HTMLElement>(`[data-onboarding~="${anchor}"]`))
        .map((element) => element.getBoundingClientRect())
        .find(isOnScreen);
    if (rect === undefined) {
        return null;
    }
    return {
        top: rect.top,
        left: rect.left,
        width: rect.width,
        height: rect.height,
    };
};

const findTarget = (targets: readonly OnboardingTarget[]): FoundTarget | null => {
    for (const target of targets) {
        const rect = getAnchorRect(target.anchor);
        if (rect !== null) {
            return { target, rect };
        }
    }
    return null;
};

const getSpotlight = (anchorRect: Rect | null): Rect | null => {
    if (anchorRect === null) {
        return null;
    }
    return {
        top: anchorRect.top - SPOTLIGHT_PADDING,
        left: anchorRect.left - SPOTLIGHT_PADDING,
        width: anchorRect.width + SPOTLIGHT_PADDING * 2,
        height: anchorRect.height + SPOTLIGHT_PADDING * 2,
    };
};

const keepInWindow = (start: number, size: number, windowSize: number): number =>
    Math.max(WINDOW_EDGE, Math.min(start, windowSize - size - WINDOW_EDGE));

/** Below the spotlight, above it where there is no room, and in the middle of the window without one. */
const placeTourCard = (spotlight: Rect | null, card: Size, viewport: Size): { top: number; left: number } => {
    if (spotlight === null) {
        return {
            top: keepInWindow((viewport.height - card.height) / 2, card.height, viewport.height),
            left: keepInWindow((viewport.width - card.width) / 2, card.width, viewport.width),
        };
    }
    const below = spotlight.top + spotlight.height + CARD_GAP;
    const above = spotlight.top - CARD_GAP - card.height;
    const fitsBelow = below + card.height <= viewport.height - WINDOW_EDGE;
    const top = fitsBelow ? below : above;
    const left = spotlight.left + spotlight.width / 2 - card.width / 2;
    return {
        top: keepInWindow(top, card.height, viewport.height),
        left: keepInWindow(left, card.width, viewport.width),
    };
};

/** Dims the window, leaving the spotlight clear and ringed. */
const TourDim = ({ spotlight, viewport }: { spotlight: Rect | null; viewport: Size }): ReactElement => {
    if (spotlight === null) {
        return <div className="absolute inset-0 bg-dim" aria-hidden="true" />;
    }
    return (
        <svg
            className="pointer-events-none absolute inset-0 h-full w-full"
            width={viewport.width}
            height={viewport.height}
            aria-hidden="true"
        >
            <defs>
                <mask id="onboarding-spotlight-mask">
                    <rect x="0" y="0" width={viewport.width} height={viewport.height} fill="white" />
                    <rect
                        x={spotlight.left}
                        y={spotlight.top}
                        width={spotlight.width}
                        height={spotlight.height}
                        rx={SPOTLIGHT_RADIUS}
                        ry={SPOTLIGHT_RADIUS}
                        fill="black"
                    />
                </mask>
            </defs>
            <rect
                x="0"
                y="0"
                width={viewport.width}
                height={viewport.height}
                className="fill-dim"
                mask="url(#onboarding-spotlight-mask)"
            />
            {/* Half a pixel in, so the 1px line lands on whole pixels. */}
            <rect
                data-testid="onboarding-spotlight-ring"
                x={spotlight.left + 0.5}
                y={spotlight.top + 0.5}
                width={spotlight.width - 1}
                height={spotlight.height - 1}
                rx={SPOTLIGHT_RADIUS - 0.5}
                ry={SPOTLIGHT_RADIUS - 0.5}
                className="fill-none stroke-border-focus"
                strokeWidth="1"
            />
        </svg>
    );
};

type TourCardProps = {
    spotlight: Rect | null;
    viewport: Size;
    children: ReactNode;
};

const TourCard = ({ spotlight, viewport, children }: TourCardProps): ReactElement => {
    const cardRef = useRef<HTMLDivElement>(null);
    const [size, setSize] = useState<Size>({ width: 0, height: 0 });

    // The step's text and the window decide the card's size, so a change to either is measured before it is painted.
    useLayoutEffect(() => {
        if (cardRef.current === null) {
            return;
        }
        const { width, height } = cardRef.current.getBoundingClientRect();
        if (width !== size.width || height !== size.height) {
            setSize({ width, height });
        }
    }, [children, viewport, size.width, size.height]);

    return (
        <div
            ref={cardRef}
            data-testid="onboarding-tour-card"
            className={cn(
                'absolute w-80 max-w-[calc(100vw-2rem)] max-h-[calc(100vh-2rem)] overflow-y-auto px-4 pt-3.5 pb-3',
                LIFTED_SURFACE_CLASS_NAME
            )}
            style={placeTourCard(spotlight, size, viewport)}
        >
            {children}
        </div>
    );
};

export const OnboardingTour = (): ReactElement | null => {
    const state = useStore(onboardingStore, defaultOnboardingState);
    const dialogRef = useRef<HTMLDivElement>(null);
    const returnFocusRef = useRef<HTMLElement | null>(null);
    const [viewport, setViewport] = useState<{ width: number; height: number }>(() => ({
        width: typeof window === 'undefined' ? 0 : window.innerWidth,
        height: typeof window === 'undefined' ? 0 : window.innerHeight,
    }));
    const [found, setFound] = useState<FoundTarget | null>(null);

    const stepIndex = Math.max(0, Math.min(state.stepIndex, TOUR_STEPS.length - 1));
    const step = TOUR_STEPS[stepIndex]!;
    const isLastStep = stepIndex >= TOUR_STEPS.length - 1;

    useEffect(() => {
        if (!state.active) {
            return undefined;
        }

        if (document.activeElement instanceof HTMLElement) {
            returnFocusRef.current = document.activeElement;
        }

        dialogRef.current?.focus();

        return () => {
            returnFocusRef.current?.focus();
            returnFocusRef.current = null;
        };
    }, [state.active]);

    useEffect(() => {
        if (!state.active) {
            return undefined;
        }

        const measure = (): void => {
            setViewport({ width: window.innerWidth, height: window.innerHeight });
            setFound(findTarget(step.targets));
        };

        measure();
        const frameId = window.requestAnimationFrame(measure);
        window.addEventListener('resize', measure);
        window.addEventListener('scroll', measure, true);
        return () => {
            window.cancelAnimationFrame(frameId);
            window.removeEventListener('resize', measure);
            window.removeEventListener('scroll', measure, true);
        };
    }, [state.active, step.targets]);

    useEffect(() => {
        if (!state.active) {
            return undefined;
        }
        const onKeyDown = (event: KeyboardEvent): void => {
            if (event.key === 'Tab') {
                const dialog = dialogRef.current;
                if (!dialog) {
                    return;
                }
                const focusables = Array.from(
                    dialog.querySelectorAll<HTMLElement>('button:not([disabled]), [tabindex]:not([tabindex="-1"])')
                ).filter(
                    (element) =>
                        !element.hasAttribute('disabled') &&
                        !('disabled' in element && (element as HTMLButtonElement).disabled)
                );

                if (focusables.length === 0) {
                    event.preventDefault();
                    dialog.focus();
                    return;
                }

                event.preventDefault();
                const active = document.activeElement;
                const currentIndex = active instanceof HTMLElement ? focusables.indexOf(active) : -1;
                if (currentIndex === -1) {
                    if (event.shiftKey) {
                        focusables[focusables.length - 1]?.focus();
                    } else {
                        focusables[0]?.focus();
                    }
                    return;
                }

                const nextIndex = event.shiftKey
                    ? (currentIndex - 1 + focusables.length) % focusables.length
                    : (currentIndex + 1) % focusables.length;
                focusables[nextIndex]?.focus();
                return;
            }
            if (event.key === 'Escape') {
                event.preventDefault();
                dismissOnboardingTour();
                return;
            }
            if (event.key === 'ArrowRight') {
                event.preventDefault();
                advanceOnboardingStep({ totalSteps: TOUR_STEPS.length });
                return;
            }
            if (event.key === 'ArrowLeft') {
                event.preventDefault();
                regressOnboardingStep();
            }
        };
        window.addEventListener('keydown', onKeyDown);
        return () => window.removeEventListener('keydown', onKeyDown);
    }, [state.active]);

    if (!state.active) {
        return null;
    }

    // What was found for the step before this one must not lend this step its text.
    const target = step.targets.find((candidate) => candidate === found?.target);
    const spotlight = getSpotlight(found?.rect ?? null);
    const nextLabel = isLastStep ? 'Finish' : 'Next';

    return (
        <div
            ref={dialogRef}
            tabIndex={-1}
            role="dialog"
            aria-modal="true"
            aria-label="Onboarding tour"
            className="fixed inset-0 z-[10000] outline-none"
            style={{ pointerEvents: 'auto' }}
        >
            <TourDim spotlight={spotlight} viewport={viewport} />

            <TourCard spotlight={spotlight} viewport={viewport}>
                <Row justify="between">
                    <p className="text-[11px] leading-[15px] text-text-tertiary">
                        Step {stepIndex + 1} of {TOUR_STEPS.length}
                    </p>
                    <Button
                        variant="bare"
                        type="button"
                        onClick={dismissOnboardingTour}
                        className="-mr-3.5 text-text-tertiary hover:text-text-primary"
                    >
                        Skip tour
                    </Button>
                </Row>
                <h2 className="mt-2 text-base leading-[22px] text-text-primary">{step.title}</h2>
                <p aria-live="polite" className="mt-1.5 text-[13px] leading-[19px] text-pretty text-text-secondary">
                    {target?.description ?? step.description}
                </p>
                <Row gap={2} justify="between" className="mt-4">
                    <Button
                        variant="ghost"
                        type="button"
                        onClick={regressOnboardingStep}
                        disabled={stepIndex === 0}
                        className="-ml-3.5"
                    >
                        Back
                    </Button>
                    <Button
                        type="button"
                        onClick={() => {
                            if (isLastStep) {
                                dismissOnboardingTour();
                                return;
                            }
                            advanceOnboardingStep({ totalSteps: TOUR_STEPS.length });
                        }}
                    >
                        {nextLabel}
                    </Button>
                </Row>
            </TourCard>
        </div>
    );
};
