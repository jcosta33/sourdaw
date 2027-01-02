import { type SoakSessionAdapter } from './runner';

export type WebSoakSessionOptions = {
    projectPath: string;
    sleepMs: (ms: number) => Promise<void>;
    trackCount?: number;
    seed?: number;
    durationBeats?: number;
    nowMs?: () => number;
};

export type WebSoakSessionModule = {
    createWebSoakSession: (options: WebSoakSessionOptions) => Promise<SoakSessionAdapter>;
};
