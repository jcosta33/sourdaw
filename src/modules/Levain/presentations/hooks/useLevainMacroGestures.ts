import { useEffect, useRef, useState } from 'react';

import { LEVAIN_MACRO_PARAM_IDS } from '../../models/LevainMacros';
import { createLevainMacroControl } from '../../useCases/levainParamBridge/createLevainMacroControl';

type MacroControl = ReturnType<typeof createLevainMacroControl>;
type MacroPreviews = Partial<Record<number, number>>;

function omitMacroPreview(base: MacroPreviews, index: number): MacroPreviews {
    const next: MacroPreviews = {};
    for (const [key, entryValue] of Object.entries(base)) {
        const numericKey = Number(key);
        if (numericKey !== index && entryValue !== undefined) {
            next[numericKey] = entryValue;
        }
    }
    return next;
}

/** Bind all 8 Levain performance knobs to undoable parameter controls with live audio preview. */
export function useLevainMacroGestures(deviceId: string, active: boolean, committedMacros: readonly number[]) {
    const controlsRef = useRef<MacroControl[]>([]);
    const [previews, setPreviews] = useState<{ deviceId: string; values: MacroPreviews }>({
        deviceId,
        values: {},
    });

    useEffect(() => {
        if (!active) {
            return undefined;
        }
        let mounted = true;
        const controls = LEVAIN_MACRO_PARAM_IDS.map((_, index) =>
            createLevainMacroControl(deviceId, index, (value) => {
                if (!mounted) {
                    return;
                }
                setPreviews((current) => {
                    const base = current.deviceId === deviceId ? current.values : {};
                    if (value === undefined) {
                        if (!Object.hasOwn(base, index)) {
                            return current.deviceId === deviceId ? current : { deviceId, values: {} };
                        }
                        return { deviceId, values: omitMacroPreview(base, index) };
                    }
                    if (base[index] === value) {
                        return current;
                    }
                    return { deviceId, values: { ...base, [index]: value } };
                });
            })
        );
        const disconnects = controls.map((control) => control.connect());
        controlsRef.current = controls;
        return () => {
            for (const disconnect of disconnects) {
                disconnect();
            }
            mounted = false;
            controlsRef.current = [];
            setPreviews({ deviceId, values: {} });
        };
    }, [deviceId, active]);

    const activePreviews = active && previews.deviceId === deviceId ? previews.values : undefined;
    const displayedMacros = committedMacros.map((value, index) => {
        const preview = activePreviews?.[index];
        return preview !== undefined ? preview : value;
    });

    return {
        displayedMacros,
        change: (index: number, value: number, transient?: boolean) =>
            controlsRef.current[index]?.change(value, transient),
        authority: (index: number) => ({
            acquire: () => controlsRef.current[index]?.gestureAuthority.acquire() ?? -1,
            isCurrent: (token: string | number) =>
                controlsRef.current[index]?.gestureAuthority.isCurrent(token) ?? false,
        }),
        cancel: (index: number) => controlsRef.current[index]?.cancel(),
    };
}
