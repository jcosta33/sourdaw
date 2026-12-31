/** Links to third-party sample collections. Terms vary by item and can change. */
import { type ReactElement } from 'react';

import { Package, Music, Drum, Guitar, Piano, Mic2, Waves } from 'lucide-react';

import { DawBrowserLinkRow } from '#/components/daw/DawBrowserRow';
import { Stack } from '#/components/layout';

import { RouteGroup } from '../../components/Sidebar/RouteGroup';
import { type PreviewHandle } from '../../hooks/usePreviewAudio';

type SampleCategory = 'drums' | 'instruments' | 'orchestral' | 'synths' | 'vocals' | 'general';

type SampleSource = {
    id: string;
    name: string;
    description: string;
    icon: typeof Package;
    url: string;
    category: SampleCategory;
};

const SOURCES: readonly SampleSource[] = [
    // ── Drums & Percussion ──
    {
        id: 'lmms-assets',
        name: 'LMMS Drum Samples',
        description: 'Kicks, snares, hats, toms, percussion. FLAC 44.1kHz.',
        icon: Drum,
        url: 'https://github.com/LMMS/assets/tree/master/Samples',
        category: 'drums',
    },
    {
        id: 'vcsl-percussion',
        name: 'VCSL Percussion',
        description: 'Timpani, cymbals, triangle, glockenspiel, marimba. 24-bit WAV.',
        icon: Drum,
        url: 'https://github.com/sgossner/VCSL',
        category: 'drums',
    },
    {
        id: 'sfz-gm-drums',
        name: 'GM Drum Bank',
        description: 'Full General MIDI drum kit. Multi-velocity samples.',
        icon: Drum,
        url: 'https://github.com/sfzinstruments/Discord-SFZ-GM-Bank',
        category: 'drums',
    },

    // ── Instruments ──
    {
        id: 'splendid-grand',
        name: 'Splendid Grand Piano',
        description: 'Steinway concert grand. Multi-velocity, round-robin. FLAC + SFZ.',
        icon: Piano,
        url: 'https://github.com/sfzinstruments/SplendidGrandPiano',
        category: 'instruments',
    },
    {
        id: 'sfz-basses',
        name: 'Black & Blue Basses',
        description: 'Electric bass — fingered, picked, slapped. Multi-articulation.',
        icon: Guitar,
        url: 'https://github.com/sfzinstruments/BlackAndBlueBasses',
        category: 'instruments',
    },
    {
        id: 'sfz-ergo-eub',
        name: 'Ergo EUB',
        description: 'Electric upright bass — arco and pizzicato.',
        icon: Guitar,
        url: 'https://github.com/sfzinstruments/Ergo-EUB',
        category: 'instruments',
    },

    // ── Orchestral ──
    {
        id: 'iowa-mis',
        name: 'Iowa Musical Instruments',
        description: '23+ orchestral instruments. Anechoic chamber. Up to 24-bit/96kHz.',
        icon: Music,
        url: 'https://theremin.music.uiowa.edu/MIS.html',
        category: 'orchestral',
    },
    {
        id: 'vcsl-orchestral',
        name: 'VCSL Full Library',
        description: 'Woodwinds, brass, strings, experimental. SFZ mappings included.',
        icon: Music,
        url: 'https://github.com/sgossner/VCSL/releases/tag/v1.2.2-RC',
        category: 'orchestral',
    },
    {
        id: 'philharmonia',
        name: 'Philharmonia Orchestra',
        description: 'Note samples from a world-class orchestra. All standard instruments.',
        icon: Music,
        url: 'https://philharmonia.co.uk/resources/sound-samples/',
        category: 'orchestral',
    },

    // ── Synths & Electronic ──
    {
        id: 'olpc-berklee',
        name: 'OLPC Berklee Samples',
        description: 'Ethnic instruments, synths, percussion, FX. 8,000+ samples.',
        icon: Waves,
        url: 'https://archive.org/details/olpc-sound-samples-v2.7z',
        category: 'synths',
    },
    {
        id: 'ccmixter-stems',
        name: 'ccMixter Stems & Loops',
        description: 'Stems, loops, and a cappellas from a remix community.',
        icon: Waves,
        url: 'https://dig.ccmixter.org/',
        category: 'synths',
    },
    {
        id: 'opengameart',
        name: 'OpenGameArt Audio',
        description: 'Sound effects, chiptune, retro, and jingles.',
        icon: Waves,
        url: 'https://opengameart.org/art-search-advanced?keys=&type=music',
        category: 'synths',
    },

    // ── Vocals ──
    {
        id: 'ccmixter-vocals',
        name: 'ccMixter Vocals',
        description: 'A cappellas and vocal stems from a remix community.',
        icon: Mic2,
        url: 'https://dig.ccmixter.org/tags/vocals',
        category: 'vocals',
    },

    // ── General / Multi-category ──
    {
        id: 'archive-netlabels',
        name: 'Internet Archive Netlabels',
        description: 'Albums from independent labels. Full tracks and stems.',
        icon: Package,
        url: 'https://archive.org/details/netlabels',
        category: 'general',
    },
    {
        id: 'sfzinstruments-org',
        name: 'sfzinstruments Collection',
        description: '20+ SFZ instruments. Piano, bass, strings, and drums.',
        icon: Package,
        url: 'https://github.com/sfzinstruments',
        category: 'general',
    },
];

const CATEGORIES: readonly { id: SampleCategory; label: string }[] = [
    { id: 'drums', label: 'Drums & Percussion' },
    { id: 'instruments', label: 'Instruments' },
    { id: 'orchestral', label: 'Orchestral' },
    { id: 'synths', label: 'Synths & Electronic' },
    { id: 'vocals', label: 'Vocals' },
    { id: 'general', label: 'Collections' },
];

type Props = { preview: PreviewHandle };

export const OnlineSampleBrowser = (_props: Props): ReactElement => (
    <Stack>
        <p className="px-1 text-[9px] text-muted-foreground/60 leading-relaxed">
            External collections. Terms vary by item; verify the selected file before use.
        </p>

        {CATEGORIES.map((category) => (
            <RouteGroup key={category.id} heading={category.label} tone="plain" className="pt-[11px]">
                {SOURCES.filter((source) => source.category === category.id).map((source) => (
                    <DawBrowserLinkRow
                        key={source.id}
                        icon={source.icon}
                        label={source.name}
                        description={source.description}
                        href={source.url}
                    />
                ))}
            </RouteGroup>
        ))}
    </Stack>
);
