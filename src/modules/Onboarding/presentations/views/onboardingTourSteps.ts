import { OFFERED_MODULATOR_KINDS } from '#/modules/Automation/presentations/views';

const modulatorKindNames = new Intl.ListFormat('en', { style: 'long', type: 'conjunction' }).format(
    OFFERED_MODULATOR_KINDS.map(({ label }) => label)
);

export type OnboardingAnchor =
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

export type OnboardingTarget = {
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

export const TOUR_STEPS: OnboardingStep[] = [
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
