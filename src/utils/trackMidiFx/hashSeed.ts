const FNV_OFFSET_BASIS = 2_166_136_261;
const FNV_PRIME = 16_777_619;

/** A stable 32-bit seed for a text key (FNV-1a), so a deterministic generator can be started from it. */
export function hashSeed(key: string): number {
    let hash = FNV_OFFSET_BASIS;
    for (let index = 0; index < key.length; index++) {
        hash = Math.imul((hash ^ key.charCodeAt(index)) >>> 0, FNV_PRIME) >>> 0;
    }
    return hash;
}
