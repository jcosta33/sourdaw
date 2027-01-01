import { createNewerDocumentVersionError } from '../../errors/NewerDocumentVersionError';
import { createSdawFormatError } from '../../errors/SdawFormatError';
import { type DocumentBundle } from '../../models/CrdtDocumentTypes';

import { FORMAT_VERSION, SDAW_MAGIC } from './helpers';

function verifySdawHeader(bytes: Uint8Array, view: DataView): { docCount: number; offset: number } {
    if (bytes.length < 8) {
        throw createSdawFormatError('Invalid .sdaw file: too short');
    }

    for (let index = 0; index < 4; index++) {
        if (bytes[index] !== SDAW_MAGIC[index]) {
            throw createSdawFormatError('Invalid .sdaw file: bad magic bytes');
        }
    }

    const version = view.getUint16(4, true);
    if (version > FORMAT_VERSION) {
        throw createNewerDocumentVersionError(`Unsupported .sdaw version: ${version} (expected ${FORMAT_VERSION})`);
    }
    if (version !== FORMAT_VERSION) {
        throw createSdawFormatError(`Unsupported .sdaw version: ${version} (expected ${FORMAT_VERSION})`);
    }

    return { docCount: view.getUint16(6, true), offset: 8 };
}

/**
 * Decode an .sdaw binary into a document bundle.
 */
export function decodeSdawFile(bytes: Uint8Array): DocumentBundle {
    // `fatal` is required for parity with the Rust decoder, which rejects a DocId
    // that is not valid UTF-8 (`String::from_utf8` in `daw-collab`'s `decode_sdaw`).
    // A default `TextDecoder` is non-fatal: it substitutes U+FFFD and the decode
    // *succeeds*, so a corrupted file would load its document under a mangled key
    // and silently orphan it on this side while erroring on the other.
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const header = verifySdawHeader(bytes, view);
    const { docCount } = header;
    let { offset } = header;

    const bundle: DocumentBundle = new Map();

    for (let index = 0; index < docCount; index++) {
        // Read DocId
        if (offset + 4 > bytes.length) {
            throw createSdawFormatError(`Truncated at document ${index} DocId length`);
        }
        const idLen = view.getUint32(offset, true);
        offset += 4;

        if (offset + idLen > bytes.length) {
            throw createSdawFormatError(`Truncated at document ${index} DocId`);
        }
        let docId: string;
        try {
            docId = decoder.decode(bytes.subarray(offset, offset + idLen));
        } catch {
            // Matches the Rust decoder's message for the same input.
            throw createSdawFormatError(`Invalid UTF-8 in document ${index} DocId`);
        }
        offset += idLen;

        // Read data
        if (offset + 4 > bytes.length) {
            throw createSdawFormatError(`Truncated at document ${index} data length`);
        }
        const dataLen = view.getUint32(offset, true);
        offset += 4;

        if (offset + dataLen > bytes.length) {
            throw createSdawFormatError(`Truncated at document ${index} data`);
        }
        const data = bytes.slice(offset, offset + dataLen);
        offset += dataLen;

        bundle.set(docId, data);
    }

    return bundle;
}
