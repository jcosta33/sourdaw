import { useEffect, useRef } from 'react';

import { type CrustPatch } from '../../models/CrustPatch';
import { createCrustParameterGesture } from '../../useCases/createCrustParameterGesture';

export function useCrustParameterGesture(deviceId: string) {
    const controller = useRef<ReturnType<typeof createCrustParameterGesture> | null>(null);
    useEffect(() => {
        const current = createCrustParameterGesture(deviceId);
        controller.current = current;
        return () => {
            current.dispose();
            if (controller.current === current) {
                controller.current = null;
            }
        };
    }, [deviceId]);
    return {
        start: (key: keyof CrustPatch) => controller.current?.start(key) ?? -1,
        authority: (key: keyof CrustPatch) => ({
            acquire: () => controller.current?.start(key) ?? -1,
            isCurrent: (token: string | number) => controller.current?.isCurrent(key, token) ?? false,
        }),
        change: (key: keyof CrustPatch, value: number, options?: { transient?: boolean; recordingSample?: boolean }) =>
            controller.current?.change(key, value, options?.transient ?? false, options?.recordingSample ?? true),
        capture: (key: keyof CrustPatch) => {
            const current = controller.current;
            return (value: number) => {
                if (!current) {
                    return;
                }
                current.start(key);
                void current.change(key, value, false, true);
            };
        },
        settle: (key: keyof CrustPatch) => controller.current?.settle(key),
        cancel: (key: keyof CrustPatch) => controller.current?.cancel(key),
    };
}
