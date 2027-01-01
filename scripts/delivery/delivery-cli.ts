import { DELIVER_USAGE, parseCliArgs } from '../deliverCliArgs.ts';
import { fail } from '../prContract.ts';
import { runRecoverDeliveryLockCli, type DeliveryLockRecoveryDependencies } from '../recoverDeliveryLock.ts';

import { type DeliverCliDependencies, type DeliveryCoordinatorDependencies } from './contracts.ts';
import { coordinateDelivery } from './delivery-coordinator.ts';

function isDeliveryCoordinatorDependencies(
    dependencies: DeliverCliDependencies | undefined
): dependencies is DeliveryCoordinatorDependencies {
    return dependencies !== undefined && 'primaryRoot' in dependencies;
}

function recoveryDependencies(
    dependencies: DeliverCliDependencies | undefined
): DeliveryLockRecoveryDependencies | undefined {
    if (dependencies === undefined || isDeliveryCoordinatorDependencies(dependencies)) {
        return undefined;
    }
    return dependencies.recovery ?? { trustedLauncher: dependencies.trustedLauncher };
}

export async function runDeliverCli(args: string[], dependencies?: DeliverCliDependencies): Promise<number> {
    const parsed = parseCliArgs(args);
    if (parsed.help) {
        console.log(DELIVER_USAGE);
        return 0;
    }
    if (parsed.recoverLockArgs !== undefined) {
        return runRecoverDeliveryLockCli(parsed.recoverLockArgs, recoveryDependencies(dependencies));
    }
    if (parsed.number === undefined) {
        fail('usage: pnpm deliver <pr-number>');
    }
    await coordinateDelivery(
        parsed.number,
        isDeliveryCoordinatorDependencies(dependencies) ? dependencies : undefined,
        parsed.manualTestReport
    );
    return 0;
}
