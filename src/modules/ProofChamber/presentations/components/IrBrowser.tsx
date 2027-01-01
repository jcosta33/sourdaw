import { type DragEvent, type ReactElement, type RefObject, useId, useRef, useState } from 'react';

import { Button } from '#/components/ui/button';
import { logger } from '#/infra/logger/appLogger';
import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

type IrBrowserDecodeResult = {
    data: Float32Array;
    channels: number;
    sampleRate: number;
    waveform: number[];
};

type IrBrowserProps = {
    onFileDrop: (file: File) => Promise<IrBrowserDecodeResult>;
    onIrLoaded: (data: Float32Array, channels: number, sampleRate: number) => void;
};

type IrLoadStatus = 'none' | 'loading' | 'loaded' | 'error';

const VALID_IR_TYPES = ['audio/wav', 'audio/wave', 'audio/x-wav', 'audio/aiff', 'audio/x-aiff', 'audio/flac'];
const DROP_ZONE_WIDTH = 446;
const DROP_ZONE_HEIGHT = 56;

function isSupportedIrFile(file: File): boolean {
    return VALID_IR_TYPES.includes(file.type) || /\.(wav|aiff|aif|flac)$/i.test(file.name);
}

function formatIrMetadata(frameCount: number, channels: number, sampleRate: number): string {
    const durationSec = sampleRate > 0 ? frameCount / sampleRate : 0;
    let channelLabel = `${channels} ch`;
    if (channels === 1) {
        channelLabel = 'mono';
    } else if (channels === 2) {
        channelLabel = 'stereo';
    }
    let rateLabel = `${Math.round(sampleRate)} Hz`;
    if (sampleRate >= 1000) {
        const khz = Number((sampleRate / 1000).toFixed(1));
        rateLabel = `${khz} kHz`;
    }
    return `${durationSec.toFixed(1)} s, ${channelLabel}, ${rateLabel}`;
}

function buildWaveformPath(waveform: readonly number[]): string {
    const count = waveform.length;
    if (count === 0) {
        return '';
    }
    const midY = DROP_ZONE_HEIGHT / 2;
    const xAt = (index: number): number => {
        if (count <= 1) {
            return DROP_ZONE_WIDTH / 2;
        }
        return 10 + ((DROP_ZONE_WIDTH - 20) * index) / (count - 1);
    };
    const topPoints: string[] = [];
    const bottomPoints: string[] = [];
    for (let index = 0; index < count; index += 1) {
        const amp = waveform[index] ?? 0;
        const offset = amp * 23 + 0.4;
        const xStr = xAt(index).toFixed(1);
        topPoints.push(`${xStr} ${(midY - offset).toFixed(1)}`);
        bottomPoints.push(`${xStr} ${(midY + offset).toFixed(1)}`);
    }
    bottomPoints.reverse();
    return `M${topPoints.join('L')}L${bottomPoints.join('L')}Z`;
}

function statusMessage(status: IrLoadStatus): string {
    if (status === 'loading') {
        return 'Reading the file…';
    }
    if (status === 'error') {
        return 'This file could not be read';
    }
    if (status === 'loaded') {
        return 'No waveform data';
    }
    return 'Drop a WAV, AIFF or FLAC file here';
}

type IrDropScreenProps = {
    status: IrLoadStatus;
    waveformPath: string;
    isDragging: boolean;
    onDragOver: (event: DragEvent<HTMLDivElement>) => void;
    onDragLeave: () => void;
    onDrop: (event: DragEvent<HTMLDivElement>) => void;
};

const IrDropScreen = ({
    status,
    waveformPath,
    isDragging,
    onDragOver,
    onDragLeave,
    onDrop,
}: IrDropScreenProps): ReactElement => (
    <div
        className={cn(
            'daw-screen relative mt-2.5 h-[56px] min-w-0 overflow-hidden rounded-[4px] [--color-screen:var(--color-card-floor)]',
            FORCED_EDGE_CLASS_NAME
        )}
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
    >
        {status === 'none' ? (
            <div
                aria-hidden="true"
                className={cn(
                    'pointer-events-none absolute inset-[5px] rounded-[2px] border border-dashed transition-colors',
                    isDragging ? 'border-part-steel' : 'border-text-primary/20'
                )}
            />
        ) : null}
        <svg
            viewBox={`0 0 ${DROP_ZONE_WIDTH} ${DROP_ZONE_HEIGHT}`}
            role="img"
            aria-label="Waveform of the impulse response file"
            className="pointer-events-none block h-full w-full fill-text-tertiary forced-colors:fill-[CanvasText] text-[11px] font-medium"
        >
            {waveformPath ? (
                <path d={waveformPath} />
            ) : (
                <>
                    <path
                        d={`M10 ${DROP_ZONE_HEIGHT / 2}H${DROP_ZONE_WIDTH - 10}`}
                        className="stroke-text-primary/6 forced-colors:stroke-[CanvasText]"
                    />
                    <text
                        x={DROP_ZONE_WIDTH / 2}
                        y={DROP_ZONE_HEIGHT / 2 + 4}
                        textAnchor="middle"
                        stroke="var(--color-card-floor)"
                        strokeWidth={10}
                        paintOrder="stroke"
                        className="forced-colors:stroke-[Canvas]"
                    >
                        {statusMessage(status)}
                    </text>
                </>
            )}
        </svg>
    </div>
);

type IrFileFooterProps = {
    fileInputRef: RefObject<HTMLInputElement | null>;
    irName: string | null;
    metadata: string | null;
    onFileSelect: (file: File | undefined) => void;
};

const IrFileFooter = ({ fileInputRef, irName, metadata, onFileSelect }: IrFileFooterProps): ReactElement => (
    <div className="mt-[7px] flex h-7 items-center gap-3">
        <Button
            type="button"
            size="panel"
            lamp={false}
            title="WAV, AIFF or FLAC"
            onClick={() => fileInputRef.current?.click()}
        >
            Choose file
        </Button>
        <input
            ref={fileInputRef}
            type="file"
            hidden
            accept=".wav,.aiff,.aif,.flac,audio/wav,audio/wave,audio/x-wav,audio/aiff,audio/x-aiff,audio/flac"
            onChange={(event) => {
                const input = event.currentTarget;
                const file = input.files?.[0];
                input.value = '';
                onFileSelect(file);
            }}
        />
        <span className="min-w-0 truncate text-xs leading-4 text-text-primary">{irName ?? 'No file'}</span>
        {metadata ? (
            <span className="ml-auto shrink-0 text-[11px] leading-4 text-text-tertiary tabular-nums">{metadata}</span>
        ) : null}
    </div>
);

export const IrBrowser = ({ onFileDrop, onIrLoaded }: IrBrowserProps): ReactElement => {
    const headingId = useId();
    const [status, setStatus] = useState<IrLoadStatus>('none');
    const [irName, setIrName] = useState<string | null>(null);
    const [metadata, setMetadata] = useState<string | null>(null);
    const [waveform, setWaveform] = useState<number[] | null>(null);
    const [isDragging, setIsDragging] = useState(false);
    const fileInputRef = useRef<HTMLInputElement>(null);
    const requestIdRef = useRef(0);

    const loadFile = async (file: File | undefined): Promise<void> => {
        if (!file || !isSupportedIrFile(file)) {
            return;
        }
        requestIdRef.current += 1;
        const requestId = requestIdRef.current;
        setStatus('loading');
        setIrName(file.name);
        setMetadata(null);
        setWaveform(null);

        try {
            const { data, channels, sampleRate, waveform: preview } = await onFileDrop(file);
            if (requestIdRef.current !== requestId) {
                return;
            }
            const frameCount = channels > 0 ? data.length / channels : data.length;
            setStatus('loaded');
            setWaveform(preview);
            setMetadata(formatIrMetadata(frameCount, channels, sampleRate));
            onIrLoaded(data, channels, sampleRate);
        } catch (error) {
            logger.warn('[ProofChamber] Failed to decode IR:', error);
            if (requestIdRef.current !== requestId) {
                return;
            }
            setStatus('error');
            setWaveform(null);
            setMetadata(null);
        }
    };

    function handleDrop(event: DragEvent<HTMLDivElement>): void {
        event.preventDefault();
        setIsDragging(false);
        void loadFile(event.dataTransfer.files[0]);
    }

    const waveformPath = status === 'loaded' && waveform ? buildWaveformPath(waveform) : '';

    return (
        <section aria-labelledby={headingId} className="flex min-w-0 flex-col">
            <div className="flex items-baseline justify-between gap-2">
                <h3 id={headingId} className="text-xs font-medium leading-4 text-text-name">
                    Impulse response
                </h3>
                <span className="text-[11px] leading-4 text-text-tertiary">Preview only, not in the sound</span>
            </div>
            <IrDropScreen
                status={status}
                waveformPath={waveformPath}
                isDragging={isDragging}
                onDragOver={(event) => {
                    event.preventDefault();
                    setIsDragging(true);
                }}
                onDragLeave={() => setIsDragging(false)}
                onDrop={handleDrop}
            />
            <IrFileFooter
                fileInputRef={fileInputRef}
                irName={irName}
                metadata={metadata}
                onFileSelect={(file) => {
                    void loadFile(file);
                }}
            />
        </section>
    );
};
