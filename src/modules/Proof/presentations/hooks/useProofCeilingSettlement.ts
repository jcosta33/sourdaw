import { useLayoutEffect, useRef } from 'react';

import { notifyUser } from '#/utils/Notification/notifyUser';

import { proofLimiterCeiling, proofLimiterLookahead } from '../../useCases/proofParamBridge/proofLimiterCeiling';
import { proofParamCommit } from '../../useCases/proofParamBridge/proofParamCommit';

export function useProofCeilingSettlement(deviceId: string): (apply: () => void) => void {
    const panelLifetimeRef = useRef<symbol | null>(null);
    useLayoutEffect(() => {
        panelLifetimeRef.current = Symbol();
        return () => {
            panelLifetimeRef.current = null;
        };
    }, [deviceId]);

    function afterCeilingSettlement(apply: () => void): void {
        const settlement =
            proofLimiterCeiling.settlement(deviceId) ??
            proofLimiterLookahead.settlement(deviceId) ??
            proofParamCommit.settlement(deviceId);
        if (!settlement) {
            apply();
            return;
        }
        const lifetime = panelLifetimeRef.current;
        settlement.done
            .then(() => {
                if (lifetime && panelLifetimeRef.current === lifetime && settlement.ownerIsCurrent()) {
                    // An earlier callback can have released another ceiling while this one waited.
                    return afterCeilingSettlement(apply);
                }
                return undefined;
            })
            .catch((error: unknown) => {
                notifyUser(error instanceof Error ? error.message : 'Proof parameter change failed', 'error');
            });
    }

    return afterCeilingSettlement;
}
