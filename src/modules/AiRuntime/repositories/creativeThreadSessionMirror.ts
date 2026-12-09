import { logger } from '#/infra/logger/appLogger';

import {
    ageCreativeThreadMirror,
    type CreativeThreadMirror,
    type CreativeThreadOutcome,
    type CreativeThreadScope,
    decodeCreativeThreadMirror,
    encodeCreativeThreadMirror,
    withCreativeThreadOutcome,
} from '../stores/creativeThreadSessionMirror';

const CREATIVE_THREAD_SESSION_KEY = 'sourdaw-creative-thread-session';

function readCreativeThreadSession(): CreativeThreadMirror | null {
    try {
        return decodeCreativeThreadMirror(sessionStorage.getItem(CREATIVE_THREAD_SESSION_KEY));
    } catch {
        return null;
    }
}

function clearCreativeThreadSession(): void {
    try {
        sessionStorage.removeItem(CREATIVE_THREAD_SESSION_KEY);
    } catch {
        logger.warn('Could not remove retained creative chat context from session storage');
    }
}

function writeCreativeThreadSession(mirror: CreativeThreadMirror): void {
    try {
        const raw = encodeCreativeThreadMirror(mirror);
        if (raw !== null) {
            sessionStorage.setItem(CREATIVE_THREAD_SESSION_KEY, raw);
            return;
        }
    } catch {
        logger.warn('Could not write creative chat context to session storage');
    }
    clearCreativeThreadSession();
}

function rememberCreativeThreadOutcome(
    scope: CreativeThreadScope,
    outcome: CreativeThreadOutcome,
    priorOutcomes: readonly CreativeThreadOutcome[]
): void {
    const next = withCreativeThreadOutcome(scope, outcome, priorOutcomes);
    if (next !== null) {
        writeCreativeThreadSession(next);
    }
}

function ageCreativeThreadSession(): void {
    const saved = readCreativeThreadSession();
    if (saved !== null) {
        writeCreativeThreadSession(ageCreativeThreadMirror(saved));
    }
}

/** Owns the creative thread's single browser session key. */
export const creativeThreadSessionMirror = {
    read: readCreativeThreadSession,
    clear: clearCreativeThreadSession,
    remember: rememberCreativeThreadOutcome,
    age: ageCreativeThreadSession,
};
