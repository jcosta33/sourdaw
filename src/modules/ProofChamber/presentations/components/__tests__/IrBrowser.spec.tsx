import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { IrBrowser } from '../IrBrowser';

const mocks = vi.hoisted(() => ({
    loggerWarn: vi.fn(),
}));

vi.mock('#/infra/logger/appLogger', () => ({
    logger: { warn: mocks.loggerWarn },
}));

function getDropZone(container: HTMLElement): HTMLElement {
    const dropZone = container.querySelector('.daw-screen');
    if (!(dropZone instanceof HTMLElement)) {
        throw new TypeError('IR drop zone is not rendered');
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

    it('renders the empty drop zone, header, Choose file button, and No file label', () => {
        render(<IrBrowser onFileDrop={vi.fn()} onIrLoaded={vi.fn()} />);

        expect(screen.getByText('Impulse response')).toBeVisible();
        expect(screen.getByText('Preview only, not in the sound')).toBeVisible();
        expect(screen.getByText('Drop a WAV, AIFF or FLAC file here')).toBeVisible();
        expect(screen.getByText('No file')).toBeVisible();
        const chooser = screen.getByRole('button', { name: 'Choose file' });
        expect(chooser).not.toHaveClass('daw-lamp');
    });

    it('shows the loading state while decoding and then renders the SVG waveform and formatted facts', async () => {
        const stereoSamples = new Float32Array(2 * 134_400);
        type DecodePayload = { data: Float32Array; channels: number; sampleRate: number; waveform: number[] };
        let resolveDecode: (value: DecodePayload) => void = () => undefined;
        const onFileDrop = vi.fn(
            () =>
                new Promise<DecodePayload>((resolve) => {
                    resolveDecode = resolve;
                })
        );
        const onIrLoaded = vi.fn();
        const { container } = render(<IrBrowser onFileDrop={onFileDrop} onIrLoaded={onIrLoaded} />);

        fireEvent.drop(getDropZone(container), { dataTransfer: { files: [makeFile('Stone chapel.wav')] } });

        expect(screen.getByText('Reading the file…')).toBeVisible();
        expect(screen.getByText('Stone chapel.wav')).toBeVisible();

        resolveDecode({ data: stereoSamples, channels: 2, sampleRate: 48_000, waveform: [0.25, 0.8, 0.4] });
        await waitFor(() => expect(onIrLoaded).toHaveBeenCalledWith(stereoSamples, 2, 48_000));

        expect(screen.getByText('2.8 s, stereo, 48 kHz')).toBeVisible();
        const waveformSvg = screen.getByRole('img', { name: 'Waveform of the impulse response file' });
        expect(waveformSvg.querySelector('path')?.getAttribute('d')).toMatch(/^M.*Z$/u);
    });

    it('opens the file input from Choose file and previews the selected file', async () => {
        const data = new Float32Array(48_000);
        const onFileDrop = vi.fn(() =>
            Promise.resolve({ data, channels: 1, sampleRate: 44_100, waveform: [0.5, 0.3] })
        );
        const onIrLoaded = vi.fn();
        const file = makeFile('keyboard.wav');
        const { container } = render(<IrBrowser onFileDrop={onFileDrop} onIrLoaded={onIrLoaded} />);
        const input = container.querySelector('input[type="file"]');
        if (!(input instanceof HTMLInputElement)) {
            throw new TypeError('IR file input is missing');
        }
        const openPicker = vi.spyOn(input, 'click');

        fireEvent.click(screen.getByRole('button', { name: 'Choose file' }));
        expect(openPicker).toHaveBeenCalledOnce();
        fireEvent.change(input, { target: { files: [file] } });

        await waitFor(() => expect(onIrLoaded).toHaveBeenCalledWith(data, 1, 44_100));
        expect(screen.getByText('keyboard.wav')).toBeVisible();
        expect(screen.getByText('1.1 s, mono, 44.1 kHz')).toBeVisible();
    });

    it('shows the error message and logs a warning on decode failure', async () => {
        const error = new Error('invalid impulse response');
        const onFileDrop = vi.fn(() => Promise.reject(error));
        const onIrLoaded = vi.fn();
        const { container } = render(<IrBrowser onFileDrop={onFileDrop} onIrLoaded={onIrLoaded} />);

        fireEvent.drop(getDropZone(container), { dataTransfer: { files: [makeFile('broken.wav')] } });

        await waitFor(() =>
            expect(mocks.loggerWarn).toHaveBeenCalledWith('[ProofChamber] Failed to decode IR:', error)
        );
        expect(screen.getByText('This file could not be read')).toBeVisible();
        expect(onIrLoaded).not.toHaveBeenCalled();
    });

    it('ignores unsupported files and accepts AIFF files by extension', async () => {
        const onFileDrop = vi.fn(() =>
            Promise.resolve({ data: new Float32Array([0.1]), channels: 2, sampleRate: 48_000, waveform: [0.5] })
        );
        const { container } = render(<IrBrowser onFileDrop={onFileDrop} onIrLoaded={vi.fn()} />);

        fireEvent.drop(getDropZone(container), { dataTransfer: { files: [makeFile('notes.txt', 'text/plain')] } });
        expect(onFileDrop).not.toHaveBeenCalled();

        const aiff = makeFile('plate.aiff', '');
        fireEvent.drop(getDropZone(container), { dataTransfer: { files: [aiff] } });
        await waitFor(() => expect(onFileDrop).toHaveBeenCalledWith(aiff));
    });

    it('highlights the dashed drop inset on dragOver and clears it on dragLeave', () => {
        const { container } = render(<IrBrowser onFileDrop={vi.fn()} onIrLoaded={vi.fn()} />);
        const dropZone = getDropZone(container);
        const dashedBox = dropZone.querySelector('.border-dashed');

        fireEvent.dragOver(dropZone, { preventDefault: () => undefined });
        expect(dashedBox?.className).toContain('border-part-steel');

        fireEvent.dragLeave(dropZone);
        expect(dashedBox?.className).not.toContain('border-part-steel');
    });
});
