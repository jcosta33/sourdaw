import { type ReactElement, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react';

import { getDawTabStripShownBounds } from '#/components/daw/DawTabStrip';
import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { useModalSurface } from '#/components/ui/useModalSurface';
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
    | 'layer-strip'
    | 'timeline'
    | 'view-menu'
    | 'view-menu-keys'
    | 'inspector'
    | 'inspector-button'
    | 'mixer-button'
    | 'add-track'
    | 'dock-tabs'
    | 'mixer-tab'
    | 'loop-station-tab'
    | 'setlist-tab'
    | 'modulation-tab'
    | 'command-field';

type OnboardingTarget = {
    anchor: OnboardingAnchor;
    /** The target is offered only while this one is on screen too. */
    whileShown?: OnboardingAnchor;
    /** Replaces the step's text where that would be untrue of this target. */
    description?: string;
};

type OnboardingStep = {
    /** In order of preference: the step points at the first one on screen. */
    targets: readonly OnboardingTarget[];
    title: string;
    description: string;
};

/**
 * A dock tab is on screen only while the dock is open and its strip shows that tab. Otherwise the words give the way
 * there: along the open dock's tabs, or by the Mixer key, which opens a closed dock and would close an open one.
 */
const getDockTabTargets = (tab: OnboardingAnchor, tabName: string, feature: string): OnboardingTarget[] => [
    { anchor: tab },
    {
        anchor: 'dock-tabs',
        description: `Scroll these dock tabs with their arrows to reach ${tabName}, then press it. ${feature}`,
    },
    {
        anchor: 'mixer-button',
        whileShown: 'view-menu-keys',
        description: `Choose Mixer in the View menu to open the dock, then pick its ${tabName} tab. ${feature}`,
    },
    {
        anchor: 'mixer-button',
        description: `Press Mixer in the top bar to open the dock, then pick its ${tabName} tab. ${feature}`,
    },
];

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
            {
                anchor: 'inspector',
                // The first-track card stands only while there is no track to click.
                whileShown: 'empty-arrange',
                description:
                    'Once you have a track, click it to see it here. Tweak gain, pan, sends, devices, and automation modes from here.',
            },
            { anchor: 'inspector' },
            {
                anchor: 'inspector-button',
                whileShown: 'view-menu-keys',
                description:
                    'Choose Inspector in the View menu to open it; it shows the track you click. Tweak gain, pan, sends, devices, and automation modes there.',
            },
            {
                anchor: 'inspector-button',
                whileShown: 'empty-arrange',
                description:
                    'Press Inspector in the top bar to open it, then click a track once you have one. Tweak gain, pan, sends, devices, and automation modes there.',
            },
            {
                anchor: 'inspector-button',
                description:
                    'Press Inspector in the top bar to open it, then click any track. Tweak gain, pan, sends, devices, and automation modes there.',
            },
        ],
        title: 'Inspector',
        description:
            'Click any track to open the inspector. Tweak gain, pan, sends, devices, and automation modes from here.',
    },
    {
        targets: getDockTabTargets('mixer-tab', 'Mixer', 'It shows every track strip with faders and meters.'),
        title: 'Mixer',
        description:
            'The mixer shows every track strip with faders and meters; the ⋯ menu beside the dock tabs shows their inserts, sends, inputs and outputs. Use VCA groups to control related tracks together.',
    },
    {
        // The "Add track" menu makes a layer; the strip shows the layers where that menu is out of sight.
        targets: [
            {
                anchor: 'add-track',
                description:
                    'Non-destructive effect regions that span multiple tracks. Add one with “Add track” (+): an EQ, compressor, or reverb that affects everything below it.',
            },
            {
                anchor: 'empty-arrange',
                // Short, so the card still fits beside this target in a small window.
                description:
                    'Non-destructive effect regions that span tracks. Add a first track here; one EQ or reverb can then shape everything below it.',
            },
            {
                anchor: 'layer-strip',
                description:
                    'Your adjustment layers show in this strip. Each is a non-destructive effect region that shapes everything below it.',
            },
            {
                anchor: 'view-menu',
                description:
                    'Non-destructive effect regions that span tracks. Show the track list from the View menu, then use “Add track” there to make a layer.',
            },
        ],
        title: 'Adjustment Layers',
        description:
            'Non-destructive effect regions that span multiple tracks. Drop an EQ, compressor, or reverb that affects everything below it — perfect for bus-style processing without rewiring routing.',
    },
    {
        targets: getDockTabTargets(
            'loop-station-tab',
            'Loop Station',
            'Record loops into clip slots and fire them live with the QWERTY grid.'
        ),
        title: 'Loop Station',
        description:
            'Ableton-style clip slots — record loops into slots and fire them live with the QWERTY grid. Great for building up ideas without committing to a timeline position.',
    },
    {
        targets: getDockTabTargets(
            'setlist-tab',
            'Setlist',
            'A cue list of sections and songs to reorder and trigger on stage.'
        ),
        title: 'Setlist',
        description:
            'Performance cue list — drag to reorder, auto-advance for live sets. Build a sequence of sections, intros, and songs you can trigger seamlessly on stage.',
    },
    {
        targets: getDockTabTargets(
            'modulation-tab',
            'Modulation',
            `Route ${modulatorKindNames} modulators to any device parameter.`
        ),
        title: 'Modulation Matrix',
        description: `Add ${modulatorKindNames} modulators, then route them to any device parameter. Assign once, automate forever — modulation travels with the source.`,
    },
    {
        targets: [
            { anchor: 'timeline' },
            {
                anchor: 'empty-arrange',
                // Short, so the card still fits beside this target in a small window.
                description:
                    'Add a first track here. Then right-click empty timeline space to generate drums, chords or a melody, or a MIDI clip for a bassline.',
            },
        ],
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

/** A tab scrolled out of its strip, or under one of its arrows, still has a box where the strip does not show it. */
const isInsideItsTabStrip = (element: Element): boolean => {
    const strip = element.closest('[role="tablist"]');
    if (strip === null) {
        return true;
    }
    const rect = element.getBoundingClientRect();
    const bounds = getDawTabStripShownBounds(strip);
    const centreX = rect.left + rect.width / 2;
    const centreY = rect.top + rect.height / 2;
    return centreX >= bounds.left && centreX <= bounds.right && centreY >= bounds.top && centreY <= bounds.bottom;
};

// An element can stand for several anchors, so its attribute is a space-separated list.
const getAnchorRect = (anchor: OnboardingAnchor): Rect | null => {
    const rect = Array.from(document.querySelectorAll<HTMLElement>(`[data-onboarding~="${anchor}"]`))
        .filter(isInsideItsTabStrip)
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

const isOffered = ({ whileShown }: OnboardingTarget): boolean =>
    whileShown === undefined || getAnchorRect(whileShown) !== null;

const findTarget = (targets: readonly OnboardingTarget[]): FoundTarget | null => {
    for (const target of targets.filter(isOffered)) {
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

/**
 * Below the spotlight, else above it, else beside it, so that the card does not cover what it names. A target that
 * leaves room on no side holds the card inside the bottom of its light edge. Without one the card sits in the middle.
 */
const placeTourCard = (spotlight: Rect | null, card: Size, viewport: Size): { top: number; left: number } => {
    const keepTop = (top: number): number => keepInWindow(top, card.height, viewport.height);
    const keepLeft = (left: number): number => keepInWindow(left, card.width, viewport.width);
    if (spotlight === null) {
        return { top: keepTop((viewport.height - card.height) / 2), left: keepLeft((viewport.width - card.width) / 2) };
    }

    const bottom = spotlight.top + spotlight.height;
    const centredLeft = keepLeft(spotlight.left + spotlight.width / 2 - card.width / 2);
    const below = bottom + CARD_GAP;
    if (below + card.height <= viewport.height - WINDOW_EDGE) {
        return { top: keepTop(below), left: centredLeft };
    }
    const above = spotlight.top - CARD_GAP - card.height;
    if (above >= WINDOW_EDGE) {
        return { top: keepTop(above), left: centredLeft };
    }

    const toTheRight = spotlight.left + spotlight.width + CARD_GAP;
    if (toTheRight + card.width <= viewport.width - WINDOW_EDGE) {
        return { top: keepTop(spotlight.top), left: toTheRight };
    }
    const toTheLeft = spotlight.left - CARD_GAP - card.width;
    if (toTheLeft >= WINDOW_EDGE) {
        return { top: keepTop(spotlight.top), left: toTheLeft };
    }

    return { top: keepTop(bottom - WINDOW_EDGE - card.height), left: centredLeft };
};

/** Dims the window, leaving the spotlight clear and ringed. */
const TourDim = ({ spotlight, viewport }: { spotlight: Rect | null; viewport: Size }): ReactElement => {
    if (spotlight === null) {
        return <div data-testid="onboarding-dim" className="absolute inset-0 bg-bg-scrim" aria-hidden="true" />;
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
                data-testid="onboarding-dim"
                x="0"
                y="0"
                width={viewport.width}
                height={viewport.height}
                className="fill-bg-scrim"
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
                className="fill-none stroke-tour-ring"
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
    useModalSurface(state.active);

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

    // Before paint, so that a step's own wording is there from its first frame.
    useLayoutEffect(() => {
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
