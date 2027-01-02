import { type ProjectStartupFolderFailureReason } from '../../../stores/projectLoadFailureStore';
import { folderSaveFailureNotice } from '../saveProject/folderSaveFailureNotice';

const PERMISSION_MESSAGE_RE = /permission|not allowed|read-?only/i;
const DAMAGED_MESSAGE_RE = /manifest|snapshot|integrity|pcm|branch|document|media references|identity/i;
const NOT_FOUND_MESSAGE_RE = /not found|unplugged|disconnected|no such file/i;

function readErrorStringField(target: object, key: string): string {
    const value: unknown = Reflect.get(target, key);
    return typeof value === 'string' ? value : '';
}

function readErrorFields(error: unknown): { name: string; code: string; message: string } {
    if (typeof error === 'object' && error !== null) {
        return {
            name: readErrorStringField(error, 'name'),
            code: readErrorStringField(error, 'code'),
            message: readErrorStringField(error, 'message'),
        };
    }
    return { name: '', code: '', message: typeof error === 'string' ? error : '' };
}

function isPermissionError(candidate: unknown): boolean {
    const { name, message } = readErrorFields(candidate);
    return name === 'NotAllowedError' || name === 'SecurityError' || PERMISSION_MESSAGE_RE.test(message);
}

function isDamagedFolderError(candidate: unknown): boolean {
    const { name, message } = readErrorFields(candidate);
    return candidate instanceof SyntaxError || name === 'SyntaxError' || DAMAGED_MESSAGE_RE.test(message);
}

function isMissingFolderError(candidate: unknown): boolean {
    const { name, code, message } = readErrorFields(candidate);
    return name === 'NotFoundError' || code === 'ENOENT' || NOT_FOUND_MESSAGE_RE.test(message);
}

/** Classify why reopening a project's remembered startup folder failed. */
export function classifyStartupFolderFailureReason(error: unknown): ProjectStartupFolderFailureReason {
    const chain = folderSaveFailureNotice.collectErrorChain(error);
    if (chain.some(isPermissionError)) {
        return 'permission-needed';
    }
    // Check structural/manifest damage before NotFoundError so a missing manifest.json
    // inside an existing project folder classifies as damaged rather than missing.
    if (chain.some(isDamagedFolderError)) {
        return 'folder-damaged';
    }
    if (chain.some(isMissingFolderError)) {
        return 'folder-missing';
    }
    return 'folder-damaged';
}
