const RELEASES_PATH_PREFIX = '/jcosta33/sourdaw/releases/';

export const OFFICIAL_RELEASES_URL_PREFIX = 'https://github.com/jcosta33/sourdaw/releases/';

export const isOfficialReleaseUrl = (raw: unknown): raw is string => {
    if (typeof raw !== 'string' || raw.trim() !== raw) {
        return false;
    }
    const parsed = URL.parse(raw);
    if (parsed === null) {
        return false;
    }
    if (
        parsed.protocol !== 'https:' ||
        parsed.hostname !== 'github.com' ||
        parsed.username !== '' ||
        parsed.password !== '' ||
        parsed.port !== ''
    ) {
        return false;
    }
    if (!parsed.pathname.startsWith(RELEASES_PATH_PREFIX)) {
        return false;
    }
    const tail = parsed.pathname.slice(RELEASES_PATH_PREFIX.length);
    return tail.length > 0 && !tail.includes('..');
};
