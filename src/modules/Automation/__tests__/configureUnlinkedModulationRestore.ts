import { compoundModulationRestorePort } from '../ports/compoundModulationRestore';

export function configureUnlinkedModulationRestore(): void {
    compoundModulationRestorePort.configure({
        kept: (device) => {
            if (device.type !== 'builtin-filter') {
                throw new Error('Expected the unlinked filter fixture');
            }
            return undefined;
        },
        derive: () => {
            throw new Error('Unexpected linked derivation');
        },
        readAutomation: () => {
            throw new Error('Unexpected compound automation read');
        },
        write: () => {
            throw new Error('Unexpected compound write');
        },
    });
}
