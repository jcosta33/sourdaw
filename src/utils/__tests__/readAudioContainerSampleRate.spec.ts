import { describe, expect, it } from 'vitest';

import { readAudioContainerSampleRate } from '../readAudioContainerSampleRate';

function concatBytes(...parts: Uint8Array[]): Uint8Array {
    const total = parts.reduce((sum, part) => sum + part.length, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
        out.set(part, offset);
        offset += part.length;
    }
    return out;
}

function ascii(text: string): Uint8Array {
    return Uint8Array.from(text, (ch) => ch.charCodeAt(0));
}

function u16be(value: number): Uint8Array {
    const buf = new Uint8Array(2);
    new DataView(buf.buffer).setUint16(0, value, false);
    return buf;
}

function u32le(value: number): Uint8Array {
    const buf = new Uint8Array(4);
    new DataView(buf.buffer).setUint32(0, value, true);
    return buf;
}

function u32be(value: number): Uint8Array {
    const buf = new Uint8Array(4);
    new DataView(buf.buffer).setUint32(0, value, false);
    return buf;
}

function u16le(value: number): Uint8Array {
    const buf = new Uint8Array(2);
    new DataView(buf.buffer).setUint16(0, value, true);
    return buf;
}

function synchsafe32(value: number): Uint8Array {
    return new Uint8Array([(value >> 21) & 0x7f, (value >> 14) & 0x7f, (value >> 7) & 0x7f, value & 0x7f]);
}

function encodeIeeeExtended80(sampleRate: number): Uint8Array {
    const out = new Uint8Array(10);
    if (sampleRate <= 0 || !Number.isFinite(sampleRate)) {
        return out;
    }
    const exponent = Math.floor(Math.log2(sampleRate));
    const biased = exponent + 16383;
    const normalized = sampleRate / 2 ** exponent;
    const hi = Math.floor(normalized * 2 ** 31);
    const lo = Math.round((normalized * 2 ** 31 - hi) * 2 ** 32);
    out[0] = (biased >> 8) & 0x7f;
    out[1] = biased & 0xff;
    new DataView(out.buffer).setUint32(2, hi >>> 0, false);
    new DataView(out.buffer).setUint32(6, lo >>> 0, false);
    return out;
}

function makeWav(sampleRate: number, options?: { rf64?: boolean; leadingJunk?: boolean }): Uint8Array {
    const fmtBody = concatBytes(
        u16le(1), // PCM
        u16le(2), // channels
        u32le(sampleRate),
        u32le(sampleRate * 4),
        u16le(4),
        u16le(16)
    );
    const fmtChunk = concatBytes(ascii('fmt '), u32le(fmtBody.length), fmtBody);
    let junkChunk: Uint8Array = new Uint8Array(0);
    if (options?.leadingJunk) {
        junkChunk = concatBytes(ascii('JUNK'), u32le(3), new Uint8Array([0, 0, 0, 0]));
    }
    const dataChunk = concatBytes(ascii('data'), u32le(4), new Uint8Array(4));
    const header = options?.rf64 ? ascii('RF64') : ascii('RIFF');
    let ds64Chunk: Uint8Array = new Uint8Array(0);
    if (options?.rf64) {
        ds64Chunk = concatBytes(ascii('ds64'), u32le(28), new Uint8Array(28));
    }
    const body = concatBytes(ascii('WAVE'), ds64Chunk, junkChunk, fmtChunk, dataChunk);
    return concatBytes(header, u32le(body.length), body);
}

function makeAiff(sampleRate: number, formType: 'AIFF' | 'AIFC' = 'AIFF'): Uint8Array {
    const commBody = concatBytes(
        u16be(2), // channels
        u32be(100), // numSampleFrames
        u16be(16), // sampleSize
        encodeIeeeExtended80(sampleRate)
    );
    const commChunk = concatBytes(ascii('COMM'), u32be(commBody.length), commBody);
    const junkChunk = concatBytes(ascii('JUNK'), u32be(3), new Uint8Array([1, 2, 3, 0]));
    const body = concatBytes(ascii(formType), junkChunk, commChunk);
    return concatBytes(ascii('FORM'), u32be(body.length), body);
}

function makeFlac(sampleRate: number): Uint8Array {
    const streamInfo = new Uint8Array(34);
    streamInfo[10] = (sampleRate >> 12) & 0xff;
    streamInfo[11] = (sampleRate >> 4) & 0xff;
    streamInfo[12] = ((sampleRate & 0x0f) << 4) | 0x02;
    return concatBytes(ascii('fLaC'), new Uint8Array([0x80, 0x00, 0x00, 34]), streamInfo);
}

function makeOggPage(payload: Uint8Array): Uint8Array {
    const segments: number[] = [];
    let remaining = payload.length;
    while (remaining >= 255) {
        segments.push(255);
        remaining -= 255;
    }
    segments.push(remaining);
    const header = concatBytes(
        ascii('OggS'),
        new Uint8Array([0, 0x02]), // version 0, BOS
        new Uint8Array(8), // granule pos
        u32le(1), // serial
        u32le(0), // page seq
        u32le(0), // crc
        new Uint8Array([segments.length]),
        new Uint8Array(segments)
    );
    return concatBytes(header, payload);
}

function makeOggVorbis(sampleRate: number): Uint8Array {
    const ident = concatBytes(
        new Uint8Array([0x01]),
        ascii('vorbis'),
        u32le(0), // version
        new Uint8Array([2]), // channels
        u32le(sampleRate),
        new Uint8Array(14)
    );
    return makeOggPage(ident);
}

function makeOggOpus(inputSampleRate: number): Uint8Array {
    const opusHead = concatBytes(
        ascii('OpusHead'),
        new Uint8Array([1, 2]), // version, channels
        u16le(312), // pre-skip
        u32le(inputSampleRate),
        u16le(0), // output gain
        new Uint8Array([0]) // channel mapping family
    );
    return makeOggPage(opusHead);
}

function makeOggFlac(sampleRate: number): Uint8Array {
    const payload = concatBytes(
        new Uint8Array([0x7f]),
        ascii('FLAC'),
        new Uint8Array([1, 0, 0, 1]),
        makeFlac(sampleRate)
    );
    return makeOggPage(payload);
}

function makeMp3Frame(input: {
    versionBits: number;
    layerBits: number;
    bitrateIndex: number;
    srIndex: number;
    padding?: number;
}): Uint8Array {
    const padding = input.padding ?? 0;
    const sampleRateTable: Record<number, number[]> = {
        3: [44100, 48000, 32000],
        2: [22050, 24000, 16000],
        0: [11025, 12000, 8000],
    };
    const mpeg1L3Bitrates = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
    const mpeg2L3Bitrates = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];
    const sr = sampleRateTable[input.versionBits]![input.srIndex]!;
    const kbps = input.versionBits === 3 ? mpeg1L3Bitrates[input.bitrateIndex]! : mpeg2L3Bitrates[input.bitrateIndex]!;
    const factor = input.versionBits === 3 ? 144 : 72;
    const frameLength = Math.floor((factor * kbps * 1000) / sr) + padding;
    const frame = new Uint8Array(frameLength);
    frame[0] = 0xff;
    frame[1] = 0xe0 | (input.versionBits << 3) | (input.layerBits << 1) | 0x01;
    frame[2] = (input.bitrateIndex << 4) | (input.srIndex << 2) | (padding << 1);
    frame[3] = 0x00;
    return frame;
}

function box(type: string, ...children: Uint8Array[]): Uint8Array {
    const payload = concatBytes(...children);
    return concatBytes(u32be(8 + payload.length), ascii(type), payload);
}

function makeMp4(input: {
    tracks: Array<{ handler: 'soun' | 'vide'; timescale: number; stsdFormat?: string; stsdSampleRate?: number }>;
}): Uint8Array {
    const ftyp = box('ftyp', ascii('M4A '), u32be(0), ascii('M4A '));
    const traks = input.tracks.map((track) => {
        const mdhd = box(
            'mdhd',
            new Uint8Array([0, 0, 0, 0]), // v0 + flags
            u32be(0), // creation
            u32be(0), // modification
            u32be(track.timescale),
            u32be(1000), // duration
            u16be(0),
            u16be(0)
        );
        const hdlr = box(
            'hdlr',
            new Uint8Array([0, 0, 0, 0]), // v0 + flags
            u32be(0), // pre_defined
            ascii(track.handler),
            new Uint8Array(12),
            new Uint8Array([0])
        );
        const entryFormat = track.stsdFormat ?? 'mp4a';
        const sampleEntryBody = new Uint8Array(28);
        new DataView(sampleEntryBody.buffer).setUint16(6, 1, false); // data_reference_index
        new DataView(sampleEntryBody.buffer).setUint16(16, 2, false); // channel count
        new DataView(sampleEntryBody.buffer).setUint16(18, 16, false); // sample size
        new DataView(sampleEntryBody.buffer).setUint32(24, ((track.stsdSampleRate ?? 0) << 16) >>> 0, false);
        const stsd = box('stsd', new Uint8Array([0, 0, 0, 0]), u32be(1), box(entryFormat, sampleEntryBody));
        const stbl = box('stbl', stsd);
        const minf = box('minf', stbl);
        const mdia = box('mdia', mdhd, hdlr, minf);
        return box('trak', mdia);
    });
    const moov = box('moov', ...traks);
    return concatBytes(ftyp, moov);
}

function makeAdtsAac(sfIndex: number, frameCount = 2): Uint8Array {
    const frameLength = 16;
    const frame = new Uint8Array(frameLength);
    frame[0] = 0xff;
    frame[1] = 0xf1; // MPEG-4 ADTS, layer 0, no CRC
    frame[2] = (1 << 6) | (sfIndex << 2);
    frame[3] = (frameLength >> 11) & 0x03;
    frame[4] = (frameLength >> 3) & 0xff;
    frame[5] = ((frameLength & 0x07) << 5) | 0x1f;
    frame[6] = 0xfc;
    return concatBytes(...Array.from({ length: frameCount }, () => frame));
}

describe('readAudioContainerSampleRate', () => {
    it.each([44100, 48000, 88200, 96000, 192000])('reads %i Hz from standard WAV', (rate) => {
        expect(readAudioContainerSampleRate(makeWav(rate))).toBe(rate);
    });

    it('reads sample rate from RF64 WAV and skips odd-sized leading chunks', () => {
        expect(readAudioContainerSampleRate(makeWav(96000, { rf64: true, leadingJunk: true }))).toBe(96000);
        expect(readAudioContainerSampleRate(makeWav(88200, { leadingJunk: true }))).toBe(88200);
    });

    it.each([44100, 48000, 88200, 96000])('reads %i Hz from AIFF and AIFC', (rate) => {
        expect(readAudioContainerSampleRate(makeAiff(rate, 'AIFF'))).toBe(rate);
        expect(readAudioContainerSampleRate(makeAiff(rate, 'AIFC'))).toBe(rate);
    });

    it.each([44100, 88200, 96000])('reads %i Hz from FLAC STREAMINFO', (rate) => {
        expect(readAudioContainerSampleRate(makeFlac(rate))).toBe(rate);
    });

    it('reads OGG Vorbis, OGG Opus (always 48000), and FLAC-in-Ogg', () => {
        expect(readAudioContainerSampleRate(makeOggVorbis(44100))).toBe(44100);
        expect(readAudioContainerSampleRate(makeOggVorbis(96000))).toBe(96000);
        expect(readAudioContainerSampleRate(makeOggOpus(44100))).toBe(48000);
        expect(readAudioContainerSampleRate(makeOggFlac(88200))).toBe(88200);
    });

    it('reads MPEG-1 and MPEG-2 MP3 including files with ID3v2 headers and footer', () => {
        const mpeg1 = concatBytes(
            makeMp3Frame({ versionBits: 3, layerBits: 1, bitrateIndex: 9, srIndex: 0 }), // 44100
            makeMp3Frame({ versionBits: 3, layerBits: 1, bitrateIndex: 9, srIndex: 0 })
        );
        expect(readAudioContainerSampleRate(mpeg1)).toBe(44100);

        const id3Body = new Uint8Array(128);
        const id3 = concatBytes(
            ascii('ID3'),
            new Uint8Array([4, 0, 0x10]),
            synchsafe32(id3Body.length),
            id3Body,
            new Uint8Array(10)
        );
        const mpeg1At48k = concatBytes(
            id3,
            makeMp3Frame({ versionBits: 3, layerBits: 1, bitrateIndex: 11, srIndex: 1 }), // 48000
            makeMp3Frame({ versionBits: 3, layerBits: 1, bitrateIndex: 11, srIndex: 1 })
        );
        expect(readAudioContainerSampleRate(mpeg1At48k)).toBe(48000);

        const mpeg2At24k = concatBytes(
            makeMp3Frame({ versionBits: 2, layerBits: 1, bitrateIndex: 8, srIndex: 1 }), // 24000
            makeMp3Frame({ versionBits: 2, layerBits: 1, bitrateIndex: 8, srIndex: 1 })
        );
        expect(readAudioContainerSampleRate(mpeg2At24k)).toBe(24000);
    });

    it('reads MP4/M4A audio track sample rate, skips video tracks, and handles >65535 and Opus', () => {
        const withVideo = makeMp4({
            tracks: [
                { handler: 'vide', timescale: 90000 },
                { handler: 'soun', timescale: 44100, stsdSampleRate: 44100 },
            ],
        });
        expect(readAudioContainerSampleRate(withVideo)).toBe(44100);

        const highRate = makeMp4({
            tracks: [{ handler: 'soun', timescale: 96000, stsdSampleRate: 96000 & 0xffff }],
        });
        expect(readAudioContainerSampleRate(highRate)).toBe(96000);

        const zeroStsd = makeMp4({
            tracks: [{ handler: 'soun', timescale: 88200, stsdSampleRate: 0 }],
        });
        expect(readAudioContainerSampleRate(zeroStsd)).toBe(88200);

        const lowStsd = makeMp4({
            tracks: [{ handler: 'soun', timescale: 48000, stsdSampleRate: 24000 }],
        });
        expect(readAudioContainerSampleRate(lowStsd)).toBe(48000);

        const mp4Opus = makeMp4({
            tracks: [{ handler: 'soun', timescale: 44100, stsdFormat: 'Opus', stsdSampleRate: 44100 }],
        });
        expect(readAudioContainerSampleRate(mp4Opus)).toBe(48000);
    });

    it('reads raw ADTS AAC sample rates', () => {
        expect(readAudioContainerSampleRate(makeAdtsAac(0))).toBe(96000);
        expect(readAudioContainerSampleRate(makeAdtsAac(1))).toBe(88200);
        expect(readAudioContainerSampleRate(makeAdtsAac(3))).toBe(48000);
        expect(readAudioContainerSampleRate(makeAdtsAac(4))).toBe(44100);
    });

    it('returns null for empty, malformed, truncated, or out-of-range inputs', () => {
        expect(readAudioContainerSampleRate(new Uint8Array(0))).toBeNull();
        expect(readAudioContainerSampleRate(ascii('RIFF'))).toBeNull();
        expect(readAudioContainerSampleRate(makeWav(44100).subarray(0, 20))).toBeNull();
        expect(readAudioContainerSampleRate(makeWav(2000))).toBeNull();
        expect(readAudioContainerSampleRate(makeWav(1_000_000))).toBeNull();
        expect(readAudioContainerSampleRate(makeAiff(44100).subarray(0, 18))).toBeNull();
        expect(readAudioContainerSampleRate(makeFlac(44100).subarray(0, 20))).toBeNull();
        expect(readAudioContainerSampleRate(makeOggVorbis(44100).subarray(0, 28))).toBeNull();
        expect(readAudioContainerSampleRate(new Uint8Array(64).fill(0xff))).toBeNull();
        expect(readAudioContainerSampleRate(makeAdtsAac(15))).toBeNull();
        expect(readAudioContainerSampleRate(makeMp4({ tracks: [{ handler: 'vide', timescale: 90000 }] }))).toBeNull();
        // Zero-length MP4 box loop guard
        const badMp4 = concatBytes(box('ftyp', ascii('M4A ')), u32be(0), ascii('moov'));
        expect(readAudioContainerSampleRate(badMp4)).toBeNull();
    });

    it('rejects FLAC-in-Ogg whose first packet ends before the embedded STREAMINFO', () => {
        const packet1 = concatBytes(new Uint8Array([0x7f]), ascii('FLAC'), new Uint8Array([1, 0, 0, 1]));
        const packet2 = makeFlac(88200);
        const header = concatBytes(
            ascii('OggS'),
            new Uint8Array([0, 0x02]), // version 0, BOS
            new Uint8Array(8), // granule pos
            u32le(1), // serial
            u32le(0), // page seq
            u32le(0), // crc
            new Uint8Array([2, packet1.length, packet2.length])
        );
        expect(readAudioContainerSampleRate(concatBytes(header, packet1, packet2))).toBeNull();
    });

    it('reads sample rate from an ID3v2-tagged FLAC file', () => {
        const id3Body = new Uint8Array(64);
        const id3 = concatBytes(ascii('ID3'), new Uint8Array([4, 0, 0]), synchsafe32(id3Body.length), id3Body);
        expect(readAudioContainerSampleRate(concatBytes(id3, makeFlac(96000)))).toBe(96000);
    });

    it('rejects unconfirmed single-frame MP3 sync and invalid second-frame header', () => {
        const garbage = new Uint8Array(34);
        garbage[0] = 0xff;
        garbage[1] = 0xfb;
        garbage[2] = 0x90;
        garbage[3] = 0x00;
        expect(readAudioContainerSampleRate(garbage)).toBeNull();

        const firstFrame = makeMp3Frame({ versionBits: 3, layerBits: 1, bitrateIndex: 9, srIndex: 0 });
        const invalidSecond = new Uint8Array([0xff, 0xfb, 0xf0, 0x00]); // bitrateIndex = 15 (invalid)
        expect(readAudioContainerSampleRate(concatBytes(firstFrame, invalidSecond))).toBeNull();
    });

    it('reads QuickTime SoundDescription v2 IEEE 754 float64 sample rate in MP4', () => {
        const ftyp = box('ftyp', ascii('qt  '), u32be(0), ascii('qt  '));
        const mdhd = box(
            'mdhd',
            new Uint8Array([0, 0, 0, 0]),
            u32be(0),
            u32be(0),
            u32be(22050),
            u32be(1000),
            u16be(0),
            u16be(0)
        );
        const hdlr = box(
            'hdlr',
            new Uint8Array([0, 0, 0, 0]),
            u32be(0),
            ascii('soun'),
            new Uint8Array(12),
            new Uint8Array([0])
        );
        const entryBody = new Uint8Array(64);
        const entryView = new DataView(entryBody.buffer);
        entryView.setUint16(6, 1, false); // data_reference_index
        entryView.setUint16(8, 2, false); // QuickTime SoundDescription version 2
        entryView.setUint32(24, 0x00010000, false); // v2 sentinel 1.0 in 16.16 fixed-point field
        entryView.setFloat64(32, 22050, false); // true sampleRate as float64 BE
        const stsd = box('stsd', new Uint8Array([0, 0, 0, 0]), u32be(1), box('lpcm', entryBody));
        const trak = box('trak', box('mdia', mdhd, hdlr, box('minf', box('stbl', stsd))));
        const mp4V2 = concatBytes(ftyp, box('moov', trak));
        expect(readAudioContainerSampleRate(mp4V2)).toBe(22050);
    });
});
