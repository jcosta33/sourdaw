/**
 * The name being typed for a patch about to be saved, and the save key that opens its field and gets focus back.
 */
import { type RefObject, useRef, useState } from 'react';

type PresetNameDraft = {
    /** Null while the field is closed. */
    name: string | null;
    saveKeyRef: RefObject<HTMLButtonElement | null>;
    change: (name: string) => void;
    cancel: () => void;
    submit: () => void;
    /** Opens the field filled with the patch's name, or saves what it holds. */
    pressSaveKey: () => void;
};

export function usePresetNameDraft(patchName: string, onSave: (name: string) => boolean): PresetNameDraft {
    const [name, setName] = useState<string | null>(null);
    const saveKeyRef = useRef<HTMLButtonElement>(null);

    function cancel(): void {
        setName(null);
        saveKeyRef.current?.focus();
    }

    function submit(): void {
        const trimmed = name?.trim();
        if (trimmed && onSave(trimmed)) {
            cancel();
        }
    }

    function pressSaveKey(): void {
        if (name !== null) {
            submit();
            return;
        }
        setName(patchName === 'Init' ? '' : patchName);
    }

    return { name, saveKeyRef, change: setName, cancel, submit, pressSaveKey };
}
