/** In-place iterative radix-2 FFT. `real` and `imag` must share a power-of-two length. */
export function fft(real: Float64Array, imag: Float64Array, inverse = false): void {
    const size = real.length;
    if (size !== imag.length || size < 1 || (size & (size - 1)) !== 0) {
        throw new Error(`FFT size must be a power of two (got ${size}).`);
    }
    bitReverse(real, imag);
    for (let span = 2; span <= size; span *= 2) {
        const angle = ((inverse ? 2 : -2) * Math.PI) / span;
        const stepReal = Math.cos(angle);
        const stepImag = Math.sin(angle);
        for (let start = 0; start < size; start += span) {
            let twiddleReal = 1;
            let twiddleImag = 0;
            for (let offset = 0; offset < span / 2; offset++) {
                const even = start + offset;
                const odd = even + span / 2;
                const productReal = real[odd]! * twiddleReal - imag[odd]! * twiddleImag;
                const productImag = real[odd]! * twiddleImag + imag[odd]! * twiddleReal;
                real[odd] = real[even]! - productReal;
                imag[odd] = imag[even]! - productImag;
                real[even] = real[even]! + productReal;
                imag[even] = imag[even]! + productImag;
                const nextReal = twiddleReal * stepReal - twiddleImag * stepImag;
                twiddleImag = twiddleReal * stepImag + twiddleImag * stepReal;
                twiddleReal = nextReal;
            }
        }
    }
    if (inverse) {
        for (let index = 0; index < size; index++) {
            real[index] = real[index]! / size;
            imag[index] = imag[index]! / size;
        }
    }
}

function bitReverse(real: Float64Array, imag: Float64Array): void {
    const size = real.length;
    for (let index = 1, reversed = 0; index < size; index++) {
        let bit = size >> 1;
        for (; reversed & bit; bit >>= 1) {
            reversed ^= bit;
        }
        reversed ^= bit;
        if (index < reversed) {
            [real[index], real[reversed]] = [real[reversed]!, real[index]!];
            [imag[index], imag[reversed]] = [imag[reversed]!, imag[index]!];
        }
    }
}

export function nextPowerOfTwo(value: number): number {
    let size = 1;
    while (size < value) {
        size *= 2;
    }
    return size;
}
