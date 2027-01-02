/** Links to third-party sample collections. Terms vary by item and can change. */
import { type ReactElement, useId } from 'react';

import { DawBrowserLinkRow } from '#/components/daw/DawBrowserRow';
import { Stack } from '#/components/layout';

import { RouteGroup } from '../../components/Sidebar/RouteGroup';
import { type PreviewHandle } from '../../hooks/usePreviewAudio';

type SampleCategory = 'drums' | 'instruments' | 'orchestral' | 'synths' | 'vocals' | 'general';

type SampleSource = {
    id: string;
    name: string;
    description: string;
    url: string;
    category: SampleCategory;
    terms: { summary: string; href: string };
};

const TERMS_CHECKED_DATE = 'January 2, 2027';

const SOURCES: readonly SampleSource[] = [
    // ── Drums & Percussion ──
    {
        id: 'lmms-assets',
        name: 'LMMS Drum Samples',
        description: 'Kicks, snares, hats, toms, percussion. FLAC 44.1kHz.',
        url: 'https://github.com/LMMS/assets/tree/master/Samples',
        category: 'drums',
        terms: { summary: 'LMMS lists CC0. Check each sample', href: 'https://github.com/LMMS/assets#readme' },
    },
    {
        id: 'vcsl-percussion',
        name: 'VCSL Percussion',
        description: 'Timpani, cymbals, triangle, glockenspiel, marimba. 24-bit WAV.',
        url: 'https://github.com/sgossner/VCSL',
        category: 'drums',
        terms: { summary: 'VCSL lists CC0', href: 'https://github.com/sgossner/VCSL#readme' },
    },
    {
        id: 'sfz-gm-drums',
        name: 'GM Drum Bank',
        description: 'Full General MIDI drum kit. Multi-velocity samples.',
        url: 'https://github.com/sfzinstruments/Discord-SFZ-GM-Bank',
        category: 'drums',
        terms: {
            summary: 'Check each instrument’s SFZ license',
            href: 'https://github.com/sfzinstruments/Discord-SFZ-GM-Bank#licenses',
        },
    },

    // ── Instruments ──
    {
        id: 'splendid-grand',
        name: 'Splendid Grand Piano',
        description: 'Steinway concert grand. Multi-velocity, round-robin. FLAC + SFZ.',
        url: 'https://github.com/sfzinstruments/SplendidGrandPiano',
        category: 'instruments',
        terms: {
            summary: 'README lists public-domain samples',
            href: 'https://github.com/sfzinstruments/SplendidGrandPiano#readme',
        },
    },
    {
        id: 'sfz-basses',
        name: 'Black & Blue Basses',
        description: 'Electric bass — fingered, picked, slapped. Multi-articulation.',
        url: 'https://github.com/sfzinstruments/karoryfer.black-and-blue-basses',
        category: 'instruments',
        terms: {
            summary: 'Karoryfer lists CC0.',
            href: 'https://shop.karoryfer.com/pages/free-black-and-blue-basses',
        },
    },
    {
        id: 'sfz-ergo-eub',
        name: 'Ergo EUB',
        description: 'Electric upright bass — arco and pizzicato.',
        url: 'https://github.com/sfzinstruments/karoryfer.ergo',
        category: 'instruments',
        terms: {
            summary: 'Karoryfer lists CC0 for current versions.',
            href: 'https://shop.karoryfer.com/pages/free-samples',
        },
    },

    // ── Orchestral ──
    {
        id: 'iowa-mis',
        name: 'Iowa Musical Instruments',
        description: '23+ orchestral instruments. Anechoic chamber. Up to 24-bit/96kHz.',
        url: 'https://theremin.music.uiowa.edu/MIS.html',
        category: 'orchestral',
        terms: { summary: 'University says any project', href: 'https://theremin.music.uiowa.edu/MIS.html' },
    },
    {
        id: 'vcsl-orchestral',
        name: 'VCSL Full Library',
        description: 'Woodwinds, brass, strings, experimental. SFZ mappings included.',
        url: 'https://github.com/sgossner/VCSL/releases/tag/v1.2.2-RC',
        category: 'orchestral',
        terms: { summary: 'VCSL lists CC0', href: 'https://github.com/sgossner/VCSL/tree/v1.2.2-RC#readme' },
    },
    {
        id: 'philharmonia',
        name: 'Philharmonia Orchestra',
        description: 'Note samples from a world-class orchestra. All standard instruments.',
        url: 'https://philharmonia.co.uk/resources/sound-samples/',
        category: 'orchestral',
        terms: {
            summary: 'Commercial works. No as-is redistribution',
            href: 'https://philharmonia.co.uk/resources/sound-samples/',
        },
    },

    // ── Synths & Electronic ──
    {
        id: 'olpc-berklee',
        name: 'OLPC Berklee Samples',
        description: 'Ethnic instruments, synths, percussion, FX. 8,000+ samples.',
        url: 'https://archive.org/details/olpc-sound-samples-v2.7z',
        category: 'synths',
        terms: {
            summary: 'Berklee cites CC Attribution. Check the item.',
            href: 'https://college.berklee.edu/bt/194/bb_olpc.html',
        },
    },
    {
        id: 'ccmixter-stems',
        name: 'ccMixter Stems & Loops',
        description: 'Stems, loops, and a cappellas from a remix community.',
        url: 'https://dig.ccmixter.org/',
        category: 'synths',
        terms: { summary: 'Check each track. Some are noncommercial', href: 'https://dig.ccmixter.org/licenses' },
    },
    {
        id: 'opengameart',
        name: 'OpenGameArt Audio',
        description: 'Sound effects, chiptune, retro, and jingles.',
        url: 'https://opengameart.org/art-search-advanced?keys=&type=music',
        category: 'synths',
        terms: { summary: 'Check each upload’s license', href: 'https://opengameart.org/content/faq#q-proprietary' },
    },

    // ── Vocals ──
    {
        id: 'ccmixter-vocals',
        name: 'ccMixter Vocals',
        description: 'A cappellas and vocal stems from a remix community.',
        url: 'https://dig.ccmixter.org/tags/vocals',
        category: 'vocals',
        terms: { summary: 'Check each track. Some are noncommercial', href: 'https://dig.ccmixter.org/licenses' },
    },

    // ── General / Multi-category ──
    {
        id: 'archive-netlabels',
        name: 'Internet Archive Netlabels',
        description: 'Albums from independent labels. Full tracks and stems.',
        url: 'https://archive.org/details/netlabels',
        category: 'general',
        terms: { summary: 'Check each item’s rights', href: 'https://help.archive.org/help/rights/' },
    },
    {
        id: 'sfzinstruments-org',
        name: 'sfzinstruments Collection',
        description: '20+ SFZ instruments. Piano, bass, strings, and drums.',
        url: 'https://github.com/sfzinstruments',
        category: 'general',
        terms: {
            summary: 'Collection-wide terms unclear. Check each repository.',
            href: 'https://github.com/sfzinstruments',
        },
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

const SampleSourceRow = ({ source }: { source: SampleSource }): ReactElement => {
    const summaryId = useId();

    return (
        <div>
            <DawBrowserLinkRow
                label={source.name}
                description={source.description}
                href={source.url}
                additionalDescriptionId={summaryId}
            />
            <p className="px-3 pb-2 text-[11px] leading-relaxed text-muted-foreground">
                <span id={summaryId}>{source.terms.summary}</span>
                {' · '}
                <a
                    href={source.terms.href}
                    target="_blank"
                    rel="noopener noreferrer"
                    aria-label={`Source terms for ${source.name}, checked ${TERMS_CHECKED_DATE}`}
                    className="underline underline-offset-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2"
                >
                    Terms
                </a>
            </p>
        </div>
    );
};

type Props = { preview: PreviewHandle };

export const OnlineSampleBrowser = (_props: Props): ReactElement => (
    <Stack>
        <p className="px-1 text-[11px] text-muted-foreground leading-relaxed">
            External collections. Terms vary by item; verify the selected file before use. Summaries reflect source
            information checked {TERMS_CHECKED_DATE}.
        </p>

        {CATEGORIES.map((category) => (
            <RouteGroup key={category.id} heading={category.label} tone="plain" className="pt-[11px]">
                {SOURCES.filter((source) => source.category === category.id).map((source) => (
                    <SampleSourceRow key={source.id} source={source} />
                ))}
            </RouteGroup>
        ))}
    </Stack>
);
