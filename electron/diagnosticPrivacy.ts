const MAX_HOME_PREFIX_LENGTH = 256;

const escapeRegExp = (value: string): string => value.replaceAll(/[.*+?^${}()|[\]\\]/gu, '\\$&');

const normalizeHomePrefix = (homeDir: string | undefined): string | undefined => {
    if (homeDir === undefined) {
        return undefined;
    }
    const trimmed = homeDir.trim().replaceAll(/[/\\]+$/gu, '');
    if (trimmed.length <= 1 || trimmed.length > MAX_HOME_PREFIX_LENGTH) {
        return undefined;
    }
    return trimmed;
};

const replaceExactHomeDir = (text: string, homeDir: string | undefined): string => {
    const normalized = normalizeHomePrefix(homeDir);
    if (normalized === undefined) {
        return text;
    }
    const variants = new Set<string>([normalized]);
    if (normalized.includes('\\')) {
        variants.add(normalized.replaceAll('\\', '/'));
        variants.add(normalized.replaceAll('\\', '\\\\'));
    }
    const sorted = [...variants].sort((left, right) => right.length - left.length);
    let result = text;
    for (const variant of sorted) {
        result = result.replaceAll(new RegExp(escapeRegExp(variant), 'giu'), '~');
    }
    return result;
};

export const redactDiagnosticText = (text: string, options?: { readonly homeDir?: string }): string => {
    let redacted = replaceExactHomeDir(text, options?.homeDir);

    redacted = redacted
        .replaceAll(/\/Users\/[^/\s"'`<>|;,:()[\]\\]+(?: [^\s/\\"'`<>|;,:()[\]]+){1,3}(?=\/)/giu, '~')
        .replaceAll(/\/Users\/[^/\s"'`<>|;,:()[\]\\]+/giu, '~')
        .replaceAll(/\/home\/[^/\s"'`<>|;,:()[\]\\]+(?: [^\s/\\"'`<>|;,:()[\]]+){1,3}(?=\/)/giu, '~')
        .replaceAll(/\/home\/[^/\s"'`<>|;,:()[\]\\]+/giu, '~')
        .replaceAll(/[A-Za-z]:\\\\Users\\\\[^\\\s"'`<>|;,:()[\]]+(?: [^\s/\\"'`<>|;,:()[\]]+){1,3}(?=\\\\)/giu, '~')
        .replaceAll(/[A-Za-z]:\\\\Users\\\\[^\\\s"'`<>|;,:()[\]]+/giu, '~')
        .replaceAll(/[A-Za-z]:\\Users\\[^\\\s"'`<>|;,:()[\]]+(?: [^\s/\\"'`<>|;,:()[\]]+){1,3}(?=\\)/giu, '~')
        .replaceAll(/[A-Za-z]:\\Users\\[^\\\s"'`<>|;,:()[\]]+/giu, '~')
        .replaceAll(/[A-Za-z]:\/Users\/[^/\s"'`<>|;,:()[\]\\]+(?: [^\s/\\"'`<>|;,:()[\]]+){1,3}(?=\/)/giu, '~')
        .replaceAll(/[A-Za-z]:\/Users\/[^/\s"'`<>|;,:()[\]\\]+/giu, '~');

    redacted = redacted
        .replaceAll(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gu, '$1[REDACTED]:[REDACTED]@')
        .replaceAll(/(Authorization\\?["']?\s*:\s*\\?["']?)(?:(?:Bearer|Basic)\s+)?[^\s\r\n"'\\]+/giu, '$1[REDACTED]')
        .replaceAll(/(x-api-key\\?["']?\s*:\s*\\?["']?)[^\s\r\n"'\\]+/giu, '$1[REDACTED]')
        .replaceAll(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/giu, 'Bearer [REDACTED]')
        .replaceAll(/\bBasic\s+[A-Za-z0-9+/=]{6,}/giu, 'Basic [REDACTED]')
        .replaceAll(/\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{12,}\b/gu, '[REDACTED]')
        .replaceAll(/\bAIza[0-9A-Za-z_-]{20,}\b/gu, '[REDACTED]')
        .replaceAll(/\bgsk_[A-Za-z0-9_-]{16,}\b/gu, '[REDACTED]')
        .replaceAll(/\bxai-[A-Za-z0-9_-]{16,}\b/gu, '[REDACTED]')
        .replaceAll(/\bhf_[A-Za-z0-9_-]{16,}\b/gu, '[REDACTED]')
        .replaceAll(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b/gu, '[REDACTED]')
        .replaceAll(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/gu, '[REDACTED]')
        .replaceAll(/([?&]key=)([^\s"'&,;)}\]\\]+)/giu, '$1[REDACTED]')
        .replaceAll(
            /((?:api[-_]?key|access[-_]?token|refresh[-_]?token|auth[-_]?token|client[-_]?secret|id[-_]?token|token|secret|password|passwd)\\?["']?\s*[:=]\s*\\?["']?)([^\s"'&,;)}\]\\]+)/giu,
            '$1[REDACTED]'
        );

    return redacted;
};

export const redactDiagnosticPath = (filePath: string, homeDir?: string): string =>
    redactDiagnosticText(filePath, homeDir !== undefined ? { homeDir } : undefined);
