function skipJsonWhitespace(source: string, index: number): number {
    while (index < source.length && /\s/u.test(source[index] ?? '')) {
        index += 1;
    }
    return index;
}

function readJsonStringToken(source: string, start: number): { value: string; end: number } {
    if (source[start] !== '"') {
        throw new Error('expected JSON string');
    }
    let index = start + 1;
    while (index < source.length) {
        const character = source[index];
        if (character === '"') {
            const end = index + 1;
            const value: unknown = JSON.parse(source.slice(start, end));
            if (typeof value !== 'string') {
                throw new Error('invalid JSON string');
            }
            return { value, end };
        }
        if (character === '\\') {
            index += 2;
            continue;
        }
        if (character === undefined || character < ' ') {
            throw new Error('invalid JSON string');
        }
        index += 1;
    }
    throw new Error('unterminated JSON string');
}

function readJsonNumberEnd(source: string, start: number): number {
    let index = start;
    if (source[index] === '-') {
        index += 1;
    }
    const firstDigit = source[index];
    if (firstDigit === '0') {
        index += 1;
    } else {
        if (firstDigit === undefined || firstDigit < '1' || firstDigit > '9') {
            throw new Error('invalid JSON number');
        }
        index += 1;
        while (index < source.length) {
            const digit = source[index];
            if (digit === undefined || digit < '0' || digit > '9') {
                break;
            }
            index += 1;
        }
    }
    if (source[index] === '.') {
        index += 1;
        const fractionDigit = source[index];
        if (fractionDigit === undefined || fractionDigit < '0' || fractionDigit > '9') {
            throw new Error('invalid JSON number');
        }
        index += 1;
        while (index < source.length) {
            const digit = source[index];
            if (digit === undefined || digit < '0' || digit > '9') {
                break;
            }
            index += 1;
        }
    }
    const exponent = source[index];
    if (exponent === 'e' || exponent === 'E') {
        index += 1;
        const sign = source[index];
        if (sign === '+' || sign === '-') {
            index += 1;
        }
        const exponentDigit = source[index];
        if (exponentDigit === undefined || exponentDigit < '0' || exponentDigit > '9') {
            throw new Error('invalid JSON number');
        }
        index += 1;
        while (index < source.length) {
            const digit = source[index];
            if (digit === undefined || digit < '0' || digit > '9') {
                break;
            }
            index += 1;
        }
    }
    return index;
}

function readJsonLiteralEnd(source: string, start: number, literal: 'true' | 'false' | 'null'): number {
    if (!source.startsWith(literal, start)) {
        throw new Error(`invalid JSON literal ${literal}`);
    }
    return start + literal.length;
}

function scanJsonValueForDuplicateMembers(source: string, start: number): number {
    const index = skipJsonWhitespace(source, start);
    const character = source[index];
    if (character === '{') {
        return scanJsonObjectForDuplicateMembers(source, index);
    }
    if (character === '[') {
        return scanJsonArrayForDuplicateMembers(source, index);
    }
    if (character === '"') {
        return readJsonStringToken(source, index).end;
    }
    if (character === 't') {
        return readJsonLiteralEnd(source, index, 'true');
    }
    if (character === 'f') {
        return readJsonLiteralEnd(source, index, 'false');
    }
    if (character === 'n') {
        return readJsonLiteralEnd(source, index, 'null');
    }
    return readJsonNumberEnd(source, index);
}

function scanJsonObjectForDuplicateMembers(source: string, start: number): number {
    let index = skipJsonWhitespace(source, start + 1);
    const keys = new Set<string>();
    if (source[index] === '}') {
        return index + 1;
    }
    while (true) {
        const key = readJsonStringToken(source, index);
        if (keys.has(key.value)) {
            throw new Error(`duplicate key ${key.value}`);
        }
        keys.add(key.value);
        index = skipJsonWhitespace(source, key.end);
        if (source[index] !== ':') {
            throw new Error('expected object colon');
        }
        index = scanJsonValueForDuplicateMembers(source, index + 1);
        index = skipJsonWhitespace(source, index);
        if (source[index] === '}') {
            return index + 1;
        }
        if (source[index] !== ',') {
            throw new Error('expected object comma');
        }
        index = skipJsonWhitespace(source, index + 1);
    }
}

function scanJsonArrayForDuplicateMembers(source: string, start: number): number {
    let index = skipJsonWhitespace(source, start + 1);
    if (source[index] === ']') {
        return index + 1;
    }
    while (true) {
        index = scanJsonValueForDuplicateMembers(source, index);
        index = skipJsonWhitespace(source, index);
        if (source[index] === ']') {
            return index + 1;
        }
        if (source[index] !== ',') {
            throw new Error('expected array comma');
        }
        index = skipJsonWhitespace(source, index + 1);
    }
}

export function parseJsonWithoutDuplicateMembers(source: string): unknown {
    const end = scanJsonValueForDuplicateMembers(source, 0);
    if (skipJsonWhitespace(source, end) !== source.length) {
        throw new Error('unexpected trailing JSON content');
    }
    return JSON.parse(source);
}
