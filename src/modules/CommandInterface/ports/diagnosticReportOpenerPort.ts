type DiagnosticReportOpener = {
    open: () => void;
};

let registeredOpener: DiagnosticReportOpener | null = null;

/**
 * CommandInterface may not import WorkspaceShell, which owns the diagnostic
 * report dialog, so the composition root fills this from WorkspaceShell's
 * contract surface.
 */
export const diagnosticReportOpenerPort = {
    /**
     * Registering the identical opener again is a no-op, so repeated bootstrap
     * registration succeeds while conflicting overrides throw.
     */
    configure(opener: DiagnosticReportOpener): void {
        if (registeredOpener === null) {
            registeredOpener = opener;
            return;
        }
        if (registeredOpener.open !== opener.open) {
            throw new Error('diagnosticReportOpenerPort.configure: the opener differs from the registered one');
        }
    },
    /** Reading before registration throws rather than silently failing to open the dialog. */
    read(caller: string): DiagnosticReportOpener {
        if (registeredOpener === null) {
            throw new Error(
                `${caller}: the diagnostic report opener is not registered; call registerSupportingServicePorts() from #/app/registerSupportingServicePorts (bootstrap does this)`
            );
        }
        return registeredOpener;
    },
};
