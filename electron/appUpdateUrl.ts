const RELEASES_PATH_PREFIX = '/jcosta33/sourdaw/releases/';

export const OFFICIAL_RELEASES_URL_PREFIX = 'https://github.com/jcosta33/sourdaw/releases/';

const hasDisallowedUrlChar = (raw: string): boolean => {
    for (let index = 0; index < raw.length; index += 1) {
        const code = raw.charCodeAt(index);
        if (code <= 0x20 || code === 0x7f || code === 0x5c) {
            return true;
        }
    }
    return false;
};

export const isOfficialReleaseUrl = (raw: unknown): raw is string => {
    if (typeof raw !== 'string' || hasDisallowedUrlChar(raw)) {
        return false;
    }
    const parsed = URL.parse(raw);
    if (parsed === null || parsed.href !== raw) {
        return false;
    }
    if (
        parsed.protocol !== 'https:' ||
        parsed.hostname !== 'github.com' ||
        parsed.username !== '' ||
        parsed.password !== '' ||
        parsed.port !== '' ||
        parsed.search !== '' ||
        parsed.hash !== ''
    ) {
        return false;
    }
    if (!parsed.pathname.startsWith(RELEASES_PATH_PREFIX)) {
        return false;
    }
    const tail = parsed.pathname.slice(RELEASES_PATH_PREFIX.length);
    if (tail.length === 0 || /%(?:2e|2f|5c)/iu.test(tail)) {
        return false;
    }
    try {
        const decoded = decodeURIComponent(tail);
        return !decoded.includes('..') && !decoded.includes('\\') && !decoded.includes('\0');
    } catch {
        return false;
    }
};
