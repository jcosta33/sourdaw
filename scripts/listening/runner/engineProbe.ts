import { readEngineTitle } from './appStartup';
import { logIgnored } from './harnessError';

import type { Page } from 'playwright';

export type EngineKind = 'native' | 'web-audio' | 'unknown';

/** What the status bar said about the engine while one capture played. */
export type EngineObservation = {
    /** `native` only when every sample read "Engine: native running". */
    kind: EngineKind;
    samples: number;
    /** Distinct headlines (the title up to its first counter) in the order first seen. */
    titles: string[];
    /** The first and last full titles, which carry the running counters. */
    firstTitle: string | null;
    lastTitle: string | null;
};

const HEADLINE_SEPARATOR = ' · ';

const SAMPLE_INTERVAL_MS = 1000;

/** Maps one status-bar engine title to the engine it names. */
export function classifyEngineTitle(title: string | null): EngineKind {
    if (title === null) {
        return 'unknown';
    }
    if (title.startsWith('Engine: native running')) {
        return 'native';
    }
    if (title.startsWith('Engine: Web Audio')) {
        return 'web-audio';
    }
    return 'unknown';
}

/** Folds a list of sampled titles into one observation; any non-native sample makes it non-native. */
export function summarizeEngineTitles(titles: readonly (string | null)[]): EngineObservation {
    const distinct: string[] = [];
    for (const title of titles) {
        const text = (title ?? '(no engine indicator)').split(HEADLINE_SEPARATOR)[0] ?? '';
        if (!distinct.includes(text)) {
            distinct.push(text);
        }
    }
    const kinds = new Set(titles.map(classifyEngineTitle));
    let kind: EngineKind = 'unknown';
    if (titles.length > 0 && kinds.size === 1) {
        kind = classifyEngineTitle(titles[0] ?? null);
    } else if (kinds.has('web-audio')) {
        kind = 'web-audio';
    }
    return {
        kind,
        samples: titles.length,
        titles: distinct,
        firstTitle: titles[0] ?? null,
        lastTitle: titles.at(-1) ?? null,
    };
}

export type EngineSampler = { stop: () => Promise<EngineObservation> };

async function sampleTitle(page: Page, context: string): Promise<string | null> {
    try {
        return await readEngineTitle(page);
    } catch (error) {
        logIgnored(context)(error);
        return null;
    }
}

/** Reads the engine title about once a second until stopped, starting with one read now. */
export function startEngineSampler(page: Page): EngineSampler {
    const titles: (string | null)[] = [];
    const state = { active: true };
    const loop = (async () => {
        while (state.active) {
            titles.push(await sampleTitle(page, 'engine title sample'));
            await new Promise((resolve) => setTimeout(resolve, SAMPLE_INTERVAL_MS));
        }
    })();
    return {
        stop: async () => {
            state.active = false;
            await loop;
            titles.push(await sampleTitle(page, 'final engine title sample'));
            return summarizeEngineTitles(titles);
        },
    };
}
