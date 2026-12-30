import { validateLintLedgerCrossing } from '../deliverLedgerMeasurement.ts';
import { observeDeliveryPair, type DeliveryPair } from '../deliveryRemoteInspection.ts';
import { fail } from '../prContract.ts';

import { type DeliveryPort } from './contracts.ts';

/** How many times main may move under one delivery before it stops. */
export const MAIN_MOVE_LIMIT = 6;

export type MainProofPass = { kind: 'proven'; pair: DeliveryPair } | { kind: 'main-moved' };

export type MainProof = {
    /** Returns a pair whose main was proven and was still live afterwards, proving again while it moves. */
    proveLiveMain: () => DeliveryPair;
    /**
     * One pass, for a caller whose other reads go stale while main is proven again. Counts a move, and
     * throws once no further round is allowed.
     */
    proveLiveMainOnce: () => MainProofPass;
    /** Counts a merge refused because main moved; false when no further round is allowed. */
    recordRefusedMerge: () => boolean;
    limitRefusal: () => string;
};

function proveDeliveryPair(number: number, pair: DeliveryPair, port: DeliveryPort): void {
    validateLintLedgerCrossing(
        { number, headRefOid: pair.head },
        {
            ...port,
            lintLedgerCrossing: () => {
                const crossing = port.lintLedgerCrossing(pair);
                if (crossing.main !== pair.main) {
                    fail(`PR #${number} lint ledger proof has a different main`);
                }
                return crossing;
            },
        }
    );
}

export function createMainProof(number: number, head: string, port: DeliveryPort): MainProof {
    let moves = 0;
    let fetchedMain: string | undefined;

    const limitRefusal = () =>
        `PR #${number} main moved ${moves} times during this delivery; nothing conflicts, ` +
        `run pnpm deliver ${number} again when main is quieter`;

    const countMove = (event: string): boolean => {
        moves += 1;
        if (moves > MAIN_MOVE_LIMIT) {
            return false;
        }
        port.log(`PR #${number} ${event}; proving again (${moves} of ${MAIN_MOVE_LIMIT})`);
        return true;
    };

    const proveLiveMainOnce = (): MainProofPass => {
        const pair = observeDeliveryPair(number, head, port);
        if (pair.main !== fetchedMain) {
            port.fetch(number);
            fetchedMain = pair.main;
        }

        // Proven even for an unchanged main: the measurement runs that admit a crossing can change.
        proveDeliveryPair(number, pair, port);

        const live = observeDeliveryPair(number, head, port);
        if (live.main === pair.main) {
            return { kind: 'proven', pair };
        }
        if (!countMove(`main moved to ${live.main.slice(0, 10)}`)) {
            fail(limitRefusal());
        }
        return { kind: 'main-moved' };
    };

    const proveLiveMain = (): DeliveryPair => {
        for (;;) {
            const pass = proveLiveMainOnce();
            if (pass.kind === 'proven') {
                return pass.pair;
            }
        }
    };

    return {
        proveLiveMain,
        proveLiveMainOnce,
        recordRefusedMerge: () => countMove('main moved during the merge'),
        limitRefusal,
    };
}
