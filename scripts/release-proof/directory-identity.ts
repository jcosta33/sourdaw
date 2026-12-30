import { lstatSync } from 'node:fs';

import { type DirectoryIdentity, type ReleaseProofPublicationIdentity } from './contracts.ts';

export function internalDirectoryIdentity(identity: ReleaseProofPublicationIdentity): DirectoryIdentity {
    return { dev: BigInt(identity.dev), ino: BigInt(identity.ino) };
}

export function directoryIdentity(path: string): DirectoryIdentity {
    const metadata = lstatSync(path, { bigint: true });
    return { dev: metadata.dev, ino: metadata.ino };
}

export function sameDirectoryIdentity(left: DirectoryIdentity, right: DirectoryIdentity): boolean {
    return left.dev === right.dev && left.ino === right.ino;
}
