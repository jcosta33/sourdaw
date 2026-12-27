export type StartedServer = {
    origin: string;
    close: () => Promise<void>;
};

export function startServer(repoRoot: string): Promise<StartedServer>;
