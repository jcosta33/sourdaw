import { bytesToBase64 } from '#/utils/base64';

// -- Invite compression --
// Invites embed a full ICE-complete SDP, which can be several KB.
// Compressing with deflate-raw before base64 keeps QR codes scannable
// and makes copy-paste strings manageable.
// The 'z:' prefix lets joiners detect and decompress transparently,
// so old uncompressed invites continue to work during any transition.

async function readAllChunks(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
    const chunks: Uint8Array[] = [];
    const reader = stream.getReader();
    for (;;) {
        const { done, value } = await reader.read();
        if (done) {
            break;
        }
        chunks.push(value);
    }
    const total = chunks.reduce((node, context) => node + context.length, 0);
    const result = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        result.set(chunk, offset);
        offset += chunk.length;
    }
    return result;
}

async function compressInvite(json: string): Promise<string> {
    const bytes = new TextEncoder().encode(json);
    const stream = new CompressionStream('deflate-raw');
    const writer = stream.writable.getWriter();
    void writer.write(bytes);
    void writer.close();
    const result = await readAllChunks(stream.readable);
    return `z:${bytesToBase64(result)}`;
}

async function decompressInvite(raw: string): Promise<string> {
    if (!raw.startsWith('z:')) {
        // Legacy uncompressed invite. The encoder this replaced was
        // `btoa(JSON.stringify(invite))`, and `btoa` takes a binary string —
        // one code unit per byte — so a legacy invite is base64 of Latin-1,
        // not of UTF-8. `atob` is its exact inverse. UTF-8-decoding these
        // bytes instead would mangle every Latin-1-range name (e.g. "José"),
        // and no other non-ASCII class exists here: `btoa` threw at encode
        // time on anything above U+00FF, so such an invite was never minted.
        return atob(raw);
    }
    const binary = atob(raw.slice(2));
    const bytes = Uint8Array.from(binary, (context) => context.charCodeAt(0));
    const stream = new DecompressionStream('deflate-raw');
    const writer = stream.writable.getWriter();
    void writer.write(bytes);
    void writer.close();
    const result = await readAllChunks(stream.readable);
    return new TextDecoder().decode(result);
}

/** Invite compression with the transparent `z:` tag and legacy Latin-1 decoding. */
export const sessionInviteCodec = {
    compressInvite,
    decompressInvite,
};
