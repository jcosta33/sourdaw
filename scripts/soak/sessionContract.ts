import { type SoakSessionAdapter } from './runner';

export type WebSoakSessionOptions = {
    projectPath: string;
    trackCount?: number;
    seed?: number;
    durationBeats?: number;
    nowMs?: () => number;
    sleepMs?: (ms: number) => Promise<void>;
};

export type WebSoakSessionModule = {
    createWebSoakSession: (options: WebSoakSessionOptions) => Promise<SoakSessionAdapter>;
};
