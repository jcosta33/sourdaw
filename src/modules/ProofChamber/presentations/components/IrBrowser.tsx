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

    ctx.fillStyle = 'rgba(0,0,0,0.3)';
    ctx.fillRect(0, 0, w, h);

    ctx.strokeStyle = 'rgba(127,184,196,0.7)';
    ctx.lineWidth = 1;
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
    ctx.fillStyle = 'rgba(127,184,196,0.15)';
    ctx.fill();
    ctx.stroke();
}

export const IrBrowser = ({ onFileDrop, onIrLoaded }: IrBrowserProps): ReactElement => {
    const [irName, setIrName] = useState<string | null>(null);
    const [waveform, setWaveform] = useState<number[] | null>(null);
    const [isDragging, setIsDragging] = useState(false);
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const fileInputRef = useRef<HTMLInputElement>(null);

    const loadFile = async (file: File | undefined): Promise<void> => {
        if (!file) {
            return;
        }

        const validTypes = ['audio/wav', 'audio/wave', 'audio/x-wav', 'audio/aiff', 'audio/x-aiff', 'audio/flac'];
        if (!validTypes.includes(file.type) && !file.name.match(/\.(wav|aiff|aif|flac)$/i)) {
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

    useEffect(() => {
        if (!waveform || !canvasRef.current) {
            return;
        }
        drawIrWaveform(canvasRef.current, waveform);
    }, [waveform]);

    return (
        <Stack gap={1}>
            <span className="text-[8px] text-muted-foreground/50 uppercase tracking-wider">Impulse Response</span>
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
                        : 'border-border/30 hover:border-border/50'
                }`}
                style={{ minHeight: waveform ? 50 : 40 }}
                onDragOver={(event) => {
                    event.preventDefault();
                    setIsDragging(true);
                }}
                onDragLeave={() => setIsDragging(false)}
                onDrop={handleDrop}
            >
                {waveform ? (
                    <div className="min-w-0">
                        <canvas ref={canvasRef} width={300} height={50} className="w-full h-[50px] rounded" />
                        <span className="block break-all px-2 py-1 text-xs text-text-secondary">{irName}</span>
                    </div>
                ) : (
                    <Row justify="center" gap={1} className="py-2 text-muted-foreground/40">
                        <Upload className="size-3" />
                        <span className="text-[8px]">Drop WAV, AIFF or FLAC here</span>
                    </Row>
                )}
            </div>
        </Stack>
    );
};
