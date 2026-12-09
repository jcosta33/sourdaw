import { PACKAGED_RUNTIME_MARKER, PACKAGED_RUNTIME_VERSION_FIELD } from '../electron/packagedRuntimeVersion.ts';

import { type PackagedAppOutput } from './packagedAppSession.ts';

type RuntimeObservation = {
    node: string;
    electron: string;
    channel: 'stdout';
    artifactSha256: string;
    head: string;
    platform: string;
    arch: string;
    launchMethod: string;
};

const RUNTIME_LINE = new RegExp(
    `^${PACKAGED_RUNTIME_MARKER} node=(${PACKAGED_RUNTIME_VERSION_FIELD}) electron=(${PACKAGED_RUNTIME_VERSION_FIELD})\r?$`,
    'u'
);

export function bindRuntimeObservation(
    output: PackagedAppOutput | undefined,
    artifactSha256: string | undefined,
    binding: Pick<RuntimeObservation, 'head' | 'platform' | 'arch' | 'launchMethod'>
): { runtimeObservation?: RuntimeObservation } {
    if (output === undefined || artifactSha256 === undefined) {
        return {};
    }
    const lines = output.stdout.split('\n');
    const incompleteLine = lines.pop();
    const records = lines.filter((line) => line.includes(PACKAGED_RUNTIME_MARKER));
    const record = records[0];
    const match = records.length === 1 && record !== undefined ? RUNTIME_LINE.exec(record) : null;
    const node = match?.[1];
    const electron = match?.[2];
    if (
        node === undefined ||
        electron === undefined ||
        incompleteLine?.includes(PACKAGED_RUNTIME_MARKER) ||
        output.stderr.includes(PACKAGED_RUNTIME_MARKER)
    ) {
        console.warn('Expected one complete packaged runtime version line on stdout and no marker on stderr.');
        return {};
    }

    const { head, platform, arch, launchMethod } = binding;
    return {
        runtimeObservation: {
            node,
            electron,
            channel: 'stdout',
            artifactSha256,
            head,
            platform,
            arch,
            launchMethod,
        },
    };
}
