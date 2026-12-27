export async function sha256WhisperModelBytes(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
    const platform: { crypto?: { subtle?: SubtleCrypto } } = globalThis;
    const subtle = platform.crypto?.subtle;
    if (!subtle) {
        throw new TypeError('Web Crypto is required to verify the Whisper model download');
    }
    const digest = await subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest))
        .map((byte) => byte.toString(16).padStart(2, '0'))
        .join('');
}
