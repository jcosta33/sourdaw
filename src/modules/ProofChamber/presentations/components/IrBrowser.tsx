/**
 * IrBrowser — impulse response file chooser and drop target.
 *
 * Drop zone accepts WAV/AIFF files. The owning Plugin view supplies the
 * decoded interleaved samples and waveform preview, while this component
 * handles file selection and presentation. Routing that data into the
 * reverb engine is the caller's responsibility.
 */
import { type ReactElement, useState, useRef, useEffect, type DragEvent } from 'react';

import { Upload } from 'lucide-react';

import { DawPluginChip } from '#/components/daw/DawPluginChip';
import { Row, Stack } from '#/components/layout';
import { logger } from '#/infra/logger/appLogger';
import { resolveToken } from '#/utils/UI/resolveToken';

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

function drawIrWaveform(canvas: HTMLCanvasElement, waveform: readonly number[]): void {
    const ctx = canvas.getContext('2d');
    if (!ctx) {
        return;
    }

    const w = canvas.width;
    const h = canvas.height;
    ctx.clearRect(0, 0, w, h);

    ctx.fillStyle = resolveToken('--color-surface-inset', '#070503');
    ctx.fillRect(0, 0, w, h);

    ctx.strokeStyle = resolveToken('--color-border-soft', 'rgba(255, 249, 242, 0.08)');
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, h / 2);
    ctx.lineTo(w, h / 2);
    ctx.stroke();

    const accent = resolveToken('--color-accent-cyan', '#7fb8c4');
    ctx.strokeStyle = accent;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    for (let index = 0; index < waveform.length; index++) {
        const x = (index / waveform.length) * w;
        const amp = waveform[index] ?? 0;
        const y = h / 2 - amp * h * 0.45;
        if (index === 0) {
            ctx.moveTo(x, y);
        } else {
            ctx.lineTo(x, y);
        }
    }
    // Mirror for bottom half
    for (let index = waveform.length - 1; index >= 0; index--) {
        const x = (index / waveform.length) * w;
        const amp = waveform[index] ?? 0;
        const y = h / 2 + amp * h * 0.45;
        ctx.lineTo(x, y);
    }
    ctx.closePath();
    ctx.fillStyle = accent;
    ctx.globalAlpha = 0.25;
    ctx.fill();
    ctx.globalAlpha = 1;
    ctx.stroke();
}

function useIrWaveformCanvas(
    canvasRef: { current: HTMLCanvasElement | null },
    waveform: readonly number[] | null
): void {
    useEffect(() => {
        if (!waveform || !canvasRef.current) {
            return undefined;
        }
        drawIrWaveform(canvasRef.current, waveform);

        const observer = new MutationObserver(() => {
            queueMicrotask(() => {
                if (canvasRef.current) {
                    drawIrWaveform(canvasRef.current, waveform);
                }
            });
        });
        observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
        return () => observer.disconnect();
    }, [canvasRef, waveform]);
}

const VALID_IR_TYPES = ['audio/wav', 'audio/wave', 'audio/x-wav', 'audio/aiff', 'audio/x-aiff', 'audio/flac'];

function isSupportedIrFile(file: File): boolean {
    return VALID_IR_TYPES.includes(file.type) || /\.(wav|aiff|aif|flac)$/i.test(file.name);
}

export const IrBrowser = ({ onFileDrop, onIrLoaded }: IrBrowserProps): ReactElement => {
    const [irName, setIrName] = useState<string | null>(null);
    const [waveform, setWaveform] = useState<number[] | null>(null);
    const [isDragging, setIsDragging] = useState(false);
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const fileInputRef = useRef<HTMLInputElement>(null);

    useIrWaveformCanvas(canvasRef, waveform);

    const loadFile = async (file: File | undefined): Promise<void> => {
        if (!file || !isSupportedIrFile(file)) {
            return;
        }

        try {
            const { data, channels, sampleRate, waveform: preview } = await onFileDrop(file);

            setIrName(file.name);
            onIrLoaded(data, channels, sampleRate);
            setWaveform(preview);
        } catch (error) {
            logger.warn('[ProofChamber] Failed to decode IR:', error);
        }
    };

    function handleDrop(event: DragEvent<HTMLDivElement>): void {
        event.preventDefault();
        setIsDragging(false);
        void loadFile(event.dataTransfer.files[0]);
    }

    return (
        <Stack gap={1}>
            <span className="text-[11px] font-medium text-muted-foreground uppercase tracking-wider">
                Impulse Response
            </span>
            <span className="text-[10px] text-muted-foreground">Preview only — does not affect the sound.</span>
            <Row wrap gap={1}>
                <DawPluginChip caps={false} onClick={() => fileInputRef.current?.click()}>
                    Choose impulse response
                </DawPluginChip>
                <input
                    ref={fileInputRef}
                    type="file"
                    hidden
                    accept=".wav,.aiff,.aif,.flac,audio/wav,audio/wave,audio/x-wav,audio/aiff,audio/x-aiff,audio/flac"
                    onChange={(event) => {
                        const input = event.currentTarget;
                        const file = input.files?.[0];
                        input.value = '';
                        void loadFile(file);
                    }}
                />
            </Row>
            <div
                className={`relative rounded border-2 border-dashed transition-colors ${
                    isDragging
                        ? 'border-[var(--color-accent-cyan)] bg-[var(--color-accent-cyan)]/10'
                        : 'border-border-focus hover:border-text-secondary'
                }`}
                style={{ minHeight: waveform ? 64 : 40 }}
                onDragOver={(event) => {
                    event.preventDefault();
                    setIsDragging(true);
                }}
                onDragLeave={() => setIsDragging(false)}
                onDrop={handleDrop}
            >
                {waveform ? (
                    <div className="min-w-0">
                        <canvas ref={canvasRef} width={600} height={80} className="w-full h-[64px] rounded" />
                        <span className="block break-all px-2 py-1 text-xs text-text-secondary">{irName}</span>
                    </div>
                ) : (
                    <Row justify="center" gap={1} className="py-2 text-muted-foreground">
                        <Upload className="size-3" />
                        <span className="text-xs">Drop WAV, AIFF or FLAC here</span>
                    </Row>
                )}
            </div>
        </Stack>
    );
};
