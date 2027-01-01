import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { createElement } from 'react';

import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { DawCompactCheckbox } from '#/components/daw/DawCompactCheckbox';
import { DawCompactTextarea } from '#/components/daw/DawCompactTextarea';
import { DawDiagramFrame } from '#/components/daw/DawDiagramFrame';
import { DawEyebrowLabel } from '#/components/daw/DawEyebrowLabel';
import { DawPluginChip } from '#/components/daw/DawPluginChip';
import { DawPluginLed } from '#/components/daw/DawPluginLed';
import { DawSearchInput } from '#/components/daw/DawSearchInput';
import { Button } from '#/components/ui/button';
import { Input } from '#/components/ui/input';

import { backgroundPaint } from '../testing/backgroundPaint';
import { flatSurface, gradientSurfaces, litKeySurface, textColor, tokenColor } from '../testing/controlSurfaces';
import { readStylesheet } from '../testing/readStylesheet';
import { readColour, surfaceBackdrops } from '../testing/surfaceBackdrops';
import { readThemeToken, THEMES } from '../testing/themeTokens';

const tokens = readStylesheet('src/styles/tokens.css');
const indexHtml = readFileSync(resolve(process.cwd(), 'index.html'), 'utf8');
const automationSource = readFileSync(
    resolve(process.cwd(), 'src/modules/TimelineEditor/presentations/views/AutomationView/AutomationControls.tsx'),
    'utf8'
);
const bacteriaSources = [
    'src/modules/Bacteria/presentations/views/BacteriaPanel.tsx',
    'src/modules/Bacteria/presentations/views/BacteriaPanelParts.tsx',
    'src/modules/Bacteria/presentations/views/BacteriaPanelSections.tsx',
    'src/modules/Bacteria/presentations/views/BacteriaPanelMorphSections.tsx',
    'src/modules/Bacteria/presentations/views/BacteriaPanelBandSections.tsx',
    'src/modules/Bacteria/presentations/views/BacteriaPanelBandModuleSections.tsx',
    'src/modules/Bacteria/presentations/views/BacteriaPanelStageSections.tsx',
    'src/modules/Bacteria/presentations/hooks/useBacteriaPanel.ts',
    'src/modules/Bacteria/presentations/components/ModulationDock.tsx',
    'src/modules/Bacteria/presentations/components/StepSequencerEditor.tsx',
    'src/modules/Bacteria/presentations/components/CrossoverDisplay.tsx',
    'src/modules/Bacteria/presentations/components/BandStrip.tsx',
    'src/modules/Bacteria/presentations/components/BezierLfoEditor.tsx',
    'src/modules/Bacteria/presentations/components/WaveshaperEditor.tsx',
    'src/modules/Bacteria/presentations/components/SpectralBinEditor.tsx',
    'src/modules/Bacteria/presentations/components/ShapeEditorFrame.tsx',
    'src/modules/Bacteria/presentations/views/BacteriaShapesSections.tsx',
    'src/modules/Bacteria/presentations/components/XYMorphPad.tsx',
    'src/modules/Bacteria/presentations/components/BacteriaPickOne.tsx',
    'src/modules/Bacteria/presentations/components/SignalPath.tsx',
    'src/modules/Bacteria/presentations/components/SignalPathCrossover.tsx',
    'src/modules/Bacteria/presentations/components/SignalPathDrawing.tsx',
    'src/modules/Bacteria/presentations/components/SignalPathGrid.tsx',
    'src/modules/Bacteria/presentations/components/SignalPathLane.tsx',
    'src/modules/Bacteria/presentations/components/SignalPathNarrow.tsx',
    'src/modules/Bacteria/presentations/components/SignalPathStation.tsx',
    'src/modules/Bacteria/presentations/components/SignalPathStrand.tsx',
    'src/modules/Bacteria/presentations/helpers/signalPathLayout.ts',
    'src/modules/Bacteria/presentations/views/BacteriaBandKnob.tsx',
    'src/modules/Bacteria/presentations/views/BacteriaBandMoves.tsx',
    'src/modules/Bacteria/presentations/views/BacteriaBandStrip.tsx',
    'src/modules/Bacteria/presentations/views/BacteriaInputGainKnob.tsx',
    'src/modules/Bacteria/presentations/views/BacteriaLevels.tsx',
    'src/modules/Bacteria/presentations/views/BacteriaMixKnob.tsx',
    'src/modules/Bacteria/presentations/views/BacteriaSignalPathSection.tsx',
    'src/modules/Bacteria/presentations/views/BacteriaSplitRow.tsx',
].map((path) => ({ path, source: readFileSync(resolve(process.cwd(), path), 'utf8') }));
const gainSource = readFileSync(
    resolve(process.cwd(), 'src/modules/Crust/presentations/components/CrustGainStrip.tsx'),
    'utf8'
);
const crustPanelSource = readFileSync(
    resolve(process.cwd(), 'src/modules/Crust/presentations/views/CrustPanel.tsx'),
    'utf8'
);
const readCrustPresentation = (path: string): string =>
    readFileSync(resolve(process.cwd(), 'src/modules/Crust/presentations', path), 'utf8');
/** The Push and Ceiling rows over the wall, which lie on the window's sheet. */
const crustFaderRowSource = [
    'components/CrustFaderRow.tsx',
    'components/CrustCeilingField.tsx',
    'components/CrustFader.tsx',
]
    .map(readCrustPresentation)
    .join('\n');
/** Everything written on the limiter's screen. */
const crustWallScreenSource = [
    'components/CrustWallScreen.tsx',
    'components/CrustWallPlot.tsx',
    'components/CrustLoudnessBars.tsx',
    'components/CrustReadouts.tsx',
]
    .map(readCrustPresentation)
    .join('\n');
/** Every text colour a source sets, with any alpha it is tinted to. */
const textColourClasses = (source: string): string[] => {
    const colour = /\btext-(?:muted-foreground|foreground|text-[a-z]+|screen-[a-z]+|\[var\(--color-[a-z-]+\)\])/u;
    const tinted = new RegExp(`${colour.source}(?:\\/\\d+)?`, 'gu');
    return [...new Set(source.match(tinted))].toSorted();
};
const crustLimiterViewSources = [
    'components/CrustAlgorithmList.tsx',
    'components/CrustDetectorSection.tsx',
    'components/CrustKnob.tsx',
    'components/CrustLimiterView.tsx',
    'components/CrustPickOne.tsx',
    'components/CrustSaturationCurve.tsx',
    'components/CrustSaturationSection.tsx',
    'components/CrustTimingSection.tsx',
    'helpers/crustHeadingClassName.ts',
].map((path) => readFileSync(resolve(process.cwd(), 'src/modules/Crust/presentations', path), 'utf8'));
const crustRoutingSource = readFileSync(
    resolve(process.cwd(), 'src/modules/Crust/presentations/components/CrustRoutingView.tsx'),
    'utf8'
);
const crustCurveRowsSource = readFileSync(
    resolve(process.cwd(), 'src/modules/Crust/presentations/components/CrustCurveRows.tsx'),
    'utf8'
);
const crustBandsDisplaySource = readFileSync(
    resolve(process.cwd(), 'src/modules/Crust/presentations/components/CrustBandsDisplay.tsx'),
    'utf8'
);
const crustTargetMenuSource = readFileSync(
    resolve(process.cwd(), 'src/modules/Crust/presentations/components/CrustTargetMenu.tsx'),
    'utf8'
);
const crustRoutingPictureSource = [
    'src/modules/Crust/presentations/components/CrustScreen.tsx',
    'src/modules/Crust/presentations/components/CrustHitHandle.tsx',
    'src/modules/Crust/presentations/components/CrustLandScreen.tsx',
    'src/modules/Crust/presentations/components/CrustLandSurface.tsx',
    'src/modules/Crust/presentations/components/CrustLandBands.tsx',
    'src/modules/Crust/presentations/components/CrustStyleScreen.tsx',
    'src/modules/Crust/presentations/components/CrustFieldScreen.tsx',
    'src/modules/Crust/presentations/components/CrustDitherScreen.tsx',
    'src/modules/Crust/presentations/helpers/crustScreenInk.ts',
    'src/modules/Crust/presentations/helpers/crustPictureLabels.ts',
]
    .map((path) => readFileSync(resolve(process.cwd(), path), 'utf8'))
    .join('\n');
const grinderPanelSource = [
    'src/modules/Grinder/presentations/views/GrinderPanel.tsx',
    'src/modules/Grinder/presentations/views/grinderPanel/GrinderPanelPrimitives.tsx',
    'src/modules/Grinder/presentations/views/grinderPanel/GrinderToneControls.tsx',
    'src/modules/Grinder/presentations/views/grinderPanel/GrinderStatusStrip.tsx',
    'src/modules/Grinder/presentations/views/grinderPanel/GrinderBrowserSection.tsx',
    'src/modules/Grinder/presentations/views/grinderPanel/GrinderAmpSection.tsx',
    'src/modules/Grinder/presentations/views/grinderPanel/GrinderDriveSection.tsx',
    'src/modules/Grinder/presentations/views/grinderPanel/GrinderCabSection.tsx',
    'src/modules/Grinder/presentations/views/grinderPanel/GrinderNeuralSection.tsx',
    'src/modules/Grinder/presentations/views/grinderPanel/GrinderLabSection.tsx',
]
    .map((path) => readFileSync(resolve(process.cwd(), path), 'utf8'))
    .join('\n');
const proofChamberSource = [
    'src/modules/ProofChamber/presentations/views/ProofChamberPanel.tsx',
    'src/modules/ProofChamber/presentations/components/DecayEqPoint.tsx',
    'src/modules/ProofChamber/presentations/components/DecayScreenPicture.tsx',
    'src/modules/ProofChamber/presentations/components/SignalFlowDiagram.tsx',
    'src/modules/ProofChamber/presentations/views/ProofChamberControls.tsx',
    'src/modules/ProofChamber/presentations/views/ProofChamberPanelSections.tsx',
    'src/modules/ProofChamber/presentations/views/ProofChamberPanelTailSections.tsx',
    'src/modules/ProofChamber/presentations/views/ProofChamberPanelParts.tsx',
]
    .map((path) => readFileSync(resolve(process.cwd(), path), 'utf8'))
    .join('\n');
const tunerSource = [
    'src/modules/Tuner/presentations/views/TunerPanel.tsx',
    'src/modules/Tuner/presentations/views/TunerPanelSections.tsx',
    'src/modules/Tuner/presentations/views/presentPitch.ts',
    'src/modules/Tuner/presentations/components/NeedleDisplay.tsx',
    'src/modules/Tuner/presentations/components/StrobeDisplay.tsx',
    'src/modules/Tuner/presentations/components/HistoryGraph.tsx',
    'src/modules/Tuner/presentations/components/PolyDisplay.tsx',
    'src/modules/Tuner/presentations/components/needlePainter.ts',
    'src/modules/Tuner/presentations/components/strobePainter.ts',
    'src/modules/Tuner/presentations/components/historyGraphModel.ts',
    'src/modules/Tuner/presentations/components/historyGraphPainter.ts',
    'src/modules/Tuner/presentations/components/polyDisplayModel.ts',
    'src/modules/Tuner/presentations/hooks/useTunerPanel.ts',
    'src/modules/Tuner/presentations/hooks/useTunerScaleImport.ts',
]
    .map((path) => readFileSync(resolve(process.cwd(), path), 'utf8'))
    .join('\n');
const mainStyles = readStylesheet('src/styles/main.css');
const meteringSource = readFileSync(
    resolve(process.cwd(), 'src/modules/Crust/presentations/components/CrustMeteringStrip.tsx'),
    'utf8'
);
const meterColorSource = readFileSync(
    resolve(process.cwd(), 'src/modules/Crust/presentations/components/crustMeterColors.ts'),
    'utf8'
);
const lightBlock = /:root\.light\s*\{([^}]*)\}/u.exec(tokens)?.[1] ?? '';
/** Parse with the browser's scripting flag so noscript contents stay inert. */
const parseActiveHtml = (html: string): Document => {
    const parsed = document.implementation.createHTMLDocument('');
    parsed.open();
    parsed.write(html);
    parsed.close();
    return parsed;
};
const htmlThemeScriptFrom = (parsed: Document): HTMLScriptElement | null =>
    [...parsed.querySelectorAll<HTMLScriptElement>('script#sourdaw-theme')].find(
        (script) => script.namespaceURI === 'http://www.w3.org/1999/xhtml'
    ) ?? null;
const indexDocument = parseActiveHtml(indexHtml);
const findThemeScript = (html: string): HTMLScriptElement | null => htmlThemeScriptFrom(parseActiveHtml(html));
const startupThemeMatch = htmlThemeScriptFrom(indexDocument);

const entryModuleFrom = (parsed: Document): HTMLScriptElement | null =>
    [...parsed.querySelectorAll<HTMLScriptElement>('script[type="module" i][src]')].findLast(
        (script) => script.namespaceURI === 'http://www.w3.org/1999/xhtml'
    ) ?? null;
const themePrecedesEntry = (theme: HTMLScriptElement | null, entry: Element | null): boolean => {
    if (theme === null || entry === null) {
        throw new Error('Expected active theme and entry target');
    }
    const themeRoot = theme.getRootNode();
    if (themeRoot !== entry.getRootNode() || themeRoot !== theme.ownerDocument) {
        throw new Error('Theme and entry target must share one connected document');
    }
    return (theme.compareDocumentPosition(entry) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
};

const readToken = (source: string, name: string): string => {
    const value = new RegExp(`${name}:\\s*([^;]+);`, 'u').exec(source)?.[1];
    if (value === undefined) {
        throw new Error(`Missing ${name}`);
    }
    return value.trim();
};

type ThemeColorReader = (token: string) => string;

const readThemeColor = (token: string, overrides = ''): string => {
    const value = new RegExp(`${token}:\\s*([^;]+);`, 'u').exec(overrides)?.[1] ?? readToken(tokens, token);
    const alias = /^var\((--[a-z-]+)\)$/iu.exec(value.trim())?.[1];
    return alias === undefined ? value.trim() : readThemeColor(alias, overrides);
};

const readLightColor: ThemeColorReader = (token) => readThemeColor(token, lightBlock);
const readDarkColor: ThemeColorReader = (token) => readThemeColor(token);

const luminance = (hex: string): number => {
    const channels = /^#([0-9a-f]{6})$/iu.exec(hex)?.[1];
    if (channels === undefined) {
        throw new Error(`Expected a six-digit hex color, received ${hex}`);
    }
    const linear = [0, 2, 4].map((offset) => {
        const value = Number.parseInt(channels.slice(offset, offset + 2), 16) / 255;
        return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * (linear[0] ?? 0) + 0.7152 * (linear[1] ?? 0) + 0.0722 * (linear[2] ?? 0);
};

const contrast = (first: string, second: string): number => {
    const values = [luminance(first), luminance(second)].sort((a, b) => b - a);
    return ((values[0] ?? 0) + 0.05) / ((values[1] ?? 0) + 0.05);
};

const composite = (foreground: string, background: string, alpha: number): string => {
    const channel = (hex: string, offset: number): number => Number.parseInt(hex.slice(offset, offset + 2), 16);
    const channels = [1, 3, 5].map((offset) => {
        const value = Math.round(channel(foreground, offset) * alpha + channel(background, offset) * (1 - alpha));
        return value.toString(16).padStart(2, '0');
    });
    return `#${channels.join('')}`;
};

type CssColor = { color: string; alpha: number };

const parseCssColor = (value: string): CssColor => {
    const token = /^var\((--[a-z-]+)\)$/iu.exec(value.trim())?.[1];
    const resolved = token === undefined ? value.trim() : readLightColor(token);
    if (/^#[0-9a-f]{6}$/iu.test(resolved)) {
        return { color: resolved, alpha: 1 };
    }
    const rgba = /^rgba\(\s*(\d+),\s*(\d+),\s*(\d+),\s*([\d.]+)\)$/u.exec(resolved);
    if (rgba !== null) {
        return {
            color: `#${rgba
                .slice(1, 4)
                .map((channel) => Number(channel).toString(16).padStart(2, '0'))
                .join('')}`,
            alpha: Number(rgba[4]),
        };
    }
    throw new Error(`Unsupported CSS color: ${value}`);
};

const utilityBlock = (utility: string): string =>
    new RegExp(`@utility ${utility}\\s*\\{([\\s\\S]*?)\\n\\}`, 'u').exec(mainStyles)?.[1] ?? '';

/** The surfaces the label of an on key sits on in Light: the floor, its resting face and its lit one. */
const litKeySurfaces = () => [
    tokenColor('light', '--color-recess-floor'),
    ...gradientSurfaces('light', 'daw-key'),
    litKeySurface('light'),
];

const renderActiveChip = (tone: 'amber' | 'cyan' | 'peach' | 'steel') => {
    const markup = renderToStaticMarkup(createElement(DawPluginChip, { active: true, tone }, tone));
    const chip = parseActiveHtml(markup).querySelector('button');
    const foreground = chip === null ? undefined : textColor('light', 'text-text-primary', chip);
    if (chip === null || foreground === undefined || !chip.classList.contains('text-text-primary')) {
        throw new Error(`Missing rendered active-chip label colour for ${tone}`);
    }
    // The surfaces a caller measures are read from the key utility, so nothing else may paint behind the label:
    // the lamp is a dot before it, whose tone class only names a colour.
    expect(backgroundPaint(chip)).toEqual(['daw-lamp', 'daw-key-on', 'daw-lamp-tone']);
    return { foreground };
};

type MainWindowStops = {
    windowTop: string;
    windowAccentFade: string;
    windowBottom: string;
};

const mainWindowStops = (utility: string, readColor: ThemeColorReader = readLightColor): MainWindowStops => {
    const windowBlock = utilityBlock(utility);
    const rgbaLayers = Array.from(
        windowBlock.matchAll(/rgba\(\s*(\d+),\s*(\d+),\s*(\d+),\s*([\d.]+)\)/gu),
        (match) => ({
            color: `#${match
                .slice(1, 4)
                .map((channel) => Number(channel).toString(16).padStart(2, '0'))
                .join('')}`,
            alpha: Number(match[4]),
        })
    );
    const [topWhite, bottomWhite, topAccent] = rgbaLayers;
    const fadeEndpoint = Number(/transparent\s+([\d.]+)%/u.exec(windowBlock)?.[1]);
    if (
        topWhite === undefined ||
        bottomWhite === undefined ||
        topAccent === undefined ||
        !Number.isFinite(fadeEndpoint)
    ) {
        throw new Error(`Missing ${utility} gradient layers or accent fade endpoint`);
    }
    const panelInset = readColor('--color-bg-panelInset');
    const fadeWhiteAlpha = topWhite.alpha + (bottomWhite.alpha - topWhite.alpha) * (fadeEndpoint / 100);
    const overPanel = (white: { color: string; alpha: number }, accentAlpha: number): string =>
        composite(white.color, composite(topAccent.color, panelInset, accentAlpha), white.alpha);
    return {
        windowTop: overPanel(topWhite, topAccent.alpha),
        windowAccentFade: overPanel({ color: topWhite.color, alpha: fadeWhiteAlpha }, 0),
        windowBottom: overPanel(bottomWhite, 0),
    };
};

const grinderWindowStops = (readColor: ThemeColorReader = readLightColor): MainWindowStops =>
    mainWindowStops('grinder-window', readColor);

const grinderFaceplateStops = (readColor: ThemeColorReader = readLightColor): Record<string, string> => {
    const layers = Array.from(
        utilityBlock('grinder-faceplate').matchAll(/rgba\(\s*\d+,\s*\d+,\s*\d+,\s*[\d.]+\)/gu),
        (match) => parseCssColor(match[0])
    );
    const [topWhite, bottomWhite, accent] = layers;
    if (topWhite === undefined || bottomWhite === undefined || accent === undefined) {
        throw new Error('Missing Grinder faceplate gradient layers');
    }
    const raised = readColor('--color-bg-panelRaised');
    const panel = readColor('--color-bg-panel');
    return {
        faceplateTop: composite(topWhite.color, composite(accent.color, raised, accent.alpha), topWhite.alpha),
        faceplateBottom: composite(bottomWhite.color, panel, bottomWhite.alpha),
    };
};

describe('semantic light theme', () => {
    it('keeps Automation labels, counts, icons, and empty states opaque on every floating-surface stop', () => {
        const markup = renderToStaticMarkup(createElement(DawEyebrowLabel, null, 'Add parameter'));
        const eyebrow = parseActiveHtml(markup).querySelector('span');
        expect(eyebrow).not.toBeNull();
        expect(eyebrow?.getAttribute('class')).toContain('text-text-tertiary');
        expect(eyebrow?.getAttribute('class')).not.toContain('text-text-tertiary/');
        expect(automationSource).not.toMatch(/\btext-muted-foreground\/\d+/u);

        const tertiary = readLightColor('--color-text-tertiary');
        for (const background of surfaceBackdrops('light', 'daw-floating-surface')) {
            expect(contrast(tertiary, background), `Automation tertiary text on ${background}`).toBeGreaterThanOrEqual(
                4.5
            );
        }
    });

    it('keeps every Bacteria text role opaque and readable on every real Light window stop', () => {
        for (const { path, source } of bacteriaSources) {
            expect(source, `${path} alpha-reduced text`).not.toMatch(
                /\btext-(?:foreground|muted-foreground|\[var\(--color-[a-z-]+\)\]|rose-400)\/\d+/u
            );
            expect(source, `${path} raw Light-unaware text`).not.toMatch(/\btext-(?:rose-400|white)\b/u);
        }
        const modulationSource = bacteriaSources.find(({ path }) => path.endsWith('ModulationDock.tsx'))?.source ?? '';
        const crossoverSource = bacteriaSources.find(({ path }) => path.endsWith('CrossoverDisplay.tsx'))?.source ?? '';
        expect(modulationSource).toContain('color: source.textColor');
        expect(modulationSource).toContain("source?.textColor ?? 'var(--color-text-primary)'");
        expect(modulationSource).not.toContain('text-[6px] opacity-50');
        expect(crossoverSource).not.toContain('style={{ color: BAND_BORDER_COLORS');

        const stops = mainWindowStops('bacteria-window');
        for (const token of [
            '--color-text-primary',
            '--color-text-secondary',
            '--color-accent-mint',
            '--color-accent-rose',
            '--color-accent-orange',
            '--color-accent-lavender',
            '--color-accent-steel',
            '--color-accent-amber',
        ]) {
            const foreground = readLightColor(token);
            for (const [stop, background] of Object.entries(stops)) {
                expect(contrast(foreground, background), `${token} on Bacteria ${stop}`).toBeGreaterThanOrEqual(4.5);
            }
        }
    });

    it('overrides the complete surface and text hierarchy and declares native control color scheme', () => {
        for (const name of [
            '--surface-deep',
            '--surface-base',
            '--surface-default',
            '--surface-raised',
            '--surface-overlay',
            '--surface-dialog',
            '--color-bg-well',
            '--color-bg-recess',
            '--color-bg-panelInset',
            '--color-text-primary',
            '--color-text-secondary',
            '--color-text-tertiary',
            '--color-text-disabled',
        ]) {
            expect(readToken(lightBlock, name)).toMatch(/^#[0-9a-f]{6}$/iu);
        }
        expect(lightBlock).toContain('color-scheme: light;');
    });

    it.each([
        '--surface-deep',
        '--surface-base',
        '--surface-default',
        '--surface-raised',
        '--surface-overlay',
        '--surface-dialog',
    ])('keeps primary, secondary and tertiary text at 4.5:1 on %s', (surface) => {
        for (const text of ['--color-text-primary', '--color-text-secondary', '--color-text-tertiary']) {
            expect(contrast(readToken(lightBlock, text), readToken(lightBlock, surface))).toBeGreaterThanOrEqual(4.5);
        }
    });

    it('loads the prepaint theme before the startup main and entry module without blocking either', () => {
        expect(startupThemeMatch?.getAttribute('src')).toBe('/themePrepaint.js');
        // An absent or non-JavaScript type can suppress execution. Async lets
        // the parser reach the static startup markup; the hidden root and the
        // script's insertion observer still prevent an unthemed first paint.
        expect(startupThemeMatch?.getAttribute('type')?.toLowerCase()).toBe('text/javascript');
        expect(startupThemeMatch?.getAttribute('type')?.toLowerCase()).not.toBe('module');
        expect(startupThemeMatch?.hasAttribute('async')).toBe(true);
        expect(startupThemeMatch?.hasAttribute('defer')).toBe(false);
        expect(startupThemeMatch?.textContent?.trim()).toBe('');
        expect(themePrecedesEntry(startupThemeMatch, indexDocument.getElementById('entry-startup'))).toBe(true);
        expect(themePrecedesEntry(startupThemeMatch, entryModuleFrom(indexDocument))).toBe(true);
        expect(indexHtml).toContain(':root.light');
    });

    it('detects reversed real theme and entry tags in one connected document', () => {
        const themeTag = '<script id="sourdaw-theme" type="text/javascript" src="/themePrepaint.js" async></script>';
        const entryTag = '<script id="sourdaw-entry" type="module" src="/src/app/main.tsx"></script>';
        expect(indexHtml).toContain(themeTag);
        expect(indexHtml).toContain(entryTag);
        const reversedHtml = indexHtml
            .replace(themeTag, '__THEME_TAG__')
            .replace(entryTag, themeTag)
            .replace('__THEME_TAG__', entryTag);
        const reversedDocument = parseActiveHtml(reversedHtml);

        expect(themePrecedesEntry(htmlThemeScriptFrom(reversedDocument), entryModuleFrom(reversedDocument))).toBe(
            false
        );
        expect(() => themePrecedesEntry(startupThemeMatch, entryModuleFrom(parseActiveHtml(indexHtml)))).toThrow(
            'one connected document'
        );
    });

    it.each([
        {
            name: 'commented-out markup',
            html: '<!-- <script id="sourdaw-theme" type="text/javascript" src="/themePrepaint.js"></script> -->',
        },
        {
            name: 'a scripting-inert head noscript ancestor',
            html: '<head><noscript><script id="sourdaw-theme" type="text/javascript" src="/themePrepaint.js"></script></noscript></head>',
        },
        {
            name: 'a scripting-inert body noscript ancestor',
            html: '<body><noscript><script id="sourdaw-theme" type="text/javascript" src="/themePrepaint.js"></script></noscript></body>',
        },
        {
            name: 'an SVG script',
            html: '<svg><script id="sourdaw-theme" type="text/javascript" src="/themePrepaint.js"></script></svg>',
        },
    ])('does not accept $name as active markup', ({ html }) => {
        expect(findThemeScript(html)).toBeNull();
        expect(findThemeScript(indexHtml)).not.toBeNull();
    });

    const renderedPlaceholderClass = ({
        variant = 'default',
        inputClassName,
    }: {
        variant?: 'default' | 'ghost';
        inputClassName?: string;
    } = {}): string => {
        const markup = renderToStaticMarkup(
            createElement(DawSearchInput, { value: '', onChange: () => undefined, variant, inputClassName })
        );
        const input = parseActiveHtml(markup).querySelector('input');
        if (input === null) {
            throw new Error('Expected the real search input to render');
        }
        const placeholderClass = (input.getAttribute('class') ?? '')
            .split(/\s+/u)
            .findLast((name) => name.startsWith('placeholder:text-'));
        if (placeholderClass === undefined) {
            throw new Error('Missing final search placeholder foreground class');
        }
        return placeholderClass;
    };

    const PLACEHOLDER_FOREGROUND_TOKENS = new Map<string, string>([
        ['muted-foreground', '--color-muted-foreground'],
        ['text-primary', '--color-text-primary'],
        ['text-tertiary', '--color-text-tertiary'],
    ]);

    const placeholderColor = (
        placeholderClass: string,
        background: string,
        readColor: ThemeColorReader = readLightColor
    ): string => {
        const match = /^placeholder:text-(muted-foreground|text-primary|text-tertiary)(?:\/(\d+))?$/u.exec(
            placeholderClass
        );
        if (match === null) {
            throw new Error(`Unsupported search placeholder foreground: ${placeholderClass}`);
        }
        const group = match[1];
        if (group === undefined) {
            throw new Error(`Missing search placeholder foreground group: ${placeholderClass}`);
        }
        const token = PLACEHOLDER_FOREGROUND_TOKENS.get(group);
        if (token === undefined) {
            throw new Error(`Unmapped search placeholder foreground: ${placeholderClass}`);
        }
        const foreground = readColor(token);
        return match[2] === undefined ? foreground : composite(foreground, background, Number(match[2]) / 100);
    };

    it('keeps the shared default search placeholder opaque and readable on its recess floor', () => {
        const placeholderClass = renderedPlaceholderClass();
        expect(placeholderClass).toBe('placeholder:text-text-tertiary');

        const background = readLightColor('--color-recess-floor');
        expect(contrast(placeholderColor(placeholderClass, background), background)).toBeGreaterThanOrEqual(4.5);
    });

    it('keeps the Browser search placeholder opaque and readable on its recess floor', () => {
        const browserSource = readFileSync(
            resolve(process.cwd(), 'src/modules/ContentBrowser/presentations/views/Sidebar.tsx'),
            'utf8'
        );
        const searchRoute = /<DawSearchInput\b[^>]*placeholder="Search"[^>]*\/>/u.exec(browserSource)?.[0] ?? '';
        expect(searchRoute).toContain('placeholder="Search"');
        expect(searchRoute).not.toContain('variant="ghost"');
        const routeInputClass = /\binputClassName="([^"]*)"/u.exec(searchRoute)?.[1];
        const placeholderClass = renderedPlaceholderClass({ inputClassName: routeInputClass });
        expect(placeholderClass).toBe('placeholder:text-text-tertiary');

        const background = readLightColor('--color-recess-floor');
        expect(contrast(placeholderColor(placeholderClass, background), background)).toBeGreaterThanOrEqual(4.5);
    });

    const controlForeground = (
        foregroundClass: string,
        background: string,
        readColor: ThemeColorReader = readLightColor
    ): string => {
        const match =
            /^(?:placeholder:)?text-(white|muted-foreground|text-primary|text-disabled|text-tertiary)(?:\/(\d+))?$/u.exec(
                foregroundClass
            );
        if (match === null) {
            throw new Error(`Unsupported control foreground: ${foregroundClass}`);
        }
        const foreground = match[1] === 'white' ? '#ffffff' : readColor(`--color-${match[1]}`);
        return match[2] === undefined ? foreground : composite(foreground, background, Number(match[2]) / 100);
    };

    const diagramTitleClasses = (titleClassName?: string): string[] => {
        const markup = renderToStaticMarkup(createElement(DawDiagramFrame, { title: 'Signal flow', titleClassName }));
        const title = [...parseActiveHtml(markup).querySelectorAll('span')].find(
            (span) => span.textContent === 'Signal flow'
        );
        if (title === undefined) {
            throw new Error('Expected the diagram title to render');
        }
        return (title.getAttribute('class') ?? '').split(/\s+/u).filter(Boolean);
    };

    const dawRecessStops = (readColor: ThemeColorReader = readLightColor): Record<string, string> => ({
        floor: readColor('--color-recess-floor'),
    });

    it('keeps diagram titles readable on both real header stops and preserves caller overrides', () => {
        const titleClasses = diagramTitleClasses();
        const foregroundClass = titleClasses.findLast((name) =>
            /^text-(?:white|muted-foreground|text-primary)(?:\/\d+)?$/u.test(name)
        );
        if (foregroundClass === undefined) {
            throw new Error('Missing final diagram title foreground');
        }
        const stopTokens = Array.from(
            utilityBlock('daw-header-band').matchAll(/var\((--[a-z-]+)\)\s+(?:0|100)%/giu),
            (match) => match[1]
        );
        expect(stopTokens).toEqual(['--surface-plate-top', '--surface-base']);
        for (const readColor of [readDarkColor, readLightColor]) {
            for (const token of stopTokens) {
                const background = readColor(token ?? '');
                const foreground = controlForeground(foregroundClass, background, readColor);
                expect(contrast(foreground, background)).toBeGreaterThanOrEqual(4.5);
            }
        }
        expect(foregroundClass).toBe('text-muted-foreground');

        const overrideClasses = diagramTitleClasses('text-text-primary');
        expect(overrideClasses).toContain('text-text-primary');
        expect(overrideClasses).not.toContain('text-muted-foreground');
    });

    it('keeps compact textarea placeholders opaque and readable on their actual inset surface', () => {
        const markup = renderToStaticMarkup(createElement(DawCompactTextarea, { placeholder: 'Track notes' }));
        const textarea = parseActiveHtml(markup).querySelector('textarea');
        if (textarea === null) {
            throw new Error('Expected the compact textarea to render');
        }
        const classes = (textarea.getAttribute('class') ?? '').split(/\s+/u).filter(Boolean);
        expect(classes).toContain('daw-recess');
        const foregroundClass = classes.findLast((name) => name.startsWith('placeholder:text-'));
        if (foregroundClass === undefined) {
            throw new Error('Missing final compact textarea placeholder foreground');
        }
        expect(foregroundClass).toBe('placeholder:text-text-tertiary');
        for (const [stop, background] of Object.entries(dawRecessStops())) {
            const placeholderForeground = controlForeground(foregroundClass, background);
            expect(
                contrast(placeholderForeground, background),
                `Compact textarea placeholder on ${stop}: ${placeholderForeground} over ${background}`
            ).toBeGreaterThanOrEqual(4.5);
        }
    });

    it.each([
        { theme: 'Dark', readColor: readDarkColor },
        { theme: 'Light', readColor: readLightColor },
    ])('keeps the $theme compact checkbox in its recess with a visible choice mark on every stop', ({ readColor }) => {
        const markup = renderToStaticMarkup(createElement(DawCompactCheckbox, { defaultChecked: true }));
        const checkbox = parseActiveHtml(markup).querySelector('input');
        if (checkbox === null) {
            throw new Error('Expected the compact checkbox to render');
        }
        const classes = (checkbox.getAttribute('class') ?? '').split(/\s+/u).filter(Boolean);
        expect(classes).toContain('daw-choice-box');

        // The checked mark is non-text UI, so WCAG 1.4.11 asks for 3:1 against every stop it sits on.
        const mark = readColor('--color-choice');
        for (const [stop, background] of Object.entries(dawRecessStops(readColor))) {
            expect(
                contrast(mark, background),
                `Compact checkbox mark on ${stop}: ${mark} over ${background}`
            ).toBeGreaterThanOrEqual(3);
        }
    });

    it.each([
        { theme: 'Dark', readColor: readDarkColor },
        { theme: 'Light', readColor: readLightColor },
    ])('keeps $theme input placeholders readable and subordinate on every inset stop', ({ readColor }) => {
        const markup = renderToStaticMarkup(createElement(Input, { placeholder: 'Buffer size' }));
        const input = parseActiveHtml(markup).querySelector('input');
        if (input === null) {
            throw new Error('Expected the shared input to render');
        }
        const classes = (input.getAttribute('class') ?? '').split(/\s+/u).filter(Boolean);
        expect(classes).toContain('daw-recess');
        expect(classes).toContain('text-text-primary');
        const foregroundClass = classes.findLast((name) => name.startsWith('placeholder:text-'));
        if (foregroundClass === undefined) {
            throw new Error('Missing final shared input placeholder foreground');
        }
        expect(foregroundClass).toBe('placeholder:text-text-tertiary');

        const enteredForeground = readColor('--color-text-primary');
        for (const [stop, background] of Object.entries(dawRecessStops(readColor))) {
            const placeholderForeground = placeholderColor(foregroundClass, background, readColor);
            expect(placeholderForeground).not.toBe(enteredForeground);
            expect(
                contrast(placeholderForeground, background),
                `Shared input placeholder on ${stop}: ${placeholderForeground} over ${background}`
            ).toBeGreaterThanOrEqual(4.5);
        }
    });

    it('keeps Preferences setting names and captions readable on the dialog’s actual composite surface', () => {
        const preferencesSource = readFileSync(
            resolve(process.cwd(), 'src/modules/Preferences/presentations/views/PreferencesDialog.tsx'),
            'utf8'
        );
        const dialogSource = readFileSync(resolve(process.cwd(), 'src/components/ui/dialog.tsx'), 'utf8');
        const settingRowSource = readFileSync(resolve(process.cwd(), 'src/components/daw/DawSettingRow.tsx'), 'utf8');
        expect(preferencesSource).toMatch(/<DialogContent\b[^>]*\bsize="workspace"/u);
        const workspaceClass = /workspace:\s*'([^']*)'/u.exec(dialogSource)?.[1] ?? '';
        expect(workspaceClass).not.toContain('bg-surface-raised');
        const sheetClass = /\bsheet:\s*'([^']*)'/u.exec(dialogSource)?.[1] ?? '';
        expect(sheetClass).toContain('daw-floating-surface');
        const bodyClass = /<DawDialogBody\b[^>]*className="([^"]*)"/u.exec(preferencesSource)?.[1] ?? '';
        expect(bodyClass, 'the Preferences body paints no fill of its own').not.toMatch(/\bbg-surface-/u);
        const nameClass = /<span className="([^"]*)">\{label\}<\/span>/u.exec(settingRowSource)?.[1];
        const captionClass = /\{caption \? \(\s*<div className="([^"]*)">/u.exec(settingRowSource)?.[1];
        expect(nameClass?.split(' '), 'a setting name is opaque and calm').toContain('text-text-secondary');
        expect(captionClass?.split(' '), 'a caption is opaque').toContain('text-text-tertiary');

        for (const theme of ['dark', 'light'] as const) {
            const readColor = theme === 'dark' ? readDarkColor : readLightColor;
            for (const token of ['--color-text-secondary', '--color-text-tertiary']) {
                for (const sheet of surfaceBackdrops(theme, 'daw-floating-surface')) {
                    expect(contrast(readColor(token), sheet), `${token} on ${sheet}`).toBeGreaterThanOrEqual(4.5);
                }
            }
        }
    });

    it.each([
        { theme: 'Dark', readColor: readDarkColor },
        { theme: 'Light', readColor: readLightColor },
    ])(
        'keeps the $theme Grinder search placeholder readable and subordinate on every faceplate stop',
        ({ readColor }) => {
            const grinderSource = grinderPanelSource;
            const searchRoute =
                /<DawSearchInput\b[^>]*placeholder="Search presets"[^>]*\/>/u.exec(grinderSource)?.[0] ?? '';
            expect(searchRoute).toContain('aria-label="Search Grinder presets"');
            expect(searchRoute).toContain('variant="ghost"');
            expect(grinderSource).toMatch(/className="grinder-faceplate[^"]*"\s*>\s*<DawSearchInput/u);
            const wellAlphaSource = /bg-black\/(\d+)/u.exec(searchRoute)?.[1];
            expect(wellAlphaSource).toBeDefined();

            const routeInputClass = /\binputClassName="([^"]*)"/u.exec(searchRoute)?.[1];
            const effectivePlaceholderClass = renderedPlaceholderClass({
                variant: 'ghost',
                inputClassName: routeInputClass,
            });
            expect(effectivePlaceholderClass).toBe('placeholder:text-text-primary/85');

            const enteredForeground = readColor('--color-text-primary');
            for (const [stop, windowBackground] of Object.entries(grinderFaceplateStops(readColor))) {
                const background = composite('#000000', windowBackground, Number(wellAlphaSource) / 100);
                const placeholderForeground = placeholderColor(effectivePlaceholderClass, background, readColor);
                expect(placeholderForeground).not.toBe(enteredForeground);
                expect(
                    contrast(placeholderForeground, background),
                    `Search presets on ${stop}: ${placeholderForeground} over ${background}`
                ).toBeGreaterThanOrEqual(4.5);
            }
        }
    );

    it.each(THEMES)('keeps the Crust fader captions and values readable on the window sheet in %s', (theme) => {
        // Captions are muted and figures full ink, both opaque, and nothing else is tinted.
        expect(textColourClasses(crustFaderRowSource)).toEqual(['text-foreground', 'text-muted-foreground']);
        expect(textColourClasses(crustPanelSource)).toEqual(['text-foreground']);
        const captions = crustFaderRowSource.matchAll(/<span className="text-muted-foreground">([^<]+)<\/span>/gu);
        expect(Array.from(captions, (match) => match[1])).toEqual(['Push', 'Ceiling']);
        expect(crustFaderRowSource).toContain('<span className="text-foreground">{pushText}</span>');
        expect(crustFaderRowSource).toMatch(
            /<span className="[^"]*\btext-foreground">\s*<Input\b[\s\S]*?<span>dBTP<\/span>/u
        );
        // The typed ceiling takes the ink of the line it stands in.
        const field = parseActiveHtml(renderToStaticMarkup(createElement(Input, { variant: 'inline' })));
        expect(field.querySelector('input')?.classList.contains('text-inherit')).toBe(true);
        expect(crustFaderRowSource).not.toMatch(/\bopacity-\d/u);

        // The rows paint no ground, nor does the view that holds them, so they lie on the window's sheet.
        for (const source of [crustFaderRowSource, readCrustPresentation('components/CrustLimiterView.tsx')]) {
            expect(source).not.toMatch(/\bbg-|-faceplate\b|-window\b|\bdaw-/u);
        }
        const readColor = theme === 'light' ? readLightColor : readDarkColor;
        for (const token of ['--color-muted-foreground', '--color-foreground']) {
            const foreground = readColor(token);
            for (const background of surfaceBackdrops(theme, 'daw-floating-surface')) {
                expect(contrast(foreground, background), `${token} on ${background}`).toBeGreaterThanOrEqual(4.5);
            }
        }
    });

    it('keeps every Crust gain text state readable on both real gradient stops', () => {
        expect(gainSource).toContain("let valueColor = 'var(--color-text-primary)';");
        expect(gainSource).toContain("valueColor = 'var(--color-state-warning)';");
        expect(gainSource).toContain("valueColor = 'var(--color-state-danger)';");

        const secondary = readToken(lightBlock, '--color-text-secondary');
        for (const label of ['Gain', '0', 'dB']) {
            const labelClass = new RegExp(`<span className="([^"]*)">${label}</span>`, 'u').exec(gainSource)?.[1] ?? '';
            expect(labelClass, `${label} semantic role`).toContain('text-muted-foreground');
            expect(labelClass, `${label} opaque role`).not.toContain('text-muted-foreground/');
        }

        for (const surface of ['--surface-base', '--surface-default']) {
            const background = readToken(lightBlock, surface);
            expect(contrast(secondary, background), `Gain labels on ${surface}`).toBeGreaterThanOrEqual(4.5);
            for (const { stateToken, colorToken } of [
                { stateToken: '--color-text-primary', colorToken: '--color-text-primary' },
                { stateToken: '--color-state-warning', colorToken: '--color-state-warning' },
                { stateToken: '--color-state-danger', colorToken: '--color-accent-red' },
            ]) {
                expect(
                    contrast(readToken(lightBlock, colorToken), background),
                    `${stateToken} on ${surface}`
                ).toBeGreaterThanOrEqual(4.5);
            }
        }
    });

    it.each(THEMES)('keeps the Crust limiter view text opaque and readable on the window sheet in %s', (theme) => {
        for (const source of crustLimiterViewSources) {
            expect(source).not.toMatch(
                /\btext-(?:muted-foreground|foreground|text-[a-z]+|\[var\(--color-[a-z-]+\)\])\/\d+/u
            );
        }
        // Headings are primary ink and the quiet notes tertiary; the view uses no other ink step.
        const viewSource = crustLimiterViewSources.join('\n');
        const colours = viewSource.match(/\btext-(?:muted-foreground|foreground|text-[a-z]+)\b/gu);
        expect([...new Set(colours)].toSorted()).toEqual(['text-text-primary', 'text-text-tertiary']);

        const readColor = theme === 'light' ? readLightColor : readDarkColor;
        for (const token of ['--color-text-primary', '--color-text-tertiary']) {
            const foreground = readColor(token);
            for (const background of surfaceBackdrops(theme, 'daw-floating-surface')) {
                expect(contrast(foreground, background), `${token} on ${background}`).toBeGreaterThanOrEqual(4.5);
            }
        }
    });

    it.each(THEMES)('keeps the Crust wall screen captions and figures readable on the screen in %s', (theme) => {
        // Captions take the screen's label ink, figures full ink or the reduction's amber, all opaque.
        expect(textColourClasses(crustWallScreenSource)).toEqual([
            'text-foreground',
            'text-screen-label',
            'text-screen-reduction',
        ]);
        expect(crustWallScreenSource).not.toMatch(/\bopacity-\d/u);
        const readouts = crustWallScreenSource.matchAll(/<Readout label="([^"]+)">/gu);
        expect(Array.from(readouts, (match) => match[1])).toEqual([
            'Over target',
            'Loudness range',
            'Shaved off',
            'True peak',
        ]);
        expect(crustWallScreenSource).toContain('<dt id={labelId}>{label}</dt>');

        // Nothing but the screen and its own colour lies behind any of them.
        const grounds = crustWallScreenSource.match(/\bbg-[a-z-]+|\bdaw-[a-z-]+/gu);
        expect([...new Set(grounds)].toSorted()).toEqual(['bg-screen', 'daw-screen']);
        expect(utilityBlock('daw-screen')).toContain('background-color: var(--color-screen);');

        const bed = readThemeToken(theme, '--color-screen');
        const readColor = theme === 'light' ? readLightColor : readDarkColor;
        for (const { token, foreground } of [
            { token: '--color-screen-label', foreground: readThemeToken(theme, '--color-screen-label') },
            { token: '--color-foreground', foreground: readColor('--color-foreground') },
            { token: '--color-screen-reduction', foreground: readThemeToken(theme, '--color-screen-reduction') },
        ]) {
            expect(contrast(foreground, bed), `${token} on ${bed}`).toBeGreaterThanOrEqual(4.5);
        }
    });

    it.each(THEMES)('keeps the Crust Routing and Target text dim, opaque and readable in %s', (theme) => {
        for (const source of [crustRoutingSource, crustTargetMenuSource]) {
            expect(source).not.toMatch(
                /\btext-(?:muted-foreground|foreground|text-[a-z]+|\[var\(--color-[a-z-]+\)\])\/\d+/u
            );
        }
        // Every colour these two set on their own text is the one dim colour.
        for (const source of [crustRoutingSource, crustTargetMenuSource]) {
            const colours = source.match(/\btext-(?:muted-foreground|foreground|text-[a-z]+)\b/gu);
            expect([...new Set(colours)]).toEqual(['text-text-tertiary']);
        }

        // The Routing view, Target and its list all lie on the window's own sheet, so the panel's root
        // must paint no ground of its own.
        const panelRoot = /<div className="([^"]*@container[^"]*)">/u.exec(crustPanelSource)?.[1] ?? '';
        expect(panelRoot).toContain('@container');
        expect(panelRoot).not.toMatch(/\bbg-|-faceplate\b|-window\b|\bdaw-/u);

        const readColor = theme === 'light' ? readLightColor : readDarkColor;
        const backgrounds = [...surfaceBackdrops(theme, 'daw-floating-surface'), readColor('--color-accent')];
        for (const token of ['--color-text-tertiary', '--color-text-secondary']) {
            const foreground = readColor(token);
            for (const background of backgrounds) {
                expect(contrast(foreground, background), `${token} on ${background}`).toBeGreaterThanOrEqual(4.5);
            }
        }
    });

    it.each(THEMES)('keeps the Crust style rows and bands display readable in %s', (theme) => {
        for (const source of [crustCurveRowsSource, crustBandsDisplaySource]) {
            expect(source).not.toMatch(/\btext-(?:[a-z-]+|\[var\(--color-[a-z-]+\)\])\/\d+/u);
        }
        expect(crustCurveRowsSource).toContain('stroke-screen-reduction');
        expect(crustCurveRowsSource).toContain('stroke-choice-idle');
        expect(crustBandsDisplaySource).toContain('daw-screen');
        expect(crustBandsDisplaySource).toContain('text-screen-label');

        const fill = readColour(theme, 'var(--color-choice-fill)');
        const hoverFill = readColour(theme, 'var(--color-choice-fill-hover)');
        for (const sheet of surfaceBackdrops(theme, 'daw-floating-surface')) {
            const chosenRow = composite(fill.hex, sheet, fill.alpha);
            const hoveredRow = composite(hoverFill.hex, sheet, hoverFill.alpha);
            for (const [token, ground, floor] of [
                ['--color-choice-idle', sheet, 4.5],
                ['--color-choice', hoveredRow, 4.5],
                ['--color-choice', chosenRow, 4.5],
                ['--color-screen-reduction', chosenRow, 3],
            ] as const) {
                expect(contrast(readThemeToken(theme, token), ground), `${token} on ${ground}`).toBeGreaterThanOrEqual(
                    floor
                );
            }
        }
        expect(
            contrast(readThemeToken(theme, '--color-screen-label'), readThemeToken(theme, '--color-screen'))
        ).toBeGreaterThanOrEqual(4.5);
    });

    it.each(THEMES)('keeps the Crust Routing pictures readable on their screens in %s', (theme) => {
        expect(crustRoutingPictureSource).toContain('daw-screen');
        expect(crustRoutingPictureSource).not.toMatch(/\b(?:text|fill|stroke)-[a-z][a-z-]*\/\d+/u);
        expect(crustRoutingPictureSource).not.toMatch(/\b(?:blur-|backdrop-|drop-shadow|mix-blend-)|<filter\b/u);

        const bed = readThemeToken(theme, '--color-screen');
        for (const token of ['--color-screen-label', '--color-text-primary', '--color-screen-reduction']) {
            expect(contrast(readThemeToken(theme, token), bed), `${token} text`).toBeGreaterThanOrEqual(4.5);
        }
        for (const token of ['--color-choice-idle', '--color-screen-reference', '--color-border-focus']) {
            expect(contrast(readThemeToken(theme, token), bed), `${token} mark`).toBeGreaterThanOrEqual(3);
        }

        const bands = ['coral', 'pink', 'lavender', 'indigo', 'steel'].map((part) => `--color-part-${part}`);
        const text = readThemeToken(theme, '--color-text-primary');
        for (const token of [...bands, '--color-device-crust']) {
            const band = readThemeToken(theme, token);
            expect(crustRoutingPictureSource).toContain(`var(${token})`);
            expect(contrast(band, bed), `${token} mark`).toBeGreaterThanOrEqual(3);

            // A band's figure can lie where two bands' fills cross, at their strongest.
            const crossed = composite(band, composite(band, bed, 0.24), 0.24);
            expect(contrast(text, crossed), `figure over ${token}`).toBeGreaterThanOrEqual(4.5);
        }
    });

    it('keeps the shared choice row detail text opaque', () => {
        const choiceRowSource = readFileSync(
            resolve(process.cwd(), 'src/components/daw/DawPluginChoiceRow.tsx'),
            'utf8'
        );
        const detailClass = /<span className="([^"]*)">\{detail\}<\/span>/u.exec(choiceRowSource)?.[1] ?? '';
        expect(detailClass).toContain('text-muted-foreground');
        expect(detailClass).not.toMatch(/text-muted-foreground\//u);
    });

    it.each(['ghost', 'default'] as const)('keeps active %s text readable on its lit key in Light', (variant) => {
        const markup = renderToStaticMarkup(createElement(Button, { variant }, variant));
        const button = parseActiveHtml(markup).querySelector('button');
        if (button === null) {
            throw new Error(`Missing rendered ${variant} button`);
        }
        // Ghost changes its text class; a key moves the variable its one text class reads.
        const label = {
            ghost: ['text-text-secondary', 'active:text-text-primary'],
            default: [
                'text-(--key-text)',
                '[--key-text:var(--color-text-secondary)]',
                'active:[--key-text:var(--color-text-primary)]',
            ],
        }[variant];
        expect([...button.classList]).toEqual(
            expect.arrayContaining([...label, 'active:daw-key-on', 'aria-selected:daw-key-on'])
        );

        const primary = readToken(lightBlock, '--color-text-primary');
        for (const surface of litKeySurfaces()) {
            expect(contrast(primary, surface.color), `${variant} on ${surface.name}`).toBeGreaterThanOrEqual(4.5);
        }
    });

    it('keeps Crust loudness text readable on its actual raised light surface', () => {
        const meterSectionClass = /<section className=\{`([^`]*)`\}/u.exec(meteringSource)?.[1] ?? '';
        expect(meterSectionClass).toContain('bg-surface-raised');
        expect(meterSectionClass).not.toContain('bg-black');
        const background = readToken(lightBlock, '--surface-raised');
        for (const foreground of ['--color-state-play', '--color-accent-amber', '--color-accent-red']) {
            expect(contrast(readToken(lightBlock, foreground), background)).toBeGreaterThanOrEqual(4.5);
        }

        // Captions, section titles and values are small text at declared
        // alphas: their composites over the raised surface are what the
        // musician actually reads, so each must reach the 4.5:1 floor.
        const textRoles = [
            {
                attributes: ['labelClassName', 'titleClassName'],
                className: 'text-muted-foreground',
                token: '--color-text-secondary',
            },
            { attributes: ['valueClassName'], className: 'text-foreground', token: '--color-text-primary' },
        ];
        for (const { attributes, className, token } of textRoles) {
            const foreground = readToken(lightBlock, token);
            for (const attribute of attributes) {
                const alphas = Array.from(
                    meteringSource.matchAll(new RegExp(`${attribute}="[^"]*${className}/(\\d+)`, 'gu')),
                    (match) => Number(match[1])
                );
                expect(alphas.length, `${attribute} ${className} declarations`).toBeGreaterThan(0);
                for (const alpha of alphas) {
                    expect(contrast(composite(foreground, background, alpha / 100), background)).toBeGreaterThanOrEqual(
                        4.5
                    );
                }
            }
        }
    });

    it('keeps the nested neutral Crust status readable in both themes', () => {
        const markup = renderToStaticMarkup(createElement(DawPluginLed, { tone: 'neutral' }, 'Clear'));
        const neutralClasses = Array.from(parseActiveHtml(markup).querySelector('div')?.classList ?? []);
        expect(neutralClasses.filter((name) => name.startsWith('bg-'))).toEqual(['bg-surface-inset']);
        expect(neutralClasses).toContain('text-text-secondary');
        expect(neutralClasses).not.toContain('text-white');

        for (const theme of THEMES) {
            const foreground = tokenColor(theme, '--color-text-secondary');
            const background = tokenColor(theme, '--color-surface-inset');
            expect(contrast(foreground.color, background.color), theme).toBeGreaterThanOrEqual(4.5);
        }
    });

    it('keeps the plain-text Crust peak label readable on its raised surface', () => {
        const labels = Array.from(meteringSource.matchAll(/<span className="([^"]*)">(Peak)<\/span>/gu), (match) => ({
            className: match[1] ?? '',
            label: match[2],
        }));
        expect(labels.map(({ label }) => label)).toEqual(['Peak']);

        for (const { className } of labels) {
            expect(className).toContain('text-muted-foreground');
            expect(className).not.toContain('text-muted-foreground/');
        }
        for (const themeBlock of [tokens, lightBlock]) {
            const foreground = readToken(themeBlock, '--color-text-secondary');
            const background = readToken(themeBlock, '--surface-raised');
            expect(contrast(foreground, background)).toBeGreaterThanOrEqual(4.5);
        }
    });

    it('keeps normal Crust GR text readable while preserving semantic state colors', () => {
        const grTextSource = /export function grTextColor\(gr: number\): string \{([\s\S]*?)\n\}/u.exec(
            meterColorSource
        )?.[1];
        expect(grTextSource).toContain("return 'var(--color-text-primary)';");
        expect(meteringSource).toContain('const grTextColorValue = grTextColor(grDb);');
        expect(meteringSource).toContain('style={{ color: grTextColorValue }}');

        for (const themeBlock of [tokens, lightBlock]) {
            const foreground = readToken(themeBlock, '--color-text-primary');
            const background = readToken(themeBlock, '--surface-raised');
            expect(contrast(foreground, background)).toBeGreaterThanOrEqual(4.5);
        }
        const background = readToken(lightBlock, '--surface-raised');
        for (const foreground of ['--color-accent-amber', '--color-accent-orange', '--color-accent-red']) {
            expect(contrast(readToken(lightBlock, foreground), background)).toBeGreaterThanOrEqual(4.5);
        }
    });

    // A lit chip's label keeps the text colour; its tone reaches the lamp alone.
    const activeChipExpectations = [
        { tone: 'neutral', lampClass: 'daw-lamp' },
        { tone: 'amber', lampClass: '[--key-light:var(--color-accent-amber)]' },
        { tone: 'cyan', lampClass: '[--key-light:var(--color-accent-cyan)]' },
        { tone: 'peach', lampClass: '[--key-light:var(--color-accent-peach)]' },
        { tone: 'lavender', lampClass: '[--key-light:var(--color-accent-lavender)]' },
        { tone: 'mint', lampClass: '[--key-light:var(--color-accent-mint)]' },
        { tone: 'steel', lampClass: '[--key-light:var(--color-accent-steel)]' },
        { tone: 'danger', lampClass: '[--key-light:var(--color-state-danger)]' },
        { tone: 'rose', lampClass: '[--key-light:var(--color-accent-rose)]' },
        { tone: 'indigo', lampClass: '[--key-light:var(--color-accent-indigo)]' },
        { tone: 'sage', lampClass: '[--key-light:var(--color-accent-sage)]' },
        { tone: 'copper', lampClass: '[--key-light:var(--color-accent-copper)]' },
    ] as const;

    it.each(activeChipExpectations)(
        'observes the emitted $tone active-chip classes and contrast above 4.75:1',
        ({ tone, lampClass }) => {
            const expectedForeground = 'text-text-primary';
            const markup = renderToStaticMarkup(createElement(DawPluginChip, { active: true, tone }, tone));
            const chip = parseActiveHtml(markup).querySelector('button');
            const finalClasses = chip?.getAttribute('class')?.split(/\s+/u).filter(Boolean) ?? [];
            expect(finalClasses).toEqual(
                expect.arrayContaining([expectedForeground, lampClass, 'daw-lamp', 'daw-key-on'])
            );

            const foregroundClasses = finalClasses.filter(
                (name) => name.startsWith('text-') || name.includes(':text-')
            );
            expect(foregroundClasses).toEqual([expectedForeground]);
            const foreground = chip === null ? undefined : textColor('light', expectedForeground, chip);
            if (chip === null || foreground === undefined) {
                throw new Error(`Missing rendered active-chip label colour for ${tone}`);
            }
            // The chip is measured on its own key alone, which holds only while the lit key's floor
            // and every stop it is measured on are opaque: nothing behind shows.
            for (const utility of ['daw-key', 'daw-recess', 'daw-key-on']) {
                const body = new RegExp(`@utility ${utility} \\{([\\s\\S]*?)\\n\\}`, 'u').exec(mainStyles)?.[1];
                expect(body, utility).toBeDefined();
                expect(body, utility).not.toMatch(/(?<![\w-])(?:opacity|filter)\s*:/u);
                // A flat face is its one token, which the grounds below require to be opaque.
                expect(body, utility).not.toMatch(/(?<![\w-])background-color\s*:(?!\s*var\(--)/u);
            }
            for (const theme of THEMES) {
                const grounds = [flatSurface(theme, 'daw-recess'), ...gradientSurfaces(theme, 'daw-key')];
                for (const ground of grounds) {
                    expect(ground.color, `${theme} ${ground.name}`).toMatch(/^#[0-9a-f]{6}$/iu);
                }
            }

            const surfaces = [
                flatSurface('light', 'daw-recess'),
                ...gradientSurfaces('light', 'daw-key'),
                litKeySurface('light'),
            ];
            for (const surface of surfaces) {
                expect(contrast(foreground.color, surface.color), surface.name).toBeGreaterThanOrEqual(4.75);
            }
        }
    );

    it.each([
        {
            route: 'ProofChamber',
            source: proofChamberSource,
            utility: 'proof-chamber-window',
            accents: ['--color-accent-amber', '--color-accent-cyan', '--color-accent-peach', '--color-accent-lavender'],
            preservedDisplay: '[--color-screen:var(--color-card-floor)]',
            headingTone: 'text-text-name',
        },
        {
            route: 'Tuner',
            source: tunerSource,
            utility: 'scoring-window',
            accents: ['--color-accent-indigo', '--color-accent-mint', '--color-state-warning', '--color-state-danger'],
            preservedDisplay: "ctx.fillStyle = 'white';",
            headingTone: 'text-text-primary',
        },
    ])(
        'keeps $route semantic text readable on its real Light windows and nested wells',
        ({ source, utility, accents, preservedDisplay, headingTone }) => {
            expect(source).not.toMatch(/\btext-white\//u);
            expect(source).not.toMatch(/text-\[var\(--color-accent-[^\]]+\)\]\/\d+/u);
            expect(source).not.toMatch(/\btext-(?:emerald|yellow|red)-400\b/u);
            expect(source).toContain(headingTone);
            expect(source).toContain('text-text-secondary');
            expect(source).toContain(preservedDisplay);

            const foregrounds = {
                primary: readToken(lightBlock, '--color-text-primary'),
                secondary: readToken(lightBlock, '--color-text-secondary'),
            };
            for (const accent of accents) {
                expect(source).toContain(`var(${accent})`);
            }
            const stops = mainWindowStops(utility);
            for (const [stop, background] of Object.entries(stops)) {
                for (const [role, foreground] of Object.entries(foregrounds)) {
                    expect(contrast(foreground, background), `${role} on ${utility} ${stop}`).toBeGreaterThanOrEqual(
                        4.5
                    );
                }
                for (const accent of accents) {
                    expect(
                        contrast(readLightColor(accent), background),
                        `${accent} on ${utility} ${stop}`
                    ).toBeGreaterThanOrEqual(4.5);
                }
            }

            const panelInset = readToken(lightBlock, '--color-bg-panelInset');
            for (const [role, foreground] of Object.entries(foregrounds)) {
                expect(contrast(foreground, panelInset), `${role} on nested panelInset`).toBeGreaterThanOrEqual(4.5);
            }
            const blackWellAlphas = Array.from(source.matchAll(/bg-black\/(\d+)/gu), (match) => Number(match[1]));
            for (const alpha of blackWellAlphas) {
                for (const [stop, windowBackground] of Object.entries(stops)) {
                    const background = composite('#000000', windowBackground, alpha / 100);
                    expect(
                        contrast(foregrounds.primary, background),
                        `primary on ${utility} ${stop} black/${alpha} well`
                    ).toBeGreaterThanOrEqual(4.5);
                }
            }
        }
    );

    it('keeps every Tuner main-read state readable over its actual inline center glow', () => {
        const inactiveBlock =
            /if \(!isEligible\(state\)\) \{\s*return \{([\s\S]*?)\n\s*\};/u.exec(tunerSource)?.[1] ?? '';
        const toneBlock = /function describePitchTone\(cents: number\) \{([\s\S]*?)\n\}/u.exec(tunerSource)?.[1] ?? '';
        const toneClasses = [
            /toneColor: '([^']+)'/u.exec(inactiveBlock)?.[1],
            ...Array.from(toneBlock.matchAll(/toneColor: '([^']+)'/gu), (match) => match[1]),
        ];
        const glowSources = [
            /centerGlow: '([^']+)'/u.exec(inactiveBlock)?.[1],
            ...Array.from(toneBlock.matchAll(/centerGlow: '([^']+)'/gu), (match) => match[1]),
        ];
        const stateNames = ['inactive', 'active in-tune', 'active warning', 'active danger'];
        expect(toneClasses).toEqual([
            'text-text-secondary',
            'text-[var(--color-accent-mint)]',
            'text-[var(--color-state-warning)]',
            'text-[var(--color-state-danger)]',
        ]);
        expect(glowSources).toHaveLength(stateNames.length);
        expect(tunerSource).toContain(
            'background: `radial-gradient(circle at 50% 50%, ${centerGlow}, transparent 56%)`'
        );

        const secondary = readLightColor('--color-text-secondary');
        for (const [index, toneClass] of toneClasses.entries()) {
            const glowSource = glowSources[index];
            const stateName = stateNames[index];
            if (toneClass === undefined || glowSource === undefined || stateName === undefined) {
                throw new Error('Missing Tuner main-read state');
            }
            const token = /^text-\[var\((--[a-z-]+)\)\]$/u.exec(toneClass)?.[1];
            if (toneClass !== 'text-text-secondary' && token === undefined) {
                throw new Error(`Missing ${stateName} foreground token`);
            }
            const stateForeground = readLightColor(token ?? '--color-text-secondary');
            const glow = parseCssColor(glowSource);
            for (const [stop, surface] of Object.entries(mainWindowStops('scoring-window'))) {
                const background = composite(glow.color, surface, glow.alpha);
                for (const [role, foreground] of Object.entries({ state: stateForeground, secondary })) {
                    expect(
                        contrast(foreground, background),
                        `Tuner ${stateName} ${role} over centerGlow on ${stop}`
                    ).toBeGreaterThanOrEqual(4.5);
                }
            }
        }
    });

    it('keeps every Grinder plain-text route semantic and readable on its real Light surfaces', () => {
        const grinderSource = grinderPanelSource;
        const importedSource = readFileSync(
            resolve(process.cwd(), 'src/modules/Grinder/presentations/components/ImportedNeuralLibraryCard.tsx'),
            'utf8'
        );
        for (const source of [grinderSource, importedSource]) {
            expect(source).not.toMatch(/\btext-white\//u);
            expect(source).toContain('text-text-primary');
        }
        expect(grinderSource).toContain('text-text-secondary');
        expect(grinderSource).not.toMatch(/bg-black\/20 px-3 py-2\.5">\s*<div className="[^"]*text-text-secondary/u);
        expect(grinderSource).toContain('rounded-[20px] border border-white/8 bg-black/30 p-4');
        expect(grinderSource).toContain("className={`grinder-tab ${active ? 'grinder-tab-active' : ''}`}");

        const windowBlock = utilityBlock('grinder-window');
        expect(windowBlock).toContain('linear-gradient(180deg, rgba(241, 165, 75, 0.06), transparent 22%)');
        const tabBlock = utilityBlock('grinder-tab');
        expect(tabBlock).toMatch(/color:\s*var\(--color-text-primary\);/u);
        const tabBackground = /background:\s*rgba\(\s*(\d+),\s*(\d+),\s*(\d+),\s*([\d.]+)\)/u.exec(tabBlock);
        expect(tabBackground?.slice(1, 4)).toEqual(['0', '0', '0']);
        const tabAlpha = Number(tabBackground?.[4]);
        expect(tabAlpha).toBe(0.22);

        const primary = readToken(lightBlock, '--color-text-primary');
        const secondary = readToken(lightBlock, '--color-text-secondary');
        const panelInset = readToken(lightBlock, '--color-bg-panelInset');
        const stops = grinderWindowStops();
        const activeTabBlock = utilityBlock('grinder-tab-active');
        const activeForegroundSource = /color:\s*([^;]+);/u.exec(activeTabBlock)?.[1];
        if (activeForegroundSource === undefined) {
            throw new Error('Missing active Grinder tab foreground');
        }
        const activeForeground = parseCssColor(activeForegroundSource).color;
        const activeBackground = /background:\s*linear-gradient\(([^;]+)\);/u.exec(activeTabBlock)?.[1] ?? '';
        const activeGradient = Array.from(
            activeBackground.matchAll(/rgba\(\s*\d+,\s*\d+,\s*\d+,\s*[\d.]+\)/gu),
            (match) => parseCssColor(match[0])
        );
        expect(activeGradient).toHaveLength(2);
        for (const [surfaceName, surface] of Object.entries({ ...grinderFaceplateStops(), ...stops })) {
            for (const [gradientIndex, layer] of activeGradient.entries()) {
                const background = composite(layer.color, surface, layer.alpha);
                expect(
                    contrast(activeForeground, background),
                    `active Grinder tab gradient ${gradientIndex} on ${surfaceName}`
                ).toBeGreaterThanOrEqual(4.5);
            }
        }
        for (const [surfaceName, background] of Object.entries({ panelInset, ...stops })) {
            for (const [role, foreground] of Object.entries({ primary, secondary })) {
                expect(contrast(foreground, background), `${role} on ${surfaceName}`).toBeGreaterThanOrEqual(4.5);
            }
            const inactiveTabBackground = composite('#000000', background, tabAlpha);
            expect(
                contrast(primary, inactiveTabBackground),
                `inactive Grinder tab on ${surfaceName}`
            ).toBeGreaterThanOrEqual(4.5);
        }
        for (const alpha of [16, 18, 20, 24, 25, 30]) {
            const background = composite('#000000', stops.windowTop, alpha / 100);
            expect(contrast(primary, background), `primary on black/${alpha} well`).toBeGreaterThanOrEqual(4.5);
        }
    });

    it('keeps the Grinder Snapshots heading readable on its black well in Light', () => {
        const headingClass = /<div className="([^"]*)">Snapshots<\/div>/u.exec(grinderPanelSource)?.[1];
        expect(headingClass?.split(' ')).toContain('text-[var(--color-cyan-on-shade)]');

        const label = readLightColor('--color-cyan-on-shade');
        for (const [stop, windowBackground] of Object.entries(grinderWindowStops())) {
            const background = composite('#000000', windowBackground, 0.2);
            expect(contrast(label, background), `Snapshots on black/20 over ${stop}`).toBeGreaterThanOrEqual(4.5);
        }
    });

    it('keeps the Grinder tone curve visible on its black box in Light', () => {
        const chart = /<svg[^>]*?\bbg-black\/(\d+)\b[^>]*?aria-label="Tone stack response"[\s\S]*?<\/svg>/u.exec(
            grinderPanelSource
        );
        const strength = Number(chart?.[1]) / 100;
        const strokeToken = /fill="none"\s+stroke="var\((--[a-z-]+)\)"/u.exec(chart?.[0] ?? '')?.[1];
        if (strokeToken === undefined) {
            throw new Error('Missing Grinder tone curve stroke');
        }

        const curve = readLightColor(strokeToken);
        for (const [stop, windowBackground] of Object.entries(grinderWindowStops())) {
            const background = composite('#000000', windowBackground, strength);
            expect(contrast(curve, background), `tone curve over ${stop}`).toBeGreaterThanOrEqual(3);
        }
    });

    it('keeps the Grinder microphone numbers readable on their handles in Light', () => {
        const speakerSource = readFileSync(
            resolve(process.cwd(), 'src/modules/Grinder/presentations/views/SpeakerField.tsx'),
            'utf8'
        );
        const handles = Array.from(
            speakerSource.matchAll(
                /bg-\[var\((--[a-z-]+)\)\]\/(\d+)\b[^"]*"\s+style=\{[^\n]*\}(?:\s+data-mic="2")?\s*>\s*<span className="[^"]*\btext-\[var\((--[a-z-]+)\)\]">([12])<\/span>/gu
            ),
            ([, tintToken = '', strength = '', inkToken = '', digit = '']) => ({ tintToken, strength, inkToken, digit })
        );
        expect(handles.map((handle) => handle.digit)).toEqual(['1', '2']);

        const field = /bg-\[(radial-gradient[^"\]]*)\]"\s+aria-label="Speaker field preview"/u.exec(speakerSource)?.[1];
        const [cyanGlow, amberGlow, topWash, bottomWash] = Array.from(
            (field ?? '').matchAll(/rgba\([\d.,]+\)/gu),
            (match) => parseCssColor(match[0])
        );
        if (cyanGlow === undefined || amberGlow === undefined || topWash === undefined || bottomWash === undefined) {
            throw new Error('Missing Grinder speaker field layers');
        }

        const over = (layer: CssColor, under: string): string => composite(layer.color, under, layer.alpha);
        const backdrops = Object.entries(grinderWindowStops()).flatMap(([stop, windowBackground]) =>
            [topWash, bottomWash].flatMap((wash) => {
                const washed = over(wash, windowBackground);
                return [
                    { name: stop, background: washed },
                    { name: `${stop} under both glows`, background: over(cyanGlow, over(amberGlow, washed)) },
                ];
            })
        );

        for (const { tintToken, strength, inkToken, digit } of handles) {
            const ink = readLightColor(inkToken);
            for (const { name, background } of backdrops) {
                const handle = composite(readLightColor(tintToken), background, Number(strength) / 100);
                expect(contrast(ink, handle), `digit ${digit} over ${name}`).toBeGreaterThanOrEqual(4.5);
            }
        }
    });

    it('keeps every Grinder chip and toggle tone readable on the lit key in Light', () => {
        const grinderSource = grinderPanelSource;
        const toggleSource = readFileSync(resolve(process.cwd(), 'src/components/daw/DawPluginToggle.tsx'), 'utf8');
        expect(toggleSource).toMatch(/<DawPluginChip active=\{pressed\}[^>]*tone=\{tone\}/u);

        const windowBlock = utilityBlock('grinder-window');
        expect(windowBlock).toContain('var(--color-bg-panelInset)');
        const usages = Array.from(
            grinderSource.matchAll(/<(DawPluginChip|DawPluginToggle)\b[^>]*?\btone="([a-z]+)"/gu),
            (match) => ({ component: match[1], tone: match[2] })
        ).filter(
            (usage, index, all) =>
                all.findIndex(
                    (candidate) => candidate.component === usage.component && candidate.tone === usage.tone
                ) === index
        );
        expect(usages).toContainEqual({ component: 'DawPluginChip', tone: 'amber' });
        expect(usages).toContainEqual({ component: 'DawPluginChip', tone: 'cyan' });
        expect(usages).toContainEqual({ component: 'DawPluginToggle', tone: 'cyan' });
        expect(usages).toContainEqual({ component: 'DawPluginToggle', tone: 'amber' });
        expect(grinderSource).toMatch(
            /function DriveChainCard\([\s\S]*?<div className="rounded-\[18px\][^"]*bg-black\/20[^"]*"[^>]*>[\s\S]*?<DawPluginToggle\b[^>]*?\btone="amber"/u
        );

        for (const { component, tone } of usages) {
            const chipTone = (['amber', 'cyan', 'peach', 'steel'] as const).find((candidate) => candidate === tone);
            if (chipTone === undefined) {
                throw new Error(`Grinder uses a chip tone this case does not measure: ${tone}`);
            }
            const { foreground } = renderActiveChip(chipTone);
            for (const surface of litKeySurfaces()) {
                expect(
                    contrast(foreground.color, surface.color),
                    `${component} ${tone} on ${surface.name}`
                ).toBeGreaterThanOrEqual(4.5);
            }
        }
    });

    it('keeps the lit Grinder category chip label at 4.75:1 on the lit key in Light', () => {
        const grinderSource = grinderPanelSource;
        const categoryChip =
            /\{categories\.map\(\(item\) => \(\s*(<DawPluginChip\b[\s\S]*?<\/DawPluginChip>)\s*\)\)\}/u.exec(
                grinderSource
            )?.[1];
        expect(categoryChip).toContain('active={category === item}');
        expect(categoryChip).toContain('tone="amber"');
        expect(categoryChip).not.toContain('className=');
        const { foreground } = renderActiveChip('amber');
        for (const surface of litKeySurfaces()) {
            expect(contrast(foreground.color, surface.color), surface.name).toBeGreaterThanOrEqual(4.75);
        }
    });

    it('keeps Grinder Diagnostics orange readable on every real Light window stop', () => {
        const grinderSource = grinderPanelSource;
        expect(grinderSource).toMatch(/text-\[var\(--color-accent-orange\)\][^"]*">\s*Diagnostics/u);
        const orange = readToken(lightBlock, '--color-accent-orange');
        for (const [stop, background] of Object.entries(grinderWindowStops())) {
            expect(contrast(orange, background), `Diagnostics on ${stop}`).toBeGreaterThanOrEqual(4.5);
        }
    });

    it('keeps imported Remove and Patch labels readable on their nested semantic Light wells', () => {
        const importedSource = readFileSync(
            resolve(process.cwd(), 'src/modules/Grinder/presentations/components/ImportedNeuralLibraryCard.tsx'),
            'utf8'
        );
        const unselectedCard = /selected\s*\?\s*'[^']+'\s*:\s*'([^']+)'/u.exec(importedSource)?.[1] ?? '';
        expect(unselectedCard).toContain('bg-bg-well');
        const removeClass =
            /className="([^"]+)"\s+onClick=\{\(\) => on_remove\(entry\)\}/u.exec(importedSource)?.[1] ?? '';
        const patchClass = /<span className="([^"]+)">\s*Patch only/u.exec(importedSource)?.[1] ?? '';
        const primary = readToken(lightBlock, '--color-text-primary');
        const cardWell = readToken(lightBlock, '--color-bg-well');
        const surface = readToken(lightBlock, '--surface-default');
        for (const [route, className] of Object.entries({ Remove: removeClass, Patch: patchClass })) {
            expect(className, `${route} text`).toContain('text-text-primary');
            const alphaSource = /bg-surface-default\/(\d+)/u.exec(className)?.[1];
            expect(alphaSource, `${route} semantic nested surface`).toBeDefined();
            const nestedWell = composite(surface, cardWell, Number(alphaSource) / 100);
            expect(contrast(primary, nestedWell), `${route} nested composite`).toBeGreaterThanOrEqual(4.5);
        }
    });

    it('keeps the Neural import error readable on its resolved Light danger surface', () => {
        const grinderSource = grinderPanelSource;
        const errorClass = /<div className="([^"]+)">\s*\{neural_library_state.error\}/u.exec(grinderSource)?.[1] ?? '';
        expect(errorClass).toContain('text-state-danger');
        expect(errorClass).toContain('border-state-danger/30');
        const alphaSource = /bg-state-danger\/(\d+)/u.exec(errorClass)?.[1];
        expect(alphaSource).toBeDefined();
        const danger = readToken(lightBlock, '--color-accent-red');
        for (const [stop, windowBackground] of Object.entries(grinderWindowStops())) {
            const background = composite(danger, windowBackground, Number(alphaSource) / 100);
            expect(contrast(danger, background), `Neural import error on ${stop}`).toBeGreaterThanOrEqual(4.5);
        }
    });
});
