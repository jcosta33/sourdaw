import { render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
    SIGNAL_SECTION_TINT_CLASS,
    SIGNAL_SHEER_BASE_CLASS,
    SIGNAL_TOP_LINE_CLASS,
} from '#/components/daw/signalTintStyle';
import { contrastRatio, mix, readThemeToken, THEMES } from '#/styles/testing/themeTokens';
import { resetResolvedTokenCache } from '#/utils/UI/resolveToken';
import { liftSignalColor, parseCssColor } from '#/utils/UI/signalInk';

import { LAYER_COLORS } from '../../../stores/adjustmentLayer';
import { AdjustmentLayerMenu, type OpenLayerMenu } from '../AdjustmentLayerMenu';
import { AdjustmentRegionBand } from '../AdjustmentRegionBand';
import { RulerMarkerFlag } from '../RulerMarkerFlag';
import { RulerMarkerMenu } from '../RulerMarkerMenu';
import { SectionBarMenu } from '../SectionBarMenu';
import { TimelineChromeSurface } from '../TimelineChromeSurface';
import { createClipInk } from '../timelineOverviewDraw';

const toHex = (color: string): string => {
    const parsed = parseCssColor(color);
    if (!parsed) {
        throw new Error(`unreadable colour ${color}`);
    }
    const channels = parsed.map((channel) =>
        Math.round(channel * 255)
            .toString(16)
            .padStart(2, '0')
    );
    return `#${channels.slice(0, 3).join('')}`;
};

/** The first capture of `pattern` in `classes`, or a failure naming both. */
const captured = (classes: string, pattern: RegExp): string => {
    const value = pattern.exec(classes)?.[1];
    if (value === undefined) {
        throw new Error(`${pattern.source} is not in ${classes}`);
    }
    return value;
};

const SHARED_OUTLINE = [
    'focus-visible:outline-1',
    'focus-visible:-outline-offset-1',
    'focus-visible:outline-ring',
] as const;

describe('the timeline’s lines', () => {
    it('draws a section’s top line mixed toward the near-black base in the dark theme', () => {
        expect(readThemeToken('dark', '--color-timeline-section-line')).toBe('#0b0a0a');
        expect(readThemeToken('dark', '--timeline-section-line-mix')).toBe('72%');
        expect(readThemeToken('light', '--color-timeline-section-line')).toBe('#2a1a0e');
        expect(readThemeToken('light', '--timeline-section-line-mix')).toBe('72%');
    });

    it('draws a band’s top line by the section line’s recipe in dark and at full strength in light', () => {
        const recipe = /color-mix\(in_oklab,var\(--signal\)_var\((--[\w-]+)\),var\((--[\w-]+)\)\)/;
        const mixToken = captured(SIGNAL_TOP_LINE_CLASS, recipe);
        const lineToken = recipe.exec(SIGNAL_TOP_LINE_CLASS)?.[2];

        expect(lineToken).toBe('--color-timeline-section-line');
        expect(readThemeToken('dark', mixToken)).toBe(readThemeToken('dark', '--timeline-section-line-mix'));
        expect(readThemeToken('light', mixToken)).toBe('100%');
    });

    it('keeps the track list band’s line at the resting sheet edge in the dark theme', () => {
        expect(readThemeToken('dark', '--color-timeline-band-line')).toBe(readThemeToken('dark', '--color-edge-sheet'));
        expect(readThemeToken('light', '--color-timeline-band-line')).toBe('rgba(255, 254, 250, 0.5)');
    });
});

const renderBand = () =>
    render(
        <AdjustmentRegionBand
            region={{ id: 'r', startBeat: 0, endBeat: 16, blend: 1, fadeInBeats: 4, fadeOutBeats: 4 }}
            layerName="Volume"
            liveRegion={{ startBeat: 0, endBeat: 16 }}
            style={{}}
            pixelsPerBeat={12}
            width={192}
            fadePreview={null}
            isDragged={false}
            onContextMenu={vi.fn()}
            onDoubleClick={vi.fn()}
            onDragStart={vi.fn()}
            onFadeDragStart={vi.fn()}
            onKeyDown={vi.fn()}
            onEdgeKeyDown={vi.fn()}
            onSetRegionFades={vi.fn()}
            buttonRef={{ current: null }}
        />
    );

/** The token a grip is filled with, the same pointed at and focused: it has no other fill. */
const gripToken = (element: Element): string => {
    const classes = element.getAttribute('class') ?? '';
    expect(classes).not.toMatch(/(?:hover|focus-visible):bg-/);
    return `--color-${captured(classes, /(?:^| )bg-(timeline-[\w-]+)/)}`;
};

/** Each layer's tint composited over `ground`, as one region paints it. */
const tintedOver = (ground: string): string[] => {
    // Throws unless a region's ground is see-through, which compositing the tint over another colour assumes.
    captured(SIGNAL_SHEER_BASE_CLASS, /^\[--signal-tint-base:(transparent)\]$/);
    const tintShare =
        Number(captured(SIGNAL_SECTION_TINT_CLASS, /var\(--signal\)_(\d+)%,var\(--signal-tint-base,/)) / 100;
    return LAYER_COLORS.map((color) => mix(toHex(liftSignalColor(color)), ground, tintShare));
};

/** The grounds a region grip can lie on: the slot, and each layer's tint over it, bare or under a fade. */
const gripGrounds = (theme: (typeof THEMES)[number], fadeShare: number): string[] => {
    const slot = readThemeToken(theme, '--color-timeline-header-slot');
    const tints = tintedOver(slot);
    const ink = readThemeToken(theme, '--color-text-primary');
    const grounds = [slot, ...tints];
    if (fadeShare > 0) {
        grounds.push(...tints.map((tint) => mix(ink, tint, fadeShare)));
    }
    return grounds;
};

const shownToken = (find: () => Element): string => {
    const { unmount } = renderBand();
    const token = gripToken(find());
    unmount();
    return token;
};

const EDGE_GRIPS = [
    { name: 'the start edge', find: () => screen.getByRole('separator', { name: 'Region start' }) },
    { name: 'the end edge', find: () => screen.getByRole('separator', { name: 'Region end' }) },
];
const FADE_GRIPS = [
    { name: 'the fade-in handle', find: () => screen.getByRole('slider', { name: 'Fade in' }).firstElementChild! },
    { name: 'the fade-out handle', find: () => screen.getByRole('slider', { name: 'Fade out' }).firstElementChild! },
];

describe.each(EDGE_GRIPS)('the grip of $name in the light theme', ({ find }) => {
    it('stands 3:1 and no more from its grounds whenever it shows', () => {
        const value = readThemeToken('light', shownToken(find));
        const share = captured(value, /^color-mix\(in oklab, var\(--color-text-primary\) (\d+)%, transparent\)$/);
        const ink = readThemeToken('light', '--color-text-primary');
        const worst = Math.min(
            ...gripGrounds('light', 0).map((ground) => contrastRatio(mix(ink, ground, Number(share) / 100), ground))
        );

        expect(worst).toBeGreaterThanOrEqual(3);
        expect(worst).toBeLessThanOrEqual(3.1);
    });
});

describe.each(FADE_GRIPS)('the grip of $name in the light theme', ({ find }) => {
    it('keeps its strength', () => {
        expect(readThemeToken('light', shownToken(find))).toBe(
            'color-mix(in oklab, var(--color-text-primary) 80%, transparent)'
        );
    });
});

/** How strongly a fade covers the ground of the grip `find` returns: only a fade handle lies on one. */
const fadeShareUnder = (find: () => Element): number => {
    const { container, unmount } = renderBand();
    const share = find().getAttribute('aria-hidden') === 'true' ? container.querySelector('polygon') : null;
    let value: number;
    if (share) {
        value = Number(captured(share.getAttribute('class') ?? '', /fill-text-primary\/(\d+)/));
    } else {
        value = 0;
    }
    unmount();
    return value / 100;
};

describe.each([...EDGE_GRIPS, ...FADE_GRIPS])('the grip of $name', ({ find }) => {
    it('stands 3:1 and no more from its grounds whenever it shows in the dark theme', () => {
        const grip = readThemeToken('dark', shownToken(find));
        const grounds = gripGrounds('dark', fadeShareUnder(find));
        const worst = Math.min(...grounds.map((ground) => contrastRatio(grip, ground)));

        expect(worst).toBeGreaterThanOrEqual(3);
        expect(worst).toBeLessThanOrEqual(3.1);
    });
});

const EDGE_SHADOW = /(?:^| )shadow-\[0_0_0_1px_var\((--color-[\w-]+)\)\](?: |$)/;
const EDGE_SIDES = ['1px_0', '-1px_0', '0_1px', '0_-1px'];

/** The token a filter throws 1px to all four sides of a shape, or nothing when a side is missing. */
const filterToken = (classes: string): string | undefined => {
    const token = /drop-shadow\(1px_0_0_var\((--color-[\w-]+)\)\)/.exec(classes)?.[1];
    const surrounds = EDGE_SIDES.every((side) => classes.includes(`drop-shadow(${side}_0_var(${token}))`));
    if (!surrounds) {
        return undefined;
    }
    return token;
};

/** The token of a grip's 1px edge: a shadow on an edge grip, a filter on the handle of a clipped fade grip. */
const edgeToken = (grip: Element): string | undefined => {
    const own = grip.getAttribute('class') ?? '';
    const handle = grip.parentElement?.getAttribute('class') ?? '';
    return EDGE_SHADOW.exec(own)?.[1] ?? filterToken(handle);
};

/** The colour a grip's fill shows as over `under`, which a see-through fill lets through. */
const paintedGrip = (theme: (typeof THEMES)[number], fill: string, under: string): string => {
    const share = /^color-mix\(in oklab, var\(--color-text-primary\) (\d+)%, transparent\)$/.exec(fill)?.[1];
    if (share === undefined) {
        return fill;
    }
    return mix(readThemeToken(theme, '--color-text-primary'), under, Number(share) / 100);
};

/** What a grip is read against: its edge, or without one whatever it lies on. */
const besideGrip = (theme: (typeof THEMES)[number], edge: string | undefined, under: string): string => {
    if (edge === undefined) {
        return under;
    }
    return readThemeToken(theme, edge);
};

describe.each([...EDGE_GRIPS, ...FADE_GRIPS])('the grip of $name where regions overlap', ({ find }) => {
    it.each(THEMES)('stands 3:1 from what is next to it in the %s theme', (theme) => {
        const fill = readThemeToken(theme, shownToken(find));
        const fadeShare = fadeShareUnder(find);
        const { unmount } = renderBand();
        const edge = edgeToken(find());
        unmount();
        const overlapped = gripGrounds(theme, fadeShare).flatMap((ground) => tintedOver(ground));
        const ratios = overlapped.map((under) =>
            contrastRatio(paintedGrip(theme, fill, under), besideGrip(theme, edge, under))
        );

        expect(Math.min(...ratios)).toBeGreaterThanOrEqual(3);
    });
});

describe('a clip’s ink on the tall overview strip', () => {
    const lifted = liftSignalColor('oklch(0.40 0.08 250)');

    afterEach(() => {
        document.documentElement.removeAttribute('style');
        resetResolvedTokenCache();
    });

    const inkIn = (theme: (typeof THEMES)[number]): string => {
        for (const name of ['--timeline-overview-clip-ink-share', '--color-text-primary']) {
            document.documentElement.style.setProperty(name, readThemeToken(theme, name));
        }
        resetResolvedTokenCache();
        return createClipInk()(lifted);
    };

    it('is the lifted colour itself in the dark theme', () => {
        expect(inkIn('dark')).toBe(lifted);
    });

    it('has a tenth of the text colour mixed in in the light theme', () => {
        expect(toHex(inkIn('light'))).not.toBe(toHex(lifted));
        expect(contrastRatio(toHex(inkIn('light')), '#ffffff')).toBeGreaterThan(
            contrastRatio(toHex(lifted), '#ffffff')
        );
        expect(readThemeToken('light', '--timeline-overview-clip-ink-share')).toBe('10%');
    });
});

const noop = vi.fn();

const layer = {
    id: 'layer-1',
    name: 'Volume Layer',
    color: LAYER_COLORS[0]!,
    enabled: true,
    effectType: 'volume' as const,
    parameters: [],
    regions: [],
    affectedTrackIds: [],
    mix: 1,
    order: 0,
    insertionIndex: 0,
};

const layerMenus: readonly OpenLayerMenu[] = [
    { kind: 'layer', x: 0, y: 0, opener: null, layer, addRegion: { at: 'playhead' } },
    {
        kind: 'region',
        x: 0,
        y: 0,
        opener: null,
        layer,
        region: { id: 'r', startBeat: 0, endBeat: 4, blend: 1, fadeInBeats: 0, fadeOutBeats: 0 },
    },
];

const renderLayerMenu = (menu: OpenLayerMenu) =>
    render(
        <AdjustmentLayerMenu
            menu={menu}
            menuRef={{ current: null }}
            actions={{
                toggleLayer: noop,
                editParameters: noop,
                openAffectedTracks: noop,
                addRegionAtBeat: noop,
                setLayerMix: noop,
                removeLayer: noop,
                removeRegion: noop,
            }}
            onClose={noop}
        />
    );

describe('the layer menu', () => {
    it.each(layerMenus)('starts every item of the $kind menu with an icon, so their text shares one edge', (menu) => {
        renderLayerMenu(menu);

        const items = Array.from(screen.getByRole('menu').querySelectorAll('button')).filter(
            (button) => button.getAttribute('role') !== 'slider'
        );

        expect(items.length).toBeGreaterThan(3);
        for (const item of items) {
            expect(item.querySelector('svg')).not.toBeNull();
        }
    });
});

describe('a timeline surface that takes focus', () => {
    it('draws the shared outline round the layer menu instead of the browser’s', () => {
        renderLayerMenu(layerMenus[0]!);

        expect(screen.getByRole('menu')).toHaveClass(...SHARED_OUTLINE);
    });

    it('draws the shared outline round the section menu', () => {
        render(
            <SectionBarMenu
                menu={{ kind: 'empty', x: 0, y: 0, beat: 0 }}
                menuRef={{ current: null }}
                shownColor={undefined}
                onClose={noop}
                onRename={noop}
                onDelete={noop}
            />
        );

        expect(screen.getByRole('menu')).toHaveClass(...SHARED_OUTLINE);
    });

    it('draws the shared outline round the marker menu', () => {
        render(
            <RulerMarkerMenu
                menu={{ kind: 'add', x: 0, y: 0, beat: 0 }}
                markerColor={undefined}
                onClose={noop}
                onAdd={noop}
                onRename={noop}
                onColor={noop}
                onDelete={noop}
            />
        );

        expect(screen.getByRole('menu')).toHaveClass(...SHARED_OUTLINE);
    });

    it('draws the shared outline round a header surface', () => {
        const { container } = render(<TimelineChromeSurface tone="slot" />);

        expect(container.firstElementChild).toHaveClass(...SHARED_OUTLINE);
    });

    it('rings a marker flag in the focus colour at full strength', () => {
        render(<RulerMarkerFlag flag={{ id: 'm', beat: 0, name: 'M', tint: null, poleX: 0, nameSpan: null }} />);

        expect(screen.getByRole('button')).toHaveClass('focus-visible:ring-1', 'focus-visible:ring-ring');
    });
});
