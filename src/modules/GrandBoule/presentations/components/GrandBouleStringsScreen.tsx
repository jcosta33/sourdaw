import { type ReactElement, useEffect, useRef, useState } from 'react';

import { type TemperamentIndex } from '../../models/GrandBouleDeviceState';
import {
    STRINGS_BOTTOM,
    STRINGS_PX_PER_SEC,
    STRINGS_ROW_HEIGHT,
    STRINGS_SVG_HEIGHT,
    STRINGS_SVG_WIDTH,
    STRINGS_X0,
    buildStringsGeometry,
    describeActiveNotes,
    formatSignedCents,
    keyFundamentalHz,
    keyRingTimeSeconds,
    keyTuningOffsetCents,
    midiToPianoKey,
    pianoKeyNoteName,
    pianoKeyRowY,
    unisonStringCount,
} from '../helpers/grandBouleStringsModel';

import { GrandBouleSpectrumView } from './GrandBouleSpectrumView';
import { useVerticalKeyboardPreview } from './useVerticalKeyboardPreview';

export type GrandBouleLastNote = {
    midiNote: number;
    velocity: number;
};

type GrandBouleStringsScreenProps = {
    deviceId: string;
    activeNotes: ReadonlyMap<number, number>;
    lastNote: GrandBouleLastNote | null;
    engineReady: boolean;
    stretchAmount: number;
    temperament: TemperamentIndex;
    sustain: number;
    sustainThreshold: number;
    analyser: AnalyserNode | null;
    sampleRate: number | undefined;
    onPreviewNote: (midiNote: number, velocity: number) => (() => void) | undefined;
    onPreviewHoldChange: (held: boolean) => void;
    isVisible?: boolean;
};

type StringsViewMode = 'strings' | 'spectrum';

const READOUT_X = 392;
const READOUT_Y = 366;
const READOUT_RIGHT = 624;

const OCTAVE_LABELS = [
    { key: 4, label: 'C1' },
    { key: 16, label: 'C2' },
    { key: 28, label: 'C3' },
    { key: 40, label: 'C4' },
    { key: 52, label: 'C5' },
    { key: 64, label: 'C6' },
    { key: 76, label: 'C7' },
    { key: 88, label: 'C8' },
] as const;

const TIME_AXIS_TICKS = [
    { second: 0, label: '0', anchor: 'start' },
    { second: 5, label: '5', anchor: 'middle' },
    { second: 10, label: '10', anchor: 'middle' },
    { second: 15, label: '15 s', anchor: 'middle' },
] as const;

function useSingleLinePerKey(): boolean {
    const [singleLine, setSingleLine] = useState(() => window.devicePixelRatio < 1.5);

    useEffect(() => {
        let density = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
        const onDensityChange = (): void => {
            density.removeEventListener('change', onDensityChange);
            density = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
            density.addEventListener('change', onDensityChange);
            setSingleLine(window.devicePixelRatio < 1.5);
        };
        density.addEventListener('change', onDensityChange);
        return () => density.removeEventListener('change', onDensityChange);
    }, []);

    return singleLine;
}

type LastNoteReadoutProps = {
    lastNote: GrandBouleLastNote | null;
    engineReady: boolean;
    stretchAmount: number;
    temperament: TemperamentIndex;
    sustain: number;
    sustainThreshold: number;
};

const LastNoteReadout = ({
    lastNote,
    engineReady,
    stretchAmount,
    temperament,
    sustain,
    sustainThreshold,
}: LastNoteReadoutProps): ReactElement | null => {
    if (!engineReady || lastNote === null) {
        return null;
    }
    const lastKey = midiToPianoKey(lastNote.midiNote);
    if (lastKey === null) {
        return null;
    }
    const tuning = { key: lastKey, stretchAmount, temperament };
    const hz = keyFundamentalHz(tuning);
    const cents = keyTuningOffsetCents(tuning);
    const heldSeconds = keyRingTimeSeconds({
        key: lastKey,
        isHeld: true,
        stretchAmount,
        temperament,
        sustain,
        sustainThreshold,
    });
    const releasedSeconds = keyRingTimeSeconds({
        key: lastKey,
        isHeld: false,
        stretchAmount,
        temperament,
        sustain,
        sustainThreshold,
    });
    const rows = [
        { label: 'Pitch', value: `${hz.toFixed(1)} Hz` },
        { label: 'Against equal tuning', value: `${formatSignedCents(cents)} ct` },
        { label: 'Strings', value: String(unisonStringCount(lastKey)) },
        { label: 'Rings while held', value: `${heldSeconds.toFixed(1)} s` },
        { label: 'Rings after letting go', value: `${releasedSeconds.toFixed(1)} s` },
    ];

    return (
        <>
            <text
                className="gb-on"
                x={READOUT_X - 1}
                y={READOUT_Y}
                style={{ fontSize: '26px', fontWeight: 300, letterSpacing: '-0.01em' }}
            >
                {pianoKeyNoteName(lastKey)}
            </text>
            <text x={READOUT_RIGHT} y={READOUT_Y} textAnchor="end">
                {`Last note, velocity ${lastNote.velocity}`}
            </text>
            {rows.map((row, index) => {
                const y = READOUT_Y + 26 + index * 19;
                return (
                    <g key={row.label}>
                        <text x={READOUT_X} y={y}>
                            {row.label}
                        </text>
                        <text className="gb-on" x={READOUT_RIGHT} y={y} textAnchor="end">
                            {row.value}
                        </text>
                    </g>
                );
            })}
        </>
    );
};

const StringsLegend = ({ sustain }: { sustain: number }): ReactElement => {
    const items = [
        { id: 'playing', fill: 'var(--gb-play)', label: 'Playing' },
        { id: 'after', fill: 'var(--gb-ring)', label: `After letting go, sustain at ${Math.round(sustain * 100)}%` },
        { id: 'held', fill: 'var(--gb-rest)', label: 'While the key is held' },
    ];

    return (
        <>
            {items.map((item, index) => {
                const textY = READOUT_Y + 144 + index * 18;
                return (
                    <g key={item.id}>
                        <path d={`M${READOUT_X} ${textY - 6}h18v4h-18z`} fill={item.fill} />
                        <text x={READOUT_X + 26} y={textY}>
                            {item.label}
                        </text>
                    </g>
                );
            })}
        </>
    );
};

const StringsAxisAndLabels = (): ReactElement => (
    <>
        {OCTAVE_LABELS.map(({ key, label }) => (
            <text key={label} x={24} y={pianoKeyRowY(key) + 7} textAnchor="end">
                {label}
            </text>
        ))}
        {TIME_AXIS_TICKS.map(({ second, label, anchor }) => (
            <text key={second} x={STRINGS_X0 + second * STRINGS_PX_PER_SEC} y={STRINGS_BOTTOM + 16} textAnchor={anchor}>
                {label}
            </text>
        ))}
    </>
);

type StringsViewContentProps = {
    svgRef: { current: SVGSVGElement | null };
    geometry: ReturnType<typeof buildStringsGeometry>;
    focusedKey: number;
    keyboardFocused: boolean;
    pointerHandlers: ReturnType<typeof useVerticalKeyboardPreview>['pointerHandlers'];
    keyboardHandlers: ReturnType<typeof useVerticalKeyboardPreview>['keyboardHandlers'];
    lastNote: GrandBouleLastNote | null;
    engineReady: boolean;
    stretchAmount: number;
    temperament: TemperamentIndex;
    sustain: number;
    sustainThreshold: number;
};

const StringsSvgContent = ({
    svgRef,
    geometry,
    focusedKey,
    keyboardFocused,
    pointerHandlers,
    lastNote,
    engineReady,
    stretchAmount,
    temperament,
    sustain,
    sustainThreshold,
}: Omit<StringsViewContentProps, 'keyboardHandlers'>): ReactElement => (
    <svg
        ref={svgRef}
        viewBox={`0 0 ${STRINGS_SVG_WIDTH} ${STRINGS_SVG_HEIGHT}`}
        width={STRINGS_SVG_WIDTH}
        height={STRINGS_SVG_HEIGHT}
        role="img"
        aria-label="Ring time of all 88 keys. Click a key to hear it."
        className="select-none touch-none"
        onPointerDown={pointerHandlers.onPointerDown}
        onPointerUp={pointerHandlers.onPointerUp}
        onPointerCancel={pointerHandlers.onPointerCancel}
        onPointerLeave={pointerHandlers.onPointerLeave}
        onLostPointerCapture={pointerHandlers.onLostPointerCapture}
    >
        <path d={geometry.gridPath} stroke="var(--gb-grid)" />
        <path d={geometry.whiteKeys.restPath} fill="var(--gb-ivory)" />
        <path d={geometry.whiteKeys.playPath} fill="var(--gb-play)" />
        <path d={geometry.blackKeys.cutoutPath} fill="var(--color-screen)" />
        <path d={geometry.blackKeys.restPath} fill="var(--gb-ebony)" />
        <path d={geometry.blackKeys.playPath} fill="var(--gb-play)" />
        {keyboardFocused ? (
            <rect
                x={30.5}
                y={pianoKeyRowY(focusedKey) + 0.5}
                width={45}
                height={STRINGS_ROW_HEIGHT - 1}
                fill="none"
                stroke="var(--color-border-focus)"
            />
        ) : null}
        <path d={geometry.feltPath} fill="var(--gb-felt)" fillOpacity={geometry.damperOpacity} />
        <path d={geometry.restPath} fill="var(--gb-rest)" />
        <path d={geometry.ringPath} fill="var(--gb-ring)" />
        <path d={geometry.playPath} fill="var(--gb-play)" />
        <path d={geometry.endsPath} fill="var(--gb-dev)" />
        <StringsAxisAndLabels />
        <text x={STRINGS_X0} y={23}>
            {'Each string is as long as its key rings, down to \u221260 dB'}
        </text>
        <LastNoteReadout
            lastNote={lastNote}
            engineReady={engineReady}
            stretchAmount={stretchAmount}
            temperament={temperament}
            sustain={sustain}
            sustainThreshold={sustainThreshold}
        />
        <StringsLegend sustain={sustain} />
    </svg>
);

const StringsViewContent = ({ keyboardHandlers, ...svgProps }: StringsViewContentProps): ReactElement => (
    <>
        <StringsSvgContent {...svgProps} />
        <div
            className="grand-boule-strings-keybed"
            role="slider"
            tabIndex={0}
            aria-label="Piano keyboard"
            aria-orientation="vertical"
            aria-valuemin={1}
            aria-valuemax={88}
            aria-valuenow={svgProps.focusedKey}
            aria-valuetext={pianoKeyNoteName(svgProps.focusedKey)}
            onFocus={keyboardHandlers.onFocus}
            onBlur={keyboardHandlers.onBlur}
            onKeyDown={keyboardHandlers.onKeyDown}
            onKeyUp={keyboardHandlers.onKeyUp}
        />
    </>
);

type StringsScreenBodyProps = {
    view: StringsViewMode;
    svgRef: { current: SVGSVGElement | null };
    preview: ReturnType<typeof useVerticalKeyboardPreview>;
    singleLinePerKey: boolean;
    deviceId: string;
    activeNotes: ReadonlyMap<number, number>;
    lastNote: GrandBouleLastNote | null;
    engineReady: boolean;
    stretchAmount: number;
    temperament: TemperamentIndex;
    sustain: number;
    sustainThreshold: number;
    analyser: AnalyserNode | null;
    sampleRate: number | undefined;
    isVisible: boolean;
    onPreviewNote: (midiNote: number, velocity: number) => (() => void) | undefined;
    onPreviewHoldChange: (held: boolean) => void;
};

const StringsScreenBody = ({
    view,
    svgRef,
    preview,
    singleLinePerKey,
    deviceId,
    activeNotes,
    lastNote,
    engineReady,
    stretchAmount,
    temperament,
    sustain,
    sustainThreshold,
    analyser,
    sampleRate,
    isVisible,
    onPreviewNote,
    onPreviewHoldChange,
}: StringsScreenBodyProps): ReactElement => {
    if (view === 'strings') {
        const geometry = buildStringsGeometry({
            activeNotes,
            engineReady,
            stretchAmount,
            temperament,
            sustain,
            sustainThreshold,
            singleLinePerKey,
        });
        return (
            <StringsViewContent
                svgRef={svgRef}
                geometry={geometry}
                focusedKey={preview.focusedKey}
                keyboardFocused={preview.keyboardFocused}
                pointerHandlers={preview.pointerHandlers}
                keyboardHandlers={preview.keyboardHandlers}
                lastNote={lastNote}
                engineReady={engineReady}
                stretchAmount={stretchAmount}
                temperament={temperament}
                sustain={sustain}
                sustainThreshold={sustainThreshold}
            />
        );
    }
    return (
        <GrandBouleSpectrumView
            deviceId={deviceId}
            activeNotes={activeNotes}
            engineReady={engineReady}
            sustain={sustain}
            sustainThreshold={sustainThreshold}
            analyser={analyser}
            sampleRate={sampleRate}
            active={isVisible}
            onPreviewNote={onPreviewNote}
            onPreviewHoldChange={onPreviewHoldChange}
        />
    );
};

export const GrandBouleStringsScreen = ({
    deviceId,
    activeNotes,
    lastNote,
    engineReady,
    stretchAmount,
    temperament,
    sustain,
    sustainThreshold,
    analyser,
    sampleRate,
    onPreviewNote,
    onPreviewHoldChange,
    isVisible = true,
}: GrandBouleStringsScreenProps): ReactElement => {
    const [view, setView] = useState<StringsViewMode>('strings');
    const singleLinePerKey = useSingleLinePerKey();
    const svgRef = useRef<SVGSVGElement | null>(null);
    const preview = useVerticalKeyboardPreview({
        deviceId,
        svgRef,
        onPreviewNote,
        onPreviewHoldChange,
        active: isVisible && view === 'strings',
    });

    return (
        <section className="grand-boule-strings-screen" aria-label={view === 'spectrum' ? 'Spectrum' : 'Strings'}>
            <StringsScreenBody
                view={view}
                svgRef={svgRef}
                preview={preview}
                singleLinePerKey={singleLinePerKey}
                deviceId={deviceId}
                activeNotes={activeNotes}
                lastNote={lastNote}
                engineReady={engineReady}
                stretchAmount={stretchAmount}
                temperament={temperament}
                sustain={sustain}
                sustainThreshold={sustainThreshold}
                analyser={analyser}
                sampleRate={sampleRate}
                isVisible={isVisible}
                onPreviewNote={onPreviewNote}
                onPreviewHoldChange={onPreviewHoldChange}
            />
            <div className="grand-boule-strings-seg" role="group" aria-label="Display">
                <button type="button" aria-pressed={view === 'strings'} onClick={() => setView('strings')}>
                    Strings
                </button>
                <button type="button" aria-pressed={view === 'spectrum'} onClick={() => setView('spectrum')}>
                    Spectrum
                </button>
            </div>
            <span className="sr-only" role="status" aria-live="polite">
                {describeActiveNotes(activeNotes)}
            </span>
        </section>
    );
};
