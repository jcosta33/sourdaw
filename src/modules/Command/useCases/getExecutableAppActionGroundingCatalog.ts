import { getExecutableCommandRegistrations } from './getExecutableCommandRegistrations';

/** The intent vocabulary of every visible command. */
export function getExecutableAppActionGroundingCatalog() {
    return getExecutableCommandRegistrations()
        .filter((registration) => registration.discoverability === 'visible')
        .map((registration) => ({
            actionType: registration.actionType,
            intentPhrases: [...registration.intentPhrases],
        }));
}
