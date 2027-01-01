import { useEffect, useRef, useState } from 'react';

import { type MicPositionType } from '../../models/LevainPatch';
import { LEVAIN_MACRO_PARAM_IDS } from '../../useCases/levainMacros';
import { createLevainMacroControl } from '../../useCases/levainParamBridge/createLevainMacroControl';

type MacroControl = ReturnType<typeof createLevainMacroControl>;
type MacroPreviews = Partial<Record<number, number>>;

/** Bind all 8 Levain performance knobs to undoable parameter controls with live audio preview. */
export function useLevainMacroGestures(
    deviceId: string,
    active: boolean,
    committedMacros: readonly number[],
    bank: readonly (MicPositionType | null)[] | null | undefined
) {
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
                        const next = { ...base };
                        delete next[index];
                        return { deviceId, values: next };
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
            mounted = false;
            for (const disconnect of disconnects) {
                disconnect();
            }
            controlsRef.current = [];
        };
    }, [deviceId, active, bank]);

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
            isCurrent: (token: string | number) => controlsRef.current[index]?.gestureAuthority.isCurrent(token) ?? false,
        }),
        cancel: (index: number) => controlsRef.current[index]?.cancel(),
    };
}
