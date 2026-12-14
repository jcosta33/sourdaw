type AgentProjectInspectionInput = {
    projectDocument: Readonly<Record<string, unknown>>;
    targetIds: readonly string[];
};

type AgentProjectInspection = {
    audioGraphValid: boolean;
    projectInvariantsValid: boolean;
    targetFingerprints: Readonly<Record<string, string>>;
};

type AgentProjectInspectionProvider = (input: AgentProjectInspectionInput) => AgentProjectInspection;

let provider: AgentProjectInspectionProvider | null = null;

export const agentProjectInspectionPort = {
    /**
     * Returns the registered inspection. A caller that treats a failed inspection as an answer takes
     * this before its `try`, so a wiring fault is never reported as an inspection that failed.
     */
    inspector(): AgentProjectInspectionProvider {
        if (provider === null) {
            throw new Error(
                'agentProjectInspectionPort.inspector: no project inspection provider is registered; call agentProjectInspectionPort.setProvider() from registerCorePorts() in src/app/bootstrap.ts'
            );
        }
        return provider;
    },
    setProvider(nextProvider: AgentProjectInspectionProvider): void {
        provider = nextProvider;
    },
};
