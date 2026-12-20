import { type KeyboardEvent, type ReactElement, type ReactNode, useEffect, useRef, useState } from 'react';

import { Activity, FileUp, Waves } from 'lucide-react';

import { DawPluginSectionCard } from '#/components/daw/DawPluginSectionCard';
import { RotaryKnob } from '#/components/daw/RotaryKnob';
import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { useStoreSelector } from '#/infra/store/useStoreSelector';
import { trackStore, type TrackStoreState } from '#/modules/Arrangement/stores';
import { createCompactFloatBuffer } from '#/utils/createCompactFloatBuffer';

import {
    A4_REFERENCE_PARAM_ID,
    DEFAULT_A4_REFERENCE_HZ,
    MAX_A4_REFERENCE_HZ,
    MIN_A4_REFERENCE_HZ,
} from '../../models/A4Reference';
import { tunerStore, getTunerState, type DisplayMode, type TunerPolyStringState } from '../../stores/tunerStore';
import { importTuningScale } from '../../useCases/importTuningScale';
import { setA4Reference } from '../../useCases/setA4Reference';
import { setDisplayMode } from '../../useCases/setDisplayMode';

const MODES: ReadonlyArray<{ id: DisplayMode; label: string }> = [
    { id: 'needle', label: 'Needle' },
    { id: 'strobe', label: 'Strobe' },
    { id: 'poly', label: 'Poly' },
];

const GUITAR_STRINGS = ['E2', 'A2', 'D3', 'G3', 'B3', 'E4'] as const;

const ANNOUNCE_DEBOUNCE_MS = 750;
// Match the detector’s f32 comparison at its acceptance threshold.
const DETECTOR_CONFIDENCE_FLOOR = Math.fround(0.3);

/**
 * The reference this device's DSP is actually tuning to.
 *
 * Read from the authoritative device row rather than from `tunerStore` so the
 * readout cannot disagree with the engine: `a4_hz` is what the worklet was sent
 * and what a strip rebuild replays, and a panel-local mirror would survive
 * neither a project reload nor an undo. Returns a plain number so
 * `useStoreSelector`'s `Object.is` cache holds across unrelated track edits.
 */
function selectA4Reference(state: TrackStoreState | null, deviceId: string): number {
    for (const track of state?.tracks ?? []) {
        for (const device of track.devices) {
            if (device.id === deviceId) {
                return device.parameterValues[A4_REFERENCE_PARAM_ID] ?? DEFAULT_A4_REFERENCE_HZ;
            }
        }
    }

    return DEFAULT_A4_REFERENCE_HZ;
}

/**
 * Returns the latest `message` only after it has stayed unchanged for
 * ANNOUNCE_DEBOUNCE_MS. Telemetry pushes note/cents updates at display rate
 * (the producer polls via requestAnimationFrame, ~60/s on a 60 Hz display);
 * feeding every tick straight into an aria-live region would flood assistive
 * tech. Debouncing announces a stable read instead of a blur of intermediate
 * values.
 */
function useDebouncedAnnouncement(message: string): string {
    const [announced, setAnnounced] = useState('');

    useEffect(() => {
        const timer = setTimeout(() => setAnnounced(message), ANNOUNCE_DEBOUNCE_MS);
        return () => clearTimeout(timer);
    }, [message]);

    return announced;
}

function ReliableAnnouncement({ message }: { message: string }): ReactElement {
    return <>{useDebouncedAnnouncement(message)}</>;
}

function SectionCard({
    title,
    detail,
    children,
}: {
    title: string;
    detail?: string;
    children: ReactNode;
}): ReactElement {
    return (
        <DawPluginSectionCard
            className="scoring-window min-w-0"
            title={title}
            detail={detail}
            detailMode="badge"
            titleClassName="text-text-secondary [:root.light_&]:text-[var(--color-accent-indigo)]"
            detailClassName="text-[10px] text-text-secondary"
        >
            {children}
        </DawPluginSectionCard>
    );
}

function handleDisplayPageScroll(event: KeyboardEvent<HTMLElement>): void {
    const { currentTarget: viewport, key } = event;
    if (
        event.defaultPrevented ||
        event.target !== viewport ||
        (key !== 'PageDown' && key !== 'PageUp') ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        viewport.scrollHeight <= viewport.clientHeight
    ) {
        return;
    }

    // Finish paging before Tab reveals the next control. An animated page scroll can bury it again.
    event.preventDefault();
    const pageHeight = viewport.clientHeight;
    viewport.scrollBy({ top: key === 'PageDown' ? pageHeight : -pageHeight, behavior: 'instant' });
}

export const TunerPanel = ({ deviceId }: { deviceId: string }): ReactElement => {
    // Subscribe to this device's instance only — a whole-record subscription would
    // re-render every mounted TunerPanel on any device's telemetry tick (the
    // producer polls via requestAnimationFrame, ~60/s on a 60 Hz display).
    const state = useStoreSelector(tunerStore, (instances) => instances?.[deviceId] ?? getTunerState(deviceId));
    const storedA4Reference = useStoreSelector(trackStore, (tracks) => selectA4Reference(tracks, deviceId));
    // Held only for the duration of a knob drag. The transient half of
    // `setA4Reference` deliberately writes the engine and not the project, so
    // the device row does not move until release. The readout follows the
    // engine during the drag, then resumes reading the project so undo and
    // peer edits are reflected.
    const [previewA4Reference, setPreviewA4Reference] = useState<number | null>(null);
    const [importError, setImportError] = useState<string | null>(null);
    const fileInputRef = useRef<HTMLInputElement>(null);
    const a4Reference = previewA4Reference ?? storedA4Reference;

    const { noteName, octave, cents, confidence, active, mode, frequency, polyStrings } = state;
    // The worklet emits confidence in [0,1] by contract, but nothing between the SAB
    // read and here enforces it. Clamp the displayed percentage and needle alpha.
    const displayConfidence = Number.isFinite(confidence) ? Math.max(0, Math.min(1, confidence)) : 0;
    const confidenceText = Number.isFinite(confidence) ? `${Math.round(displayConfidence * 100)}%` : '—';
    const unavailableMessage = active ? 'Pitch uncertain' : 'Waiting for pitch';
    const reliable =
        active &&
        Number.isFinite(confidence) &&
        confidence > DETECTOR_CONFIDENCE_FLOOR &&
        Number.isFinite(cents) &&
        Number.isFinite(frequency) &&
        frequency > 0;
    const centsText = reliable ? `${cents >= 0 ? '+' : ''}${cents.toFixed(1)}` : '—';
    const absoluteCents = Math.abs(cents);
    let toneColor: string;
    if (!reliable) {
        toneColor = 'text-text-secondary';
    } else if (absoluteCents <= 2) {
        toneColor = 'text-[var(--color-accent-mint)]';
    } else if (absoluteCents <= 10) {
        toneColor = 'text-[var(--color-state-warning)]';
    } else {
        toneColor = 'text-[var(--color-state-danger)]';
    }
    let centerGlow: string;
    if (!reliable) {
        centerGlow = 'rgba(255,255,255,0.06)';
    } else if (absoluteCents <= 2) {
        centerGlow = 'rgba(52,220,160,0.18)';
    } else if (absoluteCents <= 10) {
        centerGlow = 'rgba(255,210,30,0.16)';
    } else {
        centerGlow = 'rgba(255,100,100,0.14)';
    }

    let displayComponent = <PolyDisplay strings={polyStrings} />;
    if (mode === 'needle') {
        displayComponent = <NeedleDisplay cents={cents} active={reliable} confidence={displayConfidence} />;
    } else if (mode === 'strobe') {
        displayComponent = <StrobeDisplay cents={cents} active={reliable} />;
    }

    let liveMessage = '';
    if (reliable) {
        if (absoluteCents <= 2) {
            liveMessage = `${noteName}${octave}, center`;
        } else {
            liveMessage = `${noteName}${octave}, ${cents > 0 ? 'sharp' : 'flat'} ${absoluteCents.toFixed(0)} cents`;
        }
    }

    return (
        <div className="@container h-full min-h-0">
            <section aria-label="Scoring tuner panel" className="scoring-faceplate flex h-full min-h-0 flex-col">
                <div role="status" aria-live="polite" aria-atomic="true" className="sr-only">
                    {reliable ? <ReliableAnnouncement key={liveMessage} message={liveMessage} /> : unavailableMessage}
                </div>
                <header className="mx-auto grid w-full max-w-5xl shrink-0 grid-cols-[1fr_auto] items-center gap-x-3 gap-y-1 px-2 pt-1.5 pb-2 @[570px]:grid-cols-[auto_auto_minmax(0,1fr)] @[570px]:gap-x-5">
                    <div role="group" aria-label="Display mode" className="flex items-center gap-1">
                        {MODES.map((entry) => (
                            <Button
                                variant="outline"
                                size="sm"
                                key={entry.id}
                                type="button"
                                aria-pressed={mode === entry.id}
                                aria-label={`${entry.label} display mode`}
                                className="aria-pressed:border-accent-mint aria-pressed:bg-surface-raised aria-pressed:text-text-primary"
                                onClick={() => setDisplayMode(deviceId, entry.id)}
                            >
                                {entry.label}
                            </Button>
                        ))}
                    </div>
                    <div className="flex items-center gap-1.5">
                        <RotaryKnob
                            aria-label="Concert A reference"
                            value={a4Reference}
                            onChange={(value, isTransient) => {
                                // Whole hertz: the descriptor declares `a4_hz`
                                // continuous, so the panel is what quantises,
                                // and a fractional reference would land in the
                                // project file.
                                const hz = Math.round(value);
                                if (isTransient) {
                                    setPreviewA4Reference(hz);
                                    setA4Reference(deviceId, hz, true);
                                    return;
                                }
                                setPreviewA4Reference(null);
                                setA4Reference(deviceId, hz, false);
                            }}
                            min={MIN_A4_REFERENCE_HZ}
                            max={MAX_A4_REFERENCE_HZ}
                            step={1}
                            defaultValue={DEFAULT_A4_REFERENCE_HZ}
                            size="md"
                            tone="indigo"
                        />
                        <div className="text-[10px] leading-tight whitespace-nowrap text-text-secondary">
                            <span>Concert A</span>
                            <div className="font-mono text-xs text-text-primary">{a4Reference} Hz</div>
                        </div>
                    </div>
                    <dl className="col-span-full grid min-w-0 grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-2 border-t border-border-soft pt-1 text-[10px] leading-tight text-text-secondary @[570px]:col-span-1 @[570px]:gap-3 @[570px]:border-t-0 @[570px]:border-l @[570px]:pt-0 @[570px]:pl-4">
                        <div>
                            <dt className="sr-only">Pitch status</dt>
                            <dd className={`font-semibold ${toneColor}`}>
                                {reliable ? (
                                    <span className="text-lg @[570px]:text-2xl">
                                        <span>
                                            {noteName}
                                            {octave}
                                        </span>{' '}
                                        <span className="font-mono @[570px]:text-xl">{centsText}¢</span>
                                    </span>
                                ) : (
                                    unavailableMessage
                                )}
                            </dd>
                        </div>
                        <div>
                            <dt>Pitch</dt>
                            <dd className="font-mono text-xs whitespace-nowrap text-text-primary">
                                {reliable ? `${frequency.toFixed(1)} Hz` : '—'}
                            </dd>
                        </div>
                        <div>
                            <dt>Confidence</dt>
                            <dd className="font-mono text-xs text-text-primary">{confidenceText}</dd>
                        </div>
                    </dl>
                </header>
                <Stack
                    as="section"
                    aria-label="Tuner display and settings"
                    tabIndex={0}
                    onKeyDown={handleDisplayPageScroll}
                    grow
                    className="overflow-y-auto overscroll-y-contain outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-border-focus"
                >
                    <div className="mx-auto grid w-full max-w-5xl items-start gap-2 px-2 pb-2 @[570px]:grid-cols-[minmax(0,1fr)_minmax(14rem,0.55fr)]">
                        <div className="grid min-w-0 gap-2">
                            <div className="scoring-window">
                                <div
                                    className="flex min-w-0 items-center justify-center px-3 py-2"
                                    style={{
                                        background: `radial-gradient(circle at 50% 50%, ${centerGlow}, transparent 56%)`,
                                    }}
                                >
                                    {displayComponent}
                                </div>
                            </div>
                            <SectionCard title="Pitch history">
                                <HistoryGraph cents={cents} active={reliable} />
                            </SectionCard>
                        </div>

                        <div className="grid min-w-0 gap-2">
                            <SectionCard title="Temperament" detail={state.scaleName ? 'Microtonal' : 'Standard'}>
                                <div className="font-mono text-xs wrap-anywhere text-text-primary">
                                    {state.scaleName || '12-TET (Standard)'}
                                </div>
                                <input
                                    ref={fileInputRef}
                                    type="file"
                                    accept=".scl,.tun"
                                    className="hidden"
                                    onChange={async (e) => {
                                        const file = e.target.files?.[0];
                                        if (!file) {
                                            return;
                                        }
                                        let text: string;
                                        try {
                                            text = await file.text();
                                        } catch {
                                            setImportError('Failed to read scale file');
                                            return;
                                        } finally {
                                            e.target.value = '';
                                        }
                                        const format = file.name.toLowerCase().endsWith('.tun') ? 'tun' : 'scala';
                                        const result = await importTuningScale(deviceId, format, text);
                                        if (!result.ok) {
                                            setImportError('Failed to import scale: invalid or unrepresentable file');
                                        } else {
                                            setImportError(null);
                                        }
                                    }}
                                />
                                <Button
                                    variant="outline"
                                    size="sm"
                                    type="button"
                                    className="h-auto min-h-6 whitespace-normal text-left"
                                    onClick={() => fileInputRef.current?.click()}
                                >
                                    <FileUp aria-hidden="true" className="size-3.5" />
                                    <span>Import Scale (.scl, .tun)</span>
                                </Button>
                                {importError ? (
                                    <div role="alert" className="text-[10px] text-state-danger">
                                        {importError}
                                    </div>
                                ) : null}
                            </SectionCard>
                            <SectionCard title="Guide">
                                <dl className="grid gap-2 text-[11px] text-text-secondary">
                                    <div className="flex items-center justify-between gap-2">
                                        <dt className="flex items-center gap-2">
                                            <Activity aria-hidden="true" className="size-3.5 text-accent-mint" />
                                            Tight zone
                                        </dt>
                                        <dd className="font-mono text-text-primary">±2c</dd>
                                    </div>
                                    <div className="flex items-center justify-between gap-2">
                                        <dt className="flex items-center gap-2">
                                            <Waves aria-hidden="true" className="size-3.5 text-accent-cyan" />
                                            Usable zone
                                        </dt>
                                        <dd className="font-mono text-text-primary">±10c</dd>
                                    </div>
                                </dl>
                            </SectionCard>
                        </div>
                    </div>
                </Stack>
            </section>
        </div>
    );
};

function drawNeedleScale(
    ctx: CanvasRenderingContext2D,
    { centerX, centerY, radius }: { centerX: number; centerY: number; radius: number },
    angleForCents: (value: number) => number
): void {
    ctx.strokeStyle = 'rgba(255,255,255,0.85)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(centerX, centerY, radius, angleForCents(-50), angleForCents(50));
    ctx.stroke();
    ctx.font = '12px sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = 'white';
    for (const value of [-50, -25, 0, 25, 50]) {
        const angle = angleForCents(value);
        ctx.beginPath();
        ctx.moveTo(centerX + Math.cos(angle) * (radius - 6), centerY + Math.sin(angle) * (radius - 6));
        ctx.lineTo(centerX + Math.cos(angle) * (radius + 4), centerY + Math.sin(angle) * (radius + 4));
        ctx.stroke();
        ctx.fillText(
            value > 0 ? `+${value}` : `${value}`,
            centerX + Math.cos(angle) * (radius + 18),
            centerY + Math.sin(angle) * (radius + 18)
        );
    }
}

const NeedleDisplay = ({
    cents,
    active,
    confidence,
}: {
    cents: number;
    active: boolean;
    confidence: number;
}): ReactElement => {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const centsRef = useRef(cents);
    const activeRef = useRef(active);
    const confidenceRef = useRef(confidence);
    const rafRef = useRef(0);

    useEffect(() => {
        centsRef.current = cents;
        activeRef.current = active;
        confidenceRef.current = confidence;
    }, [cents, active, confidence]);

    useEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas) {
            return undefined;
        }
        const ctx = canvas.getContext('2d');
        if (!ctx) {
            return undefined;
        }

        let logicalWidth = 480;
        let logicalHeight = 200;
        const resize = (): void => {
            logicalWidth = canvas.clientWidth || 480;
            logicalHeight = (logicalWidth * 200) / 480;
            const dpr = window.devicePixelRatio || 1;
            canvas.width = Math.round(logicalWidth * dpr);
            canvas.height = Math.round(logicalHeight * dpr);
            ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        };
        resize();
        const observer = new ResizeObserver(resize);
        observer.observe(canvas);

        const draw = (): void => {
            const currentCents = centsRef.current;
            const currentActive = activeRef.current;
            const currentConfidence = confidenceRef.current;

            const width = logicalWidth;
            const height = logicalHeight;
            const centerX = width / 2;
            const centerY = height * 0.85;
            // Reserve the label's ascent above the center tick at compact widths.
            const radius = Math.min(height * 0.7, centerY - 26);
            const maxAngle = Math.PI * 0.4;

            const angleForCents = (value: number): number => Math.PI * 1.5 + (value / 50) * maxAngle;
            ctx.fillStyle = 'rgb(12,14,18)';
            ctx.fillRect(0, 0, width, height);
            if (radius <= 0) {
                rafRef.current = requestAnimationFrame(draw);
                return;
            }
            drawNeedleScale(ctx, { centerX, centerY, radius }, angleForCents);

            const zones = [
                { range: 2, color: 'rgba(52,220,160,0.18)' },
                { range: 10, color: 'rgba(255,210,30,0.12)' },
                { range: 50, color: 'rgba(255,100,100,0.08)' },
            ];

            for (const zone of zones) {
                const zoneAngle = (zone.range / 50) * maxAngle;
                ctx.fillStyle = zone.color;
                ctx.beginPath();
                ctx.moveTo(centerX, centerY);
                ctx.arc(centerX, centerY, radius + 5, Math.PI * 1.5 - zoneAngle, Math.PI * 1.5 + zoneAngle, false);
                ctx.closePath();
                ctx.fill();
            }

            if (currentActive) {
                const angle = angleForCents(Math.max(-50, Math.min(50, currentCents)));
                const needleLength = radius * 0.9;
                const needleX = centerX + Math.cos(angle) * needleLength;
                const needleY = centerY + Math.sin(angle) * needleLength;

                ctx.save();
                ctx.shadowColor = 'rgba(255,255,255,0.25)';
                ctx.shadowBlur = 6;
                ctx.strokeStyle = `rgba(255,255,255,${0.35 + currentConfidence * 0.65})`;
                ctx.lineWidth = 2;
                ctx.beginPath();
                ctx.moveTo(centerX, centerY);
                ctx.lineTo(needleX, needleY);
                ctx.stroke();
                ctx.restore();

                ctx.save();
                ctx.shadowColor = 'rgba(255,255,255,0.5)';
                ctx.shadowBlur = 8;
                ctx.fillStyle = 'white';
                ctx.beginPath();
                ctx.arc(needleX, needleY, 3, 0, Math.PI * 2);
                ctx.fill();
                ctx.restore();
            }

            ctx.fillStyle = 'rgba(255,255,255,0.35)';
            ctx.beginPath();
            ctx.arc(centerX, centerY, 4, 0, Math.PI * 2);
            ctx.fill();

            rafRef.current = requestAnimationFrame(draw);
        };

        rafRef.current = requestAnimationFrame(draw);
        return () => {
            observer.disconnect();
            cancelAnimationFrame(rafRef.current);
        };
    }, []);

    return (
        <canvas
            ref={canvasRef}
            className="mx-auto block aspect-[12/5] h-auto w-full max-w-[480px]"
            role="img"
            aria-label="Needle tuner display"
            data-testid="tuner-needle-display"
        />
    );
};

const StrobeDisplay = ({ cents, active }: { cents: number; active: boolean }): ReactElement => {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const phaseRef = useRef(0);
    const rafRef = useRef(0);
    const centsRef = useRef(cents);
    const activeRef = useRef(active);

    useEffect(() => {
        centsRef.current = cents;
        activeRef.current = active;
    }, [cents, active]);

    useEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas) {
            return undefined;
        }
        const ctx = canvas.getContext('2d');
        if (!ctx) {
            return undefined;
        }

        // Handle high-DPI displays
        const dpr = window.devicePixelRatio || 1;
        const logicalWidth = 480;
        const logicalHeight = 180;
        canvas.width = logicalWidth * dpr;
        canvas.height = logicalHeight * dpr;
        ctx.scale(dpr, dpr);

        let imageData: ImageData | null = null;

        const draw = (): void => {
            const width = logicalWidth;
            const height = logicalHeight;
            const currentCents = centsRef.current;
            const currentActive = activeRef.current;
            const velocity = currentActive ? Math.sign(currentCents) * Math.sqrt(Math.abs(currentCents)) * 0.15 : 0;
            const effectiveVelocity = Math.abs(currentCents) < 0.1 ? 0 : velocity;
            phaseRef.current += effectiveVelocity * 0.016;

            if (!currentActive) {
                const background = ctx.createLinearGradient(0, 0, 0, height);
                background.addColorStop(0, 'rgb(4,4,6)');
                background.addColorStop(1, 'rgb(2,2,3)');
                ctx.fillStyle = background;
                ctx.fillRect(0, 0, width, height);

                ctx.fillStyle = 'rgba(255,255,255,0.06)';
                ctx.font = '12px sans-serif';
                ctx.textAlign = 'center';
                ctx.fillText('Waiting for signal...', width / 2, height / 2);
                rafRef.current = requestAnimationFrame(draw);
                return;
            }

            if (!imageData || imageData.width !== canvas.width || imageData.height !== canvas.height) {
                imageData = ctx.createImageData(canvas.width, canvas.height);
            }

            const data = imageData.data;
            const stripeCount = 24;
            const absCents = Math.abs(currentCents);
            const nearZero = absCents < 2;

            // Render to high-DPI imageData buffer
            const physicalWidth = canvas.width;
            const physicalHeight = canvas.height;

            for (let x = 0; x < physicalWidth; x += 1) {
                const u = x / physicalWidth + phaseRef.current;
                const t = u * stripeCount;
                const fraction = t - Math.floor(t);
                const intensity = 1 - Math.abs(2 * fraction - 1);
                const powered = intensity ** 2.5;

                const r = nearZero ? Math.floor(powered * 30) : Math.floor(powered * 210);
                const g = nearZero ? Math.floor(powered * 220) : Math.floor(powered * 210);
                const b = nearZero ? Math.floor(powered * 140) : Math.floor(powered * 220);

                for (let y = 0; y < physicalHeight; y += 1) {
                    const idx = (y * physicalWidth + x) * 4;
                    data[idx] = r;
                    data[idx + 1] = g;
                    data[idx + 2] = b;
                    data[idx + 3] = 255;
                }
            }
            ctx.putImageData(imageData, 0, 0);

            if (absCents < 0.5) {
                ctx.save();
                ctx.shadowColor = 'rgba(52,220,160,0.3)';
                ctx.shadowBlur = 8;
                ctx.strokeStyle = 'rgba(52,220,160,0.35)';
                ctx.lineWidth = 2;
                const cageWidth = width * 0.15;
                ctx.strokeRect(width / 2 - cageWidth / 2, 2, cageWidth, height - 4);
                ctx.restore();
            }

            rafRef.current = requestAnimationFrame(draw);
        };

        rafRef.current = requestAnimationFrame(draw);
        return () => cancelAnimationFrame(rafRef.current);
    }, []);

    return (
        <canvas
            ref={canvasRef}
            className="mx-auto block h-auto w-full max-w-[480px]"
            role="img"
            aria-label="Strobe tuner display"
        />
    );
};

const HISTORY_GRAPH_WINDOW = 300;

type HistoryState = {
    history: Float32Array;
    position: number;
    lastBucket: number | null;
    observation: { timestamp: number; active: boolean } | null;
};

function shouldBridgeHistory(
    elapsed: number,
    current: { timestamp: number; active: boolean },
    observation: HistoryState['observation'],
    lastValue: number
): boolean {
    return (
        elapsed <= 4 &&
        current.active &&
        observation?.active === true &&
        current.timestamp - observation.timestamp <= 50 &&
        Number.isFinite(lastValue)
    );
}

function recordHistory(state: HistoryState, timestamp: number, currentCents: number, currentActive: boolean): void {
    // Five seconds at a fixed 60 samples per second, independent of display refresh.
    const history = state.history;
    const bucket = Math.floor(timestamp / (1000 / 60));
    const previous = state.lastBucket;
    const observation = state.observation;
    const valid = currentActive && Number.isFinite(currentCents);
    const current = { timestamp, active: valid };
    if (previous === null || bucket > previous) {
        const elapsed = previous === null ? 1 : Math.min(bucket - previous, HISTORY_GRAPH_WINDOW);
        const lastValue = history[(state.position - 1) % HISTORY_GRAPH_WINDOW] ?? Number.NaN;
        const bridgeJitter = shouldBridgeHistory(elapsed, current, observation, lastValue);
        for (let i = 0; i < elapsed; i += 1) {
            let value = Number.NaN;
            if (i === elapsed - 1 && valid) {
                value = currentCents;
            } else if (bridgeJitter) {
                value = lastValue;
            }
            history[state.position % HISTORY_GRAPH_WINDOW] = value;
            state.position++;
        }
        state.lastBucket = bucket;
    } else if (!valid && state.position > 0) {
        history[(state.position - 1) % HISTORY_GRAPH_WINDOW] = Number.NaN;
    }
    state.observation = current;
}

type HistoryBounds = { left: number; right: number; top: number; bottom: number };

function drawHistoryTrace(
    ctx: CanvasRenderingContext2D,
    historyLength: number,
    readHistory: (index: number) => number,
    { left, right, top, bottom }: HistoryBounds
): void {
    if (historyLength >= 2) {
        // Single shadowed trace of the pitch history. A previous revision walked
        // this same moveTo/lineTo path twice (a shadowed pass then a plain pass),
        // doubling per-frame path cost for a barely-perceptible second stroke; the
        // shadowed pass alone carries the glow and the visible line.
        ctx.save();
        ctx.shadowColor = 'rgba(130,200,220,0.3)';
        ctx.shadowBlur = 4;
        ctx.strokeStyle = 'rgba(140,200,220,0.7)';
        ctx.fillStyle = 'rgba(140,200,220,0.7)';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        let drawing = false;
        for (let index = 0; index < historyLength; index += 1) {
            const value = readHistory(index);
            if (!Number.isFinite(value)) {
                drawing = false;
                continue;
            }
            const x =
                left + ((HISTORY_GRAPH_WINDOW - historyLength + index) / (HISTORY_GRAPH_WINDOW - 1)) * (right - left);
            const clamped = Math.max(-50, Math.min(50, value));
            const y = (top + bottom) / 2 - (clamped / 50) * ((bottom - top) / 2);
            if (drawing) {
                ctx.lineTo(x, y);
            } else {
                ctx.moveTo(x, y);
                ctx.fillRect(x - 1, y - 1, 2, 2);
                drawing = true;
            }
        }
        ctx.stroke();
        ctx.restore();
    }
}

function drawHistoryGrid(
    ctx: CanvasRenderingContext2D,
    { width, height }: { width: number; height: number },
    { left, right, top, bottom }: HistoryBounds
): void {
    const background = ctx.createLinearGradient(0, 0, 0, height);
    background.addColorStop(0, 'rgb(8,8,11)');
    background.addColorStop(1, 'rgb(4,4,6)');
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, width, height);

    ctx.strokeStyle = 'rgba(255,255,255,0.03)';
    ctx.lineWidth = 0.5;
    for (const fraction of [0.25, 0.75]) {
        ctx.beginPath();
        ctx.moveTo(left, top + (bottom - top) * fraction);
        ctx.lineTo(right, top + (bottom - top) * fraction);
        ctx.stroke();
    }

    ctx.strokeStyle = 'rgba(52,220,160,0.15)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(left, (top + bottom) / 2);
    ctx.lineTo(right, (top + bottom) / 2);
    ctx.stroke();
}

const HistoryGraph = ({ cents, active }: { cents: number; active: boolean }): ReactElement => {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const historyStateRef = useRef<HistoryState>({
        history: createCompactFloatBuffer({ length: HISTORY_GRAPH_WINDOW }),
        position: 0,
        lastBucket: null,
        observation: null,
    });
    const centsRef = useRef(cents);
    const activeRef = useRef(active);
    const rafRef = useRef(0);

    useEffect(() => {
        centsRef.current = cents;
        activeRef.current = active;
    }, [cents, active]);

    useEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas) {
            return undefined;
        }
        const ctx = canvas.getContext('2d');
        if (!ctx) {
            return undefined;
        }

        let logicalWidth = 720;
        const logicalHeight = 112;
        const resize = (): void => {
            logicalWidth = canvas.clientWidth || 720;
            const dpr = window.devicePixelRatio || 1;
            canvas.width = Math.round(logicalWidth * dpr);
            canvas.height = Math.round(logicalHeight * dpr);
            ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        };
        resize();
        const observer = new ResizeObserver(resize);
        observer.observe(canvas);

        const draw = (timestamp: number): void => {
            const currentCents = centsRef.current;
            const currentActive = activeRef.current;
            const state = historyStateRef.current;
            const history = state.history;
            recordHistory(state, timestamp, currentCents, currentActive);
            const historyLength = Math.min(state.position, HISTORY_GRAPH_WINDOW);
            const pos = state.position;
            const readHistory = (i: number): number => history[(pos - historyLength + i) % HISTORY_GRAPH_WINDOW]!;

            const width = logicalWidth;
            const left = 42;
            const right = width - 4;
            const top = 14;
            const bottom = logicalHeight - 20;
            const bounds = { left, right, top, bottom };
            drawHistoryGrid(ctx, { width, height: logicalHeight }, bounds);
            drawHistoryTrace(ctx, historyLength, readHistory, bounds);

            ctx.font = '14px sans-serif';
            ctx.fillStyle = 'rgba(255,255,255,0.85)';
            ctx.textAlign = 'left';
            ctx.fillText('+50¢', 2, top + 5);
            ctx.fillText('0¢', 2, (top + bottom) / 2 + 5);
            ctx.fillText('−50¢', 2, bottom + 5);
            ctx.textAlign = 'right';
            ctx.fillText('now', right, logicalHeight - 2);
            ctx.textAlign = 'left';
            ctx.fillText('−5s', left, logicalHeight - 2);
            rafRef.current = requestAnimationFrame(draw);
        };

        rafRef.current = requestAnimationFrame(draw);
        return () => {
            observer.disconnect();
            cancelAnimationFrame(rafRef.current);
        };
    }, []);

    return (
        <canvas
            ref={canvasRef}
            className="mx-auto block h-[112px] w-full max-w-[720px]"
            role="img"
            aria-label="Pitch history graph"
        />
    );
};

/**
 * The per-string readout of the engine's polyphonic tracker. Each row is one
 * string of the guitar set the tracker is configured with, low string first;
 * `strings[index]` carries that string's live reading, and a string the
 * tracker does not report (silent, muted, or beyond the configured count) is
 * shown at rest with an em dash rather than a stale cents value.
 */
const PolyDisplay = ({ strings }: { strings: readonly TunerPolyStringState[] }): ReactElement => {
    return (
        <Stack justify="center" gap={2} className="w-full max-w-[480px] py-1" data-testid="tuner-poly-display">
            {GUITAR_STRINGS.map((label, index) => {
                const reading = strings[index];
                const sounding = reading?.active ?? false;
                const stringCents = reading?.cents ?? 0;
                return (
                    <Row key={label} gap={2}>
                        <span className="w-6 text-right font-mono text-[10px] text-text-secondary">{label}</span>
                        <div className="relative h-3 flex-1 overflow-hidden rounded-full bg-black/28">
                            <div className="absolute bottom-0 left-1/2 top-0 w-px bg-emerald-500/20" />
                            {sounding ? (
                                <div
                                    className="absolute top-0 h-3 w-[3px] -translate-x-1/2 rounded-full bg-emerald-400"
                                    style={{ left: `${50 + Math.max(-48, Math.min(48, stringCents))}%` }}
                                />
                            ) : null}
                        </div>
                        <span className="w-12 text-right font-mono text-[10px] text-text-secondary">
                            {sounding ? `${stringCents >= 0 ? '+' : ''}${stringCents.toFixed(1)}c` : '—'}
                        </span>
                    </Row>
                );
            })}
            <span className="mt-1 text-center text-[10px] text-text-secondary">Strum all open strings</span>
        </Stack>
    );
};
