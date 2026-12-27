import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, it, expect, vi } from 'vitest';

import { IrBrowser } from '../IrBrowser';

const mocks = vi.hoisted(() => ({
    loggerWarn: vi.fn(),
}));

vi.mock('#/infra/logger/appLogger', () => ({
    logger: { warn: mocks.loggerWarn },
}));

function getDropZone(): HTMLElement {
    const dropLabel = screen.getByText(/drop wav/i);
    const dropZone = dropLabel.parentElement?.parentElement;
    if (!dropZone) {
        throw new Error('IR drop zone is not rendered');
    }
    return dropZone;
}

function makeFile(name: string, type = 'audio/wav'): File {
    return new File([new Uint8Array([1, 2, 3])], name, { type });
}

describe('IrBrowser', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('should render', () => {
        render(<IrBrowser onFileDrop={vi.fn()} onIrLoaded={vi.fn()} />);
        expect(screen.getByText(/drop wav/i)).toBeTruthy();
    });

    it('passes a supported file to the decoder and renders the decoded IR', async () => {
        const data = new Float32Array([0.25, -0.25]);
        const onFileDrop = vi.fn(() => Promise.resolve({ data, channels: 1, sampleRate: 44_100, waveform: [0.25] }));
        const onIrLoaded = vi.fn();
        const file = makeFile('hall.wav');
        render(<IrBrowser onFileDrop={onFileDrop} onIrLoaded={onIrLoaded} />);
        expect(screen.getByText(/preview only/i)).toBeVisible();
        expect(screen.getByText(/does not affect/i)).toBeVisible();
        fireEvent.drop(getDropZone(), { dataTransfer: { files: [file] } });
        await waitFor(() => expect(onIrLoaded).toHaveBeenCalledWith(data, 1, 44_100));
        expect(onFileDrop).toHaveBeenCalledWith(file);
        expect(screen.getByText('hall.wav')).toBeTruthy();
        expect(screen.getByText(/preview only/i)).toBeVisible();
        expect(screen.getByText(/does not affect/i)).toBeVisible();
    });

    it('opens the file input from the chooser button and previews the selected file', async () => {
        const data = new Float32Array([0.5]);
        const onFileDrop = vi.fn(() => Promise.resolve({ data, channels: 1, sampleRate: 48_000, waveform: [0.5] }));
        const onIrLoaded = vi.fn();
        const file = makeFile('keyboard.wav');
        const { container } = render(<IrBrowser onFileDrop={onFileDrop} onIrLoaded={onIrLoaded} />);
        expect(screen.getByText(/preview only/i)).toBeVisible();
        expect(screen.getByText(/does not affect/i)).toBeVisible();
        const input = container.querySelector<HTMLInputElement>('input[type="file"]')!;
        const openPicker = vi.spyOn(input, 'click');

        const chooser = screen.getByRole('button', { name: 'Choose impulse response' });
        chooser.focus();
        expect(chooser).toHaveFocus();
        fireEvent.click(chooser);
        expect(openPicker).toHaveBeenCalledOnce();
        fireEvent.change(input, { target: { files: [file] } });

        await waitFor(() => expect(onIrLoaded).toHaveBeenCalledWith(data, 1, 48_000));
        expect(onFileDrop).toHaveBeenCalledWith(file);
        expect(screen.getByText('keyboard.wav')).toBeVisible();
        expect(screen.getByText(/preview only/i)).toBeVisible();
        expect(screen.getByText(/does not affect/i)).toBeVisible();
    });

    it('logs a decode failure without reporting an IR load', async () => {
        const error = new Error('invalid impulse response');
        const onFileDrop = vi.fn(() => Promise.reject(error));
        const onIrLoaded = vi.fn();
        render(<IrBrowser onFileDrop={onFileDrop} onIrLoaded={onIrLoaded} />);
        fireEvent.drop(getDropZone(), { dataTransfer: { files: [makeFile('broken.wav')] } });
        await waitFor(() =>
            expect(mocks.loggerWarn).toHaveBeenCalledWith('[ProofChamber] Failed to decode IR:', error)
        );
        expect(onIrLoaded).not.toHaveBeenCalled();
    });

    it('ignores unsupported files before invoking the decoder', () => {
        const onFileDrop = vi.fn();
        render(<IrBrowser onFileDrop={onFileDrop} onIrLoaded={vi.fn()} />);
        fireEvent.drop(getDropZone(), { dataTransfer: { files: [makeFile('notes.txt', 'text/plain')] } });
        expect(onFileDrop).not.toHaveBeenCalled();
    });
});

describe('IrBrowser — drop interaction state', () => {
    it('toggles drag-over state on dragEnter and dragLeave', () => {
        render(<IrBrowser onFileDrop={vi.fn()} onIrLoaded={vi.fn()} />);
        const dropZone = getDropZone();
        fireEvent.dragOver(dropZone, { preventDefault: () => undefined });
        // After dragOver the zone shows the dragging style
        expect(dropZone.getAttribute('class')).toContain('accent-cyan');
        fireEvent.dragLeave(dropZone);
        // After dragLeave the dragging style is removed
        expect(dropZone.getAttribute('class')).not.toContain('accent-cyan');
    });

    it('accepts AIFF files by extension when mime type is empty', async () => {
        const onFileDrop = vi.fn(() =>
            Promise.resolve({
                data: new Float32Array([0.1]),
                channels: 2,
                sampleRate: 48_000,
                waveform: [0.5],
            })
        );
        const onIrLoaded = vi.fn();
        render(<IrBrowser onFileDrop={onFileDrop} onIrLoaded={onIrLoaded} />);
        // File with empty type but .aiff extension should be accepted
        const file = makeFile('plate.aiff', '');
        fireEvent.drop(getDropZone(), { dataTransfer: { files: [file] } });
        await waitFor(() => expect(onFileDrop).toHaveBeenCalledWith(file));
    });

    it('renders a canvas waveform after successful IR load', async () => {
        const data = new Float32Array([0.25]);
        const onFileDrop = vi.fn(() =>
            Promise.resolve({ data, channels: 1, sampleRate: 44_100, waveform: [0.5, 0.3, 0.8] })
        );
        const { container } = render(<IrBrowser onFileDrop={onFileDrop} onIrLoaded={vi.fn()} />);
        fireEvent.drop(getDropZone(), { dataTransfer: { files: [makeFile('ir.wav')] } });
        await waitFor(() => {
            expect(container.querySelector('canvas')).toBeTruthy();
        });
    });

    it('uses readable contrast classes for heading and drop prompt', () => {
        render(<IrBrowser onFileDrop={vi.fn()} onIrLoaded={vi.fn()} />);
        const heading = screen.getByText('Impulse Response');
        const headingClass = heading.getAttribute('class') ?? '';
        expect(headingClass).toContain('text-muted-foreground');
        expect(headingClass).not.toContain('text-muted-foreground/50');

        const prompt = screen.getByText('Drop WAV, AIFF or FLAC here').parentElement;
        const promptClass = prompt?.getAttribute('class') ?? '';
        expect(promptClass).toContain('text-muted-foreground');
        expect(promptClass).not.toContain('text-muted-foreground/40');
    });

    it('paints the IR waveform with resolved theme tokens and redraws on theme class change', async () => {
        const root = document.documentElement;
        const previousInset = root.style.getPropertyValue('--color-surface-inset');
        const previousCyan = root.style.getPropertyValue('--color-accent-cyan');
        const previousBorder = root.style.getPropertyValue('--color-border-soft');
        const fillStyles: string[] = [];
        const strokeStyles: string[] = [];
        const mockCtx = {
            clearRect: vi.fn(),
            fillRect: vi.fn(),
            beginPath: vi.fn(),
            moveTo: vi.fn(),
            lineTo: vi.fn(),
            closePath: vi.fn(),
            fill: vi.fn(),
            stroke: vi.fn(),
            globalAlpha: 1,
            lineWidth: 1,
            set fillStyle(value: string) {
                fillStyles.push(value);
            },
            set strokeStyle(value: string) {
                strokeStyles.push(value);
            },
        } as unknown as CanvasRenderingContext2D;
        const getContextSpy = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (
            contextId: string
        ) {
            return contextId === '2d' ? mockCtx : null;
        } as typeof HTMLCanvasElement.prototype.getContext);

        try {
            root.style.setProperty('--color-surface-inset', '#111111');
            root.style.setProperty('--color-accent-cyan', '#00aaaa');
            root.style.setProperty('--color-border-soft', '#333333');

            const onFileDrop = vi.fn(() =>
                Promise.resolve({
                    data: new Float32Array([0.25]),
                    channels: 1,
                    sampleRate: 44_100,
                    waveform: [0.5, 0.3, 0.8],
                })
            );
            const { unmount } = render(<IrBrowser onFileDrop={onFileDrop} onIrLoaded={vi.fn()} />);
            fireEvent.drop(getDropZone(), { dataTransfer: { files: [makeFile('theme.wav')] } });

            await waitFor(() => {
                expect(fillStyles).toContain('#111111');
                expect(strokeStyles).toContain('#00aaaa');
                expect(strokeStyles).toContain('#333333');
            });

            fillStyles.length = 0;
            strokeStyles.length = 0;
            root.style.setProperty('--color-surface-inset', '#f5f5f5');
            root.style.setProperty('--color-accent-cyan', '#005577');
            root.classList.toggle('light');

            await waitFor(() => {
                expect(fillStyles).toContain('#f5f5f5');
                expect(strokeStyles).toContain('#005577');
            });

            unmount();
            fillStyles.length = 0;
            strokeStyles.length = 0;
            root.classList.toggle('light');
            await new Promise((resolve) => queueMicrotask(() => resolve(undefined)));
            expect(fillStyles).toEqual([]);
            expect(strokeStyles).toEqual([]);
        } finally {
            root.classList.remove('light');
            if (previousInset) {
                root.style.setProperty('--color-surface-inset', previousInset);
            } else {
                root.style.removeProperty('--color-surface-inset');
            }
            if (previousCyan) {
                root.style.setProperty('--color-accent-cyan', previousCyan);
            } else {
                root.style.removeProperty('--color-accent-cyan');
            }
            if (previousBorder) {
                root.style.setProperty('--color-border-soft', previousBorder);
            } else {
                root.style.removeProperty('--color-border-soft');
            }
            getContextSpy.mockRestore();
        }
    });
});
