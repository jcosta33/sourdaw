import { type ChangeEvent, useRef, useState } from 'react';

import { importTuningScale } from '../../useCases/importTuningScale';

export function useTunerScaleImport(deviceId: string) {
    const [importError, setImportError] = useState<string | null>(null);
    const fileInputRef = useRef<HTMLInputElement>(null);

    const setInputElement = (element: HTMLInputElement | null): void => {
        fileInputRef.current = element;
    };

    const openFilePicker = (): void => {
        fileInputRef.current?.click();
    };

    const handleFileChange = async (event: ChangeEvent<HTMLInputElement>): Promise<void> => {
        const file = event.target.files?.[0];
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
            event.target.value = '';
        }
        const format = file.name.toLowerCase().endsWith('.tun') ? 'tun' : 'scala';
        const result = await importTuningScale(deviceId, format, text);
        if (!result.ok) {
            setImportError('Failed to import scale: invalid or unrepresentable file');
        } else {
            setImportError(null);
        }
    };

    return { setInputElement, importError, openFilePicker, handleFileChange };
}
