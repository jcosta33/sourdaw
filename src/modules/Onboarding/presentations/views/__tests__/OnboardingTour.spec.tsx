import { act, render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { OFFERED_MODULATOR_KINDS } from '#/modules/Automation/presentations/views';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import { useGlobalKeyboardShortcuts } from '#/modules/CommandInterface/presentations/views';
import { defaultProjectStoreState, projectLoadFailureStore, projectStore } from '#/modules/Project/stores';
import { isModalSurfaceOpen } from '#/utils/UI/modalSurfaces';

import { OnboardingTour } from '../OnboardingTour';

const storeState = { active: true, stepIndex: 0 };

const getTourChrome = (): { header: HTMLElement; footer: HTMLElement } => {
    const header = screen.getByText('Step 1 of 10').parentElement;
    const footer = screen.getByRole('button', { name: 'Back' }).parentElement;
    if (!(header instanceof HTMLElement) || !(footer instanceof HTMLElement)) {
        throw new TypeError('Expected OnboardingTour header and footer chrome');
    }
    return { header, footer };
};

const getTourCard = (): HTMLElement => screen.getByTestId('onboarding-tour-card');

/** jsdom lays nothing out, so the card reports the height a case gives it. */
const stubCardHeight = (readHeight: () => number) =>
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function measure(this: Element) {
        if (this.getAttribute('data-testid') === 'onboarding-tour-card') {
            return new DOMRect(0, 0, 320, readHeight());
        }
        return new DOMRect(0, 0, 0, 0);
    });

const addAnchor = (name: string, rect: DOMRect): HTMLElement => {
    const anchor = document.createElement('button');
    anchor.dataset.onboarding = name;
    anchor.getBoundingClientRect = () => rect;
    document.body.append(anchor);
    return anchor;
};

vi.mock('#/infra/store/useStore', () => ({
    useStore: vi.fn(() => storeState),
}));

vi.mock('../../../useCases/advanceOnboardingStep', () => ({
    advanceOnboardingStep: vi.fn(),
}));

vi.mock('../../../useCases/dismissOnboardingTour', () => ({
    dismissOnboardingTour: vi.fn(),
}));

vi.mock('../../../useCases/regressOnboardingStep', () => ({
    regressOnboardingStep: vi.fn(),
}));

describe('OnboardingTour', () => {
    beforeEach(() => {
        fillActionDispatchRegisteredPorts();
        vi.clearAllMocks();
        storeState.active = true;
        storeState.stepIndex = 0;
    });

    it('should render the tour dialog when the onboarding flag is active', () => {
        render(<OnboardingTour />);
        const dialog = screen.getByRole('dialog', { name: /onboarding tour/i });
        expect(dialog).toBeInTheDocument();
        expect(dialog).toHaveAttribute('aria-modal', 'true');
    });

    it('counts as an open modal surface only while the tour is active', () => {
        const { rerender } = render(<OnboardingTour />);
        expect(isModalSurfaceOpen()).toBe(true);

        storeState.active = false;
        rerender(<OnboardingTour />);

        expect(isModalSurfaceOpen()).toBe(false);
    });

    it('should preserve the header and footer DOM, order, and initial controls', () => {
        render(<OnboardingTour />);
        const dialog = screen.getByRole('dialog', { name: 'Onboarding tour' });
        const liveRegion = screen.getByText(/This is the transport/);
        const { header, footer } = getTourChrome();

        expect(header.tagName).toBe('DIV');
        expect(footer.tagName).toBe('DIV');
        expect(Array.from(header.children, (child) => child.textContent.trim())).toEqual(['Step 1 of 10', 'Skip tour']);
        expect(Array.from(footer.children, (child) => child.textContent.trim())).toEqual(['Back', 'Next']);
        expect(screen.getByRole('button', { name: 'Back' })).toBeDisabled();
        expect(dialog).toContainElement(liveRegion);
        expect(liveRegion).toHaveAttribute('aria-live', 'polite');
    });

    it('should render the header through the public Row contract', () => {
        render(<OnboardingTour />);
        const { header } = getTourChrome();
        expect(header).toHaveClass('flex-row', 'min-w-0', 'gap-0', 'items-center', 'justify-between');
    });

    it('should render the footer through the public Row contract', () => {
        render(<OnboardingTour />);
        const { footer } = getTourChrome();
        expect(footer).toHaveClass('flex-row', 'min-w-0', 'gap-2', 'items-center', 'justify-between');
    });

    it('should render nothing when onboarding is not active', () => {
        storeState.active = false;
        const { container } = render(<OnboardingTour />);
        expect(container.firstChild).toBeNull();
    });

    it('uses the visible mixer anchor when responsive controls render a hidden duplicate', () => {
        storeState.stepIndex = 3;
        const hiddenAnchor = document.createElement('button');
        hiddenAnchor.dataset.onboarding = 'mixer-button';
        hiddenAnchor.getBoundingClientRect = () => new DOMRect(0, 0, 0, 0);
        const visibleAnchor = document.createElement('button');
        visibleAnchor.dataset.onboarding = 'mixer-button';
        visibleAnchor.getBoundingClientRect = () => new DOMRect(96, 16, 24, 24);
        document.body.append(hiddenAnchor, visibleAnchor);

        try {
            render(<OnboardingTour />);

            // 6px around the 24px control, and half a pixel in for the 1px line.
            const spotlight = screen.getByTestId('onboarding-spotlight-ring');
            expect(spotlight).toHaveAttribute('x', '90.5');
            expect(spotlight).toHaveAttribute('width', '35');
            expect(spotlight).toHaveClass('stroke-tour-ring');
            expect(screen.getByTestId('onboarding-dim')).toHaveClass('fill-bg-scrim');
        } finally {
            hiddenAnchor.remove();
            visibleAnchor.remove();
        }
    });

    describe('what each step points at', () => {
        let anchors: HTMLElement[] = [];

        const place = (name: string, rect: DOMRect): void => {
            anchors.push(addAnchor(name, rect));
        };
        const preferredPlace = new DOMRect(100, 200, 40, 30);
        const otherPlace = new DOMRect(500, 300, 40, 30);
        const getRing = (): HTMLElement => screen.getByTestId('onboarding-spotlight-ring');

        beforeEach(() => {
            anchors = [];
        });

        afterEach(() => {
            for (const anchor of anchors) {
                anchor.remove();
            }
        });

        const TARGET_ORDER = [
            { step: 2, first: 'track-list', next: 'empty-arrange' },
            { step: 2, first: 'empty-arrange', next: 'view-menu' },
            { step: 3, first: 'inspector', next: 'inspector-button' },
            { step: 4, first: 'mixer-tab', next: 'dock-tabs' },
            { step: 4, first: 'dock-tabs', next: 'mixer-button' },
            { step: 5, first: 'add-track', next: 'empty-arrange' },
            { step: 5, first: 'empty-arrange', next: 'layer-strip' },
            { step: 5, first: 'layer-strip', next: 'view-menu' },
            { step: 6, first: 'loop-station-tab', next: 'dock-tabs' },
            { step: 6, first: 'dock-tabs', next: 'mixer-button' },
            { step: 7, first: 'setlist-tab', next: 'dock-tabs' },
            { step: 7, first: 'dock-tabs', next: 'mixer-button' },
            { step: 8, first: 'modulation-tab', next: 'dock-tabs' },
            { step: 8, first: 'dock-tabs', next: 'mixer-button' },
            { step: 9, first: 'timeline', next: 'empty-arrange' },
        ];

        it.each(TARGET_ORDER)('points step $step at $first ahead of $next', ({ step, first, next }) => {
            storeState.stepIndex = step - 1;
            place(next, otherPlace);
            place(first, preferredPlace);

            render(<OnboardingTour />);

            expect(getRing()).toHaveAttribute('x', '94.5');
        });

        it.each(TARGET_ORDER)('points step $step at $next without $first', ({ step, next }) => {
            storeState.stepIndex = step - 1;
            place(next, otherPlace);

            render(<OnboardingTour />);

            expect(getRing()).toHaveAttribute('x', '494.5');
        });

        it('points the last step at the command field', () => {
            storeState.stepIndex = 9;
            place('command-field', preferredPlace);

            render(<OnboardingTour />);

            expect(getRing()).toHaveAttribute('x', '94.5');
        });

        it.each([
            { where: 'hidden', rect: new DOMRect(0, 0, 0, 0) },
            { where: 'past the left edge', rect: new DOMRect(-300, 100, 200, 300) },
            { where: 'past the right edge', rect: new DOMRect(1100, 100, 200, 300) },
            { where: 'above the window', rect: new DOMRect(100, -400, 200, 300) },
            { where: 'below the window', rect: new DOMRect(100, 900, 200, 300) },
        ])('passes over a target that is $where', ({ rect }) => {
            storeState.stepIndex = 1;
            place('track-list', rect);
            place('empty-arrange', otherPlace);

            render(<OnboardingTour />);

            expect(getRing()).toHaveAttribute('x', '494.5');
        });

        /** A 400px dock tab strip along the bottom, holding one tab the tour looks for. */
        const placeInTabStrip = (name: string, rect: DOMRect, scroll = { left: 0, width: 400 }): void => {
            const strip = document.createElement('div');
            strip.setAttribute('role', 'tablist');
            strip.getBoundingClientRect = () => new DOMRect(0, 700, 400, 30);
            Object.defineProperties(strip, {
                scrollLeft: { value: scroll.left },
                scrollWidth: { value: scroll.width },
                clientWidth: { value: 400 },
            });
            document.body.append(strip);
            anchors.push(strip);
            const tab = addAnchor(name, rect);
            strip.append(tab);
        };

        it('points at a dock tab its strip shows', () => {
            storeState.stepIndex = 5;
            place('mixer-button', otherPlace);
            placeInTabStrip('loop-station-tab', new DOMRect(100, 700, 80, 30));

            render(<OnboardingTour />);

            expect(getRing()).toHaveAttribute('x', '94.5');
        });

        it('takes a dock tab whose centre is scrolled out of its strip as absent', () => {
            storeState.stepIndex = 5;
            place('mixer-button', otherPlace);
            placeInTabStrip('loop-station-tab', new DOMRect(370, 700, 80, 30));

            render(<OnboardingTour />);

            expect(getRing()).toHaveAttribute('x', '494.5');
        });

        // Tabs 40px wide at either end of the strip, so each centre is 20px in: inside an arrow's 24px.
        it.each([
            { end: 'left', x: 0, scrollLeft: 200, shown: false },
            { end: 'right', x: 360, scrollLeft: 200, shown: false },
            { end: 'left', x: 0, scrollLeft: 0, shown: true },
            { end: 'right', x: 360, scrollLeft: 400, shown: true },
        ])(
            'counts a tab at the $end end of a strip scrolled to $scrollLeft as shown: $shown',
            ({ x, scrollLeft, shown }) => {
                storeState.stepIndex = 5;
                place('mixer-button', otherPlace);
                placeInTabStrip('loop-station-tab', new DOMRect(x, 700, 40, 30), { left: scrollLeft, width: 800 });

                render(<OnboardingTour />);

                expect(getRing()).toHaveAttribute('x', shown ? String(x - 5.5) : '494.5');
            }
        );

        it('asks for no track that does not exist while the inspector is open', () => {
            storeState.stepIndex = 2;
            place('inspector', preferredPlace);
            place('empty-arrange', otherPlace);

            render(<OnboardingTour />);

            expect(getRing()).toHaveAttribute('x', '94.5');
            expect(screen.getByText(/^Once you have a track/)).toHaveTextContent(
                'Once you have a track, click it to see it here. Tweak gain, pan, sends, devices, and automation modes from here.'
            );
        });

        it('asks for no track that does not exist while the inspector is closed', () => {
            storeState.stepIndex = 2;
            place('inspector-button', preferredPlace);
            place('empty-arrange', otherPlace);

            render(<OnboardingTour />);

            expect(getRing()).toHaveAttribute('x', '94.5');
            expect(screen.getByText(/^Press Inspector in the top bar/)).toHaveTextContent(
                'Press Inspector in the top bar to open it, then click a track once you have one. Tweak gain, pan, sends, devices, and automation modes there.'
            );
        });

        it('finds an element that stands for several targets', () => {
            storeState.stepIndex = 2;
            place('view-menu mixer-button inspector-button', preferredPlace);

            render(<OnboardingTour />);

            expect(getRing()).toHaveAttribute('x', '94.5');
        });

        /** The View key once the bar has no room for the panel keys, which then sit in its menu. */
        const VIEW_KEY_HOLDING_PANEL_KEYS = 'view-menu view-menu-keys mixer-button inspector-button';
        const TRACK_LIST_WORDS =
            'Tracks live here. Add more via the + button, or drag audio/MIDI files directly onto the timeline.';
        const MIXER_TAB_WORDS =
            'The mixer shows every track strip with faders and meters; the ⋯ menu beside the dock tabs shows their inserts, sends, inputs and outputs. Use VCA groups to control related tracks together.';
        const LOOP_STATION_TAB_WORDS =
            'Ableton-style clip slots — record loops into slots and fire them live with the QWERTY grid. Great for building up ideas without committing to a timeline position.';
        const SETLIST_TAB_WORDS =
            'Performance cue list — drag to reorder, auto-advance for live sets. Build a sequence of sections, intros, and songs you can trigger seamlessly on stage.';
        const MODULATION_TAB_WORDS =
            'Add LFO and Step modulators, then route them to any device parameter. Assign once, automate forever — modulation travels with the source.';

        // `lit` is the control the ring goes round; `beside` is what else is on screen and must not take the ring.
        it.each([
            { step: 2, lit: 'track-list', beside: ['view-menu'], words: TRACK_LIST_WORDS },
            {
                step: 2,
                lit: 'empty-arrange',
                beside: ['view-menu'],
                words: 'Tracks live here. Add your first one with Audio or MIDI, or drop audio/MIDI files here. After that, the + button in the track list adds more.',
            },
            {
                step: 2,
                lit: 'view-menu',
                beside: [],
                words: 'Tracks live in the track list, which is hidden. Show it from the View menu, add more via its + button, or drag audio/MIDI files directly onto the timeline.',
            },
            {
                step: 3,
                lit: 'inspector',
                beside: ['inspector-button'],
                words: 'Click any track to open the inspector. Tweak gain, pan, sends, devices, and automation modes from here.',
            },
            {
                step: 3,
                lit: VIEW_KEY_HOLDING_PANEL_KEYS,
                beside: [],
                words: 'Choose Inspector in the View menu to open it; it shows the track you click. Tweak gain, pan, sends, devices, and automation modes there.',
            },
            {
                step: 3,
                lit: VIEW_KEY_HOLDING_PANEL_KEYS,
                beside: ['empty-arrange'],
                words: 'Choose Inspector in the View menu to open it; it shows the track you click. Tweak gain, pan, sends, devices, and automation modes there.',
            },
            {
                step: 3,
                lit: 'inspector-button',
                beside: ['view-menu'],
                words: 'Press Inspector in the top bar to open it, then click any track. Tweak gain, pan, sends, devices, and automation modes there.',
            },
            { step: 4, lit: 'mixer-tab', beside: ['dock-tabs', 'mixer-button'], words: MIXER_TAB_WORDS },
            {
                step: 4,
                lit: 'dock-tabs',
                beside: ['mixer-button'],
                words: 'Open the "more" list beside the dock tabs and choose Mixer. It shows every track strip with faders and meters.',
            },
            {
                step: 4,
                lit: VIEW_KEY_HOLDING_PANEL_KEYS,
                beside: [],
                words: 'Choose Mixer in the View menu to open the dock, then pick its Mixer tab. It shows every track strip with faders and meters.',
            },
            {
                step: 4,
                lit: 'mixer-button',
                beside: ['view-menu'],
                words: 'Press Mixer in the top bar to open the dock, then pick its Mixer tab. It shows every track strip with faders and meters.',
            },
            {
                step: 5,
                lit: 'add-track',
                beside: ['view-menu'],
                words: 'Non-destructive effect regions that span multiple tracks. Add one with “Add track” (+): an EQ, compressor, or reverb that affects everything below it.',
            },
            {
                step: 5,
                lit: 'empty-arrange',
                beside: ['view-menu'],
                words: 'Non-destructive effect regions that span tracks. Add a first track here; one EQ or reverb can then shape everything below it.',
            },
            {
                step: 5,
                lit: 'layer-strip',
                beside: ['view-menu'],
                words: 'Your adjustment layers show in this strip. Each is a non-destructive effect region that shapes everything below it.',
            },
            {
                step: 5,
                lit: 'view-menu',
                beside: [],
                words: 'Non-destructive effect regions that span tracks. Show the track list from the View menu, then use “Add track” there to make a layer.',
            },
            { step: 6, lit: 'loop-station-tab', beside: ['dock-tabs', 'mixer-button'], words: LOOP_STATION_TAB_WORDS },
            {
                step: 6,
                lit: 'dock-tabs',
                beside: ['mixer-button'],
                words: 'Open the "more" list beside the dock tabs and choose Loop Station. Record loops into clip slots and fire them live with the QWERTY grid.',
            },
            {
                step: 6,
                lit: VIEW_KEY_HOLDING_PANEL_KEYS,
                beside: [],
                words: 'Choose Mixer in the View menu to open the dock, then pick its Loop Station tab. Record loops into clip slots and fire them live with the QWERTY grid.',
            },
            {
                step: 6,
                lit: 'mixer-button',
                beside: ['view-menu'],
                words: 'Press Mixer in the top bar to open the dock, then pick its Loop Station tab. Record loops into clip slots and fire them live with the QWERTY grid.',
            },
            { step: 7, lit: 'setlist-tab', beside: ['dock-tabs', 'mixer-button'], words: SETLIST_TAB_WORDS },
            {
                step: 7,
                lit: 'dock-tabs',
                beside: ['mixer-button'],
                words: 'Open the "more" list beside the dock tabs and choose Setlist. A cue list of sections and songs to reorder and trigger on stage.',
            },
            {
                step: 7,
                lit: VIEW_KEY_HOLDING_PANEL_KEYS,
                beside: [],
                words: 'Choose Mixer in the View menu to open the dock, then pick its Setlist tab. A cue list of sections and songs to reorder and trigger on stage.',
            },
            {
                step: 7,
                lit: 'mixer-button',
                beside: ['view-menu'],
                words: 'Press Mixer in the top bar to open the dock, then pick its Setlist tab. A cue list of sections and songs to reorder and trigger on stage.',
            },
            { step: 8, lit: 'modulation-tab', beside: ['dock-tabs', 'mixer-button'], words: MODULATION_TAB_WORDS },
            {
                step: 8,
                lit: 'dock-tabs',
                beside: ['mixer-button'],
                words: 'Open the "more" list beside the dock tabs and choose Modulation. Route LFO and Step modulators to any device parameter.',
            },
            {
                step: 8,
                lit: VIEW_KEY_HOLDING_PANEL_KEYS,
                beside: [],
                words: 'Choose Mixer in the View menu to open the dock, then pick its Modulation tab. Route LFO and Step modulators to any device parameter.',
            },
            {
                step: 8,
                lit: 'mixer-button',
                beside: ['view-menu'],
                words: 'Press Mixer in the top bar to open the dock, then pick its Modulation tab. Route LFO and Step modulators to any device parameter.',
            },
            {
                step: 9,
                lit: 'timeline',
                beside: [],
                words: 'Once you have a track, right-click empty space on the timeline to generate a drum pattern, chord progression, or melody, or right-click a MIDI clip for a bassline that follows it. Great for breaking writer’s block or laying down a starting point.',
            },
            {
                step: 9,
                lit: 'empty-arrange',
                beside: [],
                words: 'Add a first track here. Then right-click empty timeline space to generate drums, chords or a melody, or a MIDI clip for a bassline.',
            },
        ])('words step $step for $lit beside $beside', ({ step, lit, beside, words }) => {
            storeState.stepIndex = step - 1;
            for (const name of beside) {
                place(name, otherPlace);
            }
            place(lit, preferredPlace);

            render(<OnboardingTour />);

            expect(getRing()).toHaveAttribute('x', '94.5');
            expect(screen.getByText(words)).toHaveAttribute('aria-live', 'polite');
        });

        it('sends the reader along the dock tabs, not to the Mixer key, when the open dock hides the tab', () => {
            storeState.stepIndex = 6;
            place('mixer-button', otherPlace);
            place('dock-tabs', preferredPlace);
            placeInTabStrip('setlist-tab', new DOMRect(370, 700, 80, 30));

            render(<OnboardingTour />);

            expect(getRing()).toHaveAttribute('x', '94.5');
            expect(screen.getByText(/^Open the "more" list beside the dock tabs/)).toHaveTextContent('choose Setlist');
            expect(screen.queryByText(/Press Mixer/)).toBeNull();
        });

        it('says where generation is found, on the timeline and its MIDI clips', () => {
            storeState.stepIndex = 8;

            render(<OnboardingTour />);

            const description = screen.getByText(/drum pattern/);
            expect(description).toHaveTextContent('right-click empty space on the timeline');
            expect(description).toHaveTextContent('right-click a MIDI clip for a bassline');
            expect(description).not.toHaveTextContent(/inspector/i);
        });
    });

    describe('card placement in a 1024 by 768 window', () => {
        let cardHeight = 180;
        let anchors: HTMLElement[] = [];
        let measurement: ReturnType<typeof stubCardHeight>;

        beforeEach(() => {
            cardHeight = 180;
            anchors = [];
            measurement = stubCardHeight(() => cardHeight);
        });

        afterEach(() => {
            measurement.mockRestore();
            for (const anchor of anchors) {
                anchor.remove();
            }
        });

        it('puts the card 10px below the spotlight, using the height it measures', () => {
            // A 180px card still fits under the spotlight here; one taken to be 220px tall would not.
            anchors.push(addAnchor('transport-play', new DOMRect(400, 500, 40, 30)));

            render(<OnboardingTour />);

            expect(getTourCard()).toHaveStyle({ top: '546px', left: '260px' });
        });

        it('puts the card above the spotlight when there is no room below', () => {
            anchors.push(addAnchor('transport-play', new DOMRect(400, 700, 40, 30)));

            render(<OnboardingTour />);

            expect(getTourCard()).toHaveStyle({ top: '504px', left: '260px' });
        });

        it('stops the card 16px from the side of the window', () => {
            anchors.push(addAnchor('transport-play', new DOMRect(990, 16, 24, 24)));

            render(<OnboardingTour />);

            expect(getTourCard()).toHaveStyle({ top: '56px', left: '688px' });
        });

        it('centres the card without a spotlight when nothing the step points at is there', () => {
            storeState.stepIndex = 9;

            render(<OnboardingTour />);

            expect(getTourCard()).toHaveStyle({ top: '294px', left: '352px' });
            expect(screen.queryByTestId('onboarding-spotlight-ring')).toBeNull();
            expect(screen.getByTestId('onboarding-dim')).toHaveClass('bg-bg-scrim');
        });

        it('centres the card without a spotlight when the anchor is hidden', () => {
            anchors.push(addAnchor('transport-play', new DOMRect(0, 0, 0, 0)));

            render(<OnboardingTour />);

            expect(getTourCard()).toHaveStyle({ top: '294px', left: '352px' });
            expect(screen.queryByTestId('onboarding-spotlight-ring')).toBeNull();
        });

        it('measures the card again when the step changes its height', () => {
            storeState.stepIndex = 1;
            const { rerender } = render(<OnboardingTour />);
            expect(getTourCard()).toHaveStyle({ top: '294px' });

            cardHeight = 240;
            storeState.stepIndex = 2;
            rerender(<OnboardingTour />);

            expect(getTourCard()).toHaveStyle({ top: '264px' });
        });
    });

    describe('card placement round a large target', () => {
        const initialWindow = { width: window.innerWidth, height: window.innerHeight };
        let cardHeight = 200;
        let anchors: HTMLElement[] = [];
        let measurement: ReturnType<typeof stubCardHeight>;

        const resizeWindow = ({ width, height }: { width: number; height: number }): void => {
            Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
            Object.defineProperty(window, 'innerHeight', { configurable: true, value: height });
        };

        beforeEach(() => {
            anchors = [];
            cardHeight = 200;
            measurement = stubCardHeight(() => cardHeight);
            resizeWindow({ width: 1440, height: 900 });
        });

        afterEach(() => {
            measurement.mockRestore();
            for (const anchor of anchors) {
                anchor.remove();
            }
            resizeWindow(initialWindow);
        });

        it.each([
            {
                name: 'left of a timeline with no room on its right',
                step: 9,
                anchor: 'timeline',
                rect: new DOMRect(500, 150, 650, 700),
                card: { top: '144px', left: '164px' },
            },
            {
                name: 'left of the inspector',
                step: 3,
                anchor: 'inspector',
                rect: new DOMRect(1134, 100, 300, 794),
                card: { top: '94px', left: '798px' },
            },
            {
                name: 'right of the track list',
                step: 2,
                anchor: 'track-list',
                rect: new DOMRect(230, 150, 240, 700),
                card: { top: '144px', left: '486px' },
            },
            {
                name: 'inside the bottom of a light edge with no room on either side',
                step: 9,
                anchor: 'timeline',
                rect: new DOMRect(100, 150, 1240, 700),
                card: { top: '640px', left: '560px' },
            },
        ])('puts the card $name', ({ step, anchor, rect, card }) => {
            storeState.stepIndex = step - 1;
            anchors.push(addAnchor(anchor, rect));

            render(<OnboardingTour />);

            expect(getTourCard()).toHaveStyle(card);
        });

        it.each([5, 9])('keeps the card off the first-track target at step %i in a 900 by 640 window', (step) => {
            resizeWindow({ width: 900, height: 640 });
            // A title, four lines of text and the card's two rows of keys.
            cardHeight = 210;
            storeState.stepIndex = step - 1;
            anchors.push(addAnchor('empty-arrange', new DOMRect(249, 250, 368, 194)));

            render(<OnboardingTour />);

            // Above the target: the card ends at 234px and the target starts at 250px.
            expect(getTourCard()).toHaveStyle({ top: '24px', left: '273px' });
        });

        it('keeps the card inside a short window', () => {
            resizeWindow({ width: 1440, height: 240 });
            storeState.stepIndex = 8;
            anchors.push(addAnchor('timeline', new DOMRect(100, 20, 1240, 200)));

            render(<OnboardingTour />);

            expect(getTourCard()).toHaveStyle({ top: '16px', left: '560px' });
        });
    });

    it('follows a target that moves after a resize, once the second frame after the measure has run', () => {
        storeState.stepIndex = 3;
        const anchor = addAnchor('mixer-button', new DOMRect(96, 16, 24, 24));
        const frames: FrameRequestCallback[] = [];
        const requestFrame = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
            frames.push(callback);
            return frames.length;
        });
        const cancelFrame = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => undefined);
        // Runs the callbacks queued so far, as the next frame would.
        const runFrame = (): void => {
            for (const callback of frames.splice(0)) {
                act(() => callback(0));
            }
        };

        try {
            render(<OnboardingTour />);
            runFrame();

            act(() => {
                window.dispatchEvent(new Event('resize'));
            });
            // The dock's observer moves the target after this frame's measure and before the next one.
            runFrame();
            anchor.getBoundingClientRect = () => new DOMRect(200, 16, 24, 24);
            runFrame();

            expect(screen.getByTestId('onboarding-spotlight-ring')).toHaveAttribute('x', '194.5');
        } finally {
            requestFrame.mockRestore();
            cancelFrame.mockRestore();
            anchor.remove();
        }
    });

    it('should advance on ArrowRight', async () => {
        render(<OnboardingTour />);
        fireEvent.keyDown(window, { key: 'ArrowRight' });
        const { advanceOnboardingStep } = await import('../../../useCases/advanceOnboardingStep');
        expect(advanceOnboardingStep).toHaveBeenCalled();
    });

    it('should regress on ArrowLeft', async () => {
        render(<OnboardingTour />);
        fireEvent.keyDown(window, { key: 'ArrowLeft' });
        const { regressOnboardingStep } = await import('../../../useCases/regressOnboardingStep');
        expect(regressOnboardingStep).toHaveBeenCalled();
    });

    it('should dismiss on Escape', async () => {
        render(<OnboardingTour />);
        fireEvent.keyDown(window, { key: 'Escape' });
        const { dismissOnboardingTour } = await import('../../../useCases/dismissOnboardingTour');
        expect(dismissOnboardingTour).toHaveBeenCalled();
    });

    it('should invoke the footer navigation controls', async () => {
        storeState.stepIndex = 1;
        render(<OnboardingTour />);

        fireEvent.click(screen.getByRole('button', { name: 'Back' }));
        fireEvent.click(screen.getByRole('button', { name: 'Next' }));

        const { regressOnboardingStep } = await import('../../../useCases/regressOnboardingStep');
        const { advanceOnboardingStep } = await import('../../../useCases/advanceOnboardingStep');
        expect(regressOnboardingStep).toHaveBeenCalledOnce();
        expect(advanceOnboardingStep).toHaveBeenCalledWith({ totalSteps: 10 });
    });

    it('should expose Finish and dismiss from the final step', async () => {
        storeState.stepIndex = 9;
        render(<OnboardingTour />);

        fireEvent.click(screen.getByRole('button', { name: 'Finish' }));

        const { dismissOnboardingTour } = await import('../../../useCases/dismissOnboardingTour');
        expect(dismissOnboardingTour).toHaveBeenCalledOnce();
    });

    it('should expose step description in an aria-live region', () => {
        render(<OnboardingTour />);
        const liveRegion = screen.getByText(/This is the transport/);
        expect(liveRegion).toHaveAttribute('aria-live', 'polite');
    });

    it('does not claim a blank project is pre-wired or already has material to play', () => {
        render(<OnboardingTour />);

        const description = screen.getByText(/This is the transport/);
        expect(description).toHaveTextContent('Press space to play/pause.');
        expect(description).toHaveTextContent('Tracks with recorded or imported material play back from here.');
        expect(description).not.toHaveTextContent(/pre-wired/i);
        expect(description).not.toHaveTextContent(/hear what you've got/i);
    });

    it('names only the modulator kinds the New Modulator form offers', () => {
        storeState.stepIndex = 7;
        render(<OnboardingTour />);

        const offeredKindNames = new Intl.ListFormat('en', { style: 'long', type: 'conjunction' }).format(
            OFFERED_MODULATOR_KINDS.map(({ label }) => label)
        );
        expect(screen.getByText(/device parameter/)).toHaveTextContent(
            `Add ${offeredKindNames} modulators, then route them to any device parameter. Assign once, automate forever — modulation travels with the source.`
        );
        expect(screen.getByText(/device parameter/)).not.toHaveTextContent(/envelope/i);
    });

    it('should call dismissOnboardingTour when Skip tour is clicked', async () => {
        render(<OnboardingTour />);
        fireEvent.click(screen.getByRole('button', { name: /skip tour/i }));
        const { dismissOnboardingTour } = await import('../../../useCases/dismissOnboardingTour');
        expect(dismissOnboardingTour).toHaveBeenCalled();
    });

    it('moves initial focus to the dialog on open, and restores focus to previously active element on dismissal', () => {
        const triggerButton = document.createElement('button');
        triggerButton.textContent = 'Trigger';
        document.body.appendChild(triggerButton);
        triggerButton.focus();
        expect(document.activeElement).toBe(triggerButton);

        storeState.active = true;
        const { rerender } = render(<OnboardingTour />);
        const dialog = screen.getByRole('dialog', { name: /onboarding tour/i });
        expect(dialog).toHaveFocus();

        storeState.active = false;
        rerender(<OnboardingTour />);
        expect(document.activeElement).toBe(triggerButton);

        triggerButton.remove();
    });

    it('wraps focus from the last button to the first on Tab, and from first to last on Shift+Tab', () => {
        storeState.stepIndex = 1;
        render(<OnboardingTour />);

        const skipButton = screen.getByRole('button', { name: /skip tour/i });
        const nextButton = screen.getByRole('button', { name: 'Next' });

        nextButton.focus();
        expect(nextButton).toHaveFocus();

        fireEvent.keyDown(window, { key: 'Tab' });
        expect(skipButton).toHaveFocus();

        fireEvent.keyDown(window, { key: 'Tab', shiftKey: true });
        expect(nextButton).toHaveFocus();
    });

    it('skips disabled buttons (like Back on step 0) during Tab traversal', () => {
        storeState.stepIndex = 0;
        render(<OnboardingTour />);

        const backButton = screen.getByRole('button', { name: 'Back' });
        const skipButton = screen.getByRole('button', { name: /skip tour/i });
        const nextButton = screen.getByRole('button', { name: 'Next' });

        expect(backButton).toBeDisabled();

        skipButton.focus();
        // Tab from skipButton skips disabled backButton and focuses nextButton
        fireEvent.keyDown(window, { key: 'Tab' });
        expect(nextButton).toHaveFocus();
        expect(backButton).not.toHaveFocus();

        // Shift+Tab from nextButton skips disabled backButton and focuses skipButton
        fireEvent.keyDown(window, { key: 'Tab', shiftKey: true });
        expect(skipButton).toHaveFocus();
        expect(backButton).not.toHaveFocus();
    });

    it('proves global shortcuts do not fire actions while focus is trapped inside the tour dialog', async () => {
        const togglePlayback = vi.fn();
        registerHandlerMap({
            togglePlayback: {
                undoable: false,
                execute: togglePlayback,
                describe: () => ({ label: 'togglePlayback' }),
            },
        });
        projectLoadFailureStore.set(null);
        projectStore.set({
            ...structuredClone(defaultProjectStoreState),
            loading: false,
            initialized: true,
        });

        const TourWithShortcuts = () => {
            useGlobalKeyboardShortcuts();
            return <OnboardingTour />;
        };

        try {
            render(<TourWithShortcuts />);
            const dialog = screen.getByRole('dialog', { name: /onboarding tour/i });
            expect(dialog).toHaveFocus();

            // Space shortcut (togglePlayback) does not fire when focus is on dialog
            fireEvent.keyDown(dialog, { key: ' ' });
            await new Promise((resolve) => setTimeout(resolve, 0));
            expect(togglePlayback).not.toHaveBeenCalled();

            // Space shortcut does not fire when focus is on a button inside the dialog
            const skipButton = screen.getByRole('button', { name: /skip tour/i });
            skipButton.focus();
            fireEvent.keyDown(skipButton, { key: ' ' });
            await new Promise((resolve) => setTimeout(resolve, 0));
            expect(togglePlayback).not.toHaveBeenCalled();

            // Keydown originating outside any modal surface DOES fire the global shortcut
            const outsideTarget = document.createElement('button');
            document.body.appendChild(outsideTarget);
            fireEvent.keyDown(outsideTarget, { key: ' ' });
            await new Promise((resolve) => setTimeout(resolve, 0));
            expect(togglePlayback).toHaveBeenCalledTimes(1);
            outsideTarget.remove();
        } finally {
            clearHandlerRegistry();
        }
    });
});
