/** Concatenates consecutive capture windows and keeps exactly the first `frames` samples. */
export function joinAndTrim(parts: readonly Float32Array[], frames: number): Float32Array {
    const joined = new Float32Array(frames);
    let offset = 0;
    for (const part of parts) {
        if (offset >= frames) {
            break;
        }
        const take = Math.min(part.length, frames - offset);
        joined.set(part.subarray(0, take), offset);
        offset += take;
    }
    return joined;
}
