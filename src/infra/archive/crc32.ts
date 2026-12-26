const CRC32_TABLE = Uint32Array.from({ length: 256 }, (_, index) => {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
        value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
    }
    return value >>> 0;
});

export type IncrementalCrc32 = {
    update: (bytes: Uint8Array) => void;
    digest: () => number;
};

export function createCrc32(): IncrementalCrc32 {
    let crc = 0xffffffff;
    return {
        update(bytes: Uint8Array): void {
            for (let index = 0; index < bytes.byteLength; index += 1) {
                const byte = bytes[index] ?? 0;
                crc = (CRC32_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8);
            }
        },
        digest(): number {
            return (crc ^ 0xffffffff) >>> 0;
        },
    };
}
