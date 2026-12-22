/**
 * The Info frame that leads a constant-bitrate MP3, so a player can trim the encoder's delay and
 * padding. Layout: "Mp3 Info Tag rev 1 specifications, draft 0",
 * http://gabriel.mp3-tech.org/mp3infotag.html
 *
 * The figures describe the stream `@breezystack/lamejs` writes: MPEG-1 Layer III, constant bitrate,
 * no bit reservoir, no CRC protection, plain stereo or mono.
 */

const SAMPLES_PER_FRAME = 1152;
const ENCODER_DELAY = 576;
/** Room for the 529 samples of decoder delay that must still be inside the stream at its end. */
const MIN_PADDING = 576;

/** Indexed by the frame header's bitrate index minus one. */
const BIT_RATES_KBPS = [32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const SAMPLE_RATE_CODES = new Map([
    [44100, { frameHeader: 0, infoTag: 1 }],
    [48000, { frameHeader: 1, infoTag: 2 }],
]);
const CHANNEL_LAYOUTS = {
    1: { headerModeByte: 0xc4, sideInfoBytes: 17, infoTagStereoMode: 0 },
    2: { headerModeByte: 0x04, sideInfoBytes: 32, infoTagStereoMode: 1 },
} as const;

const FRAME_SYNC_MPEG1_LAYER_III = 0xfffb;
/** Frame count, byte count, table of contents and quality are all present. */
const ALL_FIELDS_FLAGS = 0x0000000f;
const TOC_ENTRIES = 100;
/** `100 - 10 * VBR_q - quality`, with LAME's default VBR_q of 4 and the wrapper's quality of 3. */
const QUALITY_INDICATOR = 57;
/** Decoders honour the delay and padding only behind a LAME (or Lavf, Lavc) prefix. */
const ENCODER_VERSION = 'LAME3.98r';
const REVISION_0_CONSTANT_BIT_RATE = 0x01;

type Mp3StreamShape = {
    sourceFrames: number;
    channels: 1 | 2;
    sampleRate: number;
    bitRateKbps: number;
};

function crc16(bytes: Uint8Array): number {
    let crc = 0;
    for (const byte of bytes) {
        crc ^= byte;
        for (let bit = 0; bit < 8; bit++) {
            const carry = crc & 1;
            crc >>>= 1;
            if (carry === 1) {
                crc ^= 0xa001;
            }
        }
    }
    return crc;
}

/** Sequential big-endian writes into a zeroed frame. */
function createFieldWriter(bytes: Uint8Array) {
    const view = new DataView(bytes.buffer);
    let offset = 0;
    return {
        position: () => offset,
        skip: (length: number) => {
            offset += length;
        },
        uint8: (value: number) => {
            view.setUint8(offset, value);
            offset += 1;
        },
        uint16: (value: number) => {
            view.setUint16(offset, value);
            offset += 2;
        },
        uint32: (value: number) => {
            view.setUint32(offset, value);
            offset += 4;
        },
        ascii: (text: string) => {
            for (const character of text) {
                view.setUint8(offset, character.charCodeAt(0));
                offset += 1;
            }
        },
    };
}

function planStream(sourceFrames: number, sampleRate: number, bitRateKbps: number) {
    const delayedFrames = ENCODER_DELAY + sourceFrames;
    let padding = SAMPLES_PER_FRAME - (delayedFrames % SAMPLES_PER_FRAME);
    if (padding < MIN_PADDING) {
        padding += SAMPLES_PER_FRAME;
    }
    const audioFrames = (delayedFrames + padding) / SAMPLES_PER_FRAME;
    const frameBits = 144000 * bitRateKbps;
    const unpaddedFrameBytes = Math.floor(frameBits / sampleRate);
    // LAME's slot lag pads just enough frames to hold the average rate, never the first one.
    const paddedFrames = Math.ceil(((audioFrames - 1) * (frameBits % sampleRate)) / sampleRate);
    const audioBytes = audioFrames * unpaddedFrameBytes + paddedFrames;
    return { padding, audioFrames, unpaddedFrameBytes, audioBytes };
}

export function createMp3InfoFrame(shape: Mp3StreamShape): { bytes: Uint8Array; streamByteCount: number } {
    const { sourceFrames, channels, sampleRate, bitRateKbps } = shape;
    const rateCodes = SAMPLE_RATE_CODES.get(sampleRate);
    if (!rateCodes) {
        throw new Error(`MP3 export supports 44100 Hz or 48000 Hz, not ${sampleRate} Hz.`);
    }
    const bitRateIndex = BIT_RATES_KBPS.indexOf(bitRateKbps) + 1;
    if (bitRateIndex === 0) {
        throw new Error(`Unsupported MP3 bitrate: ${bitRateKbps} kbps.`);
    }
    const layout = CHANNEL_LAYOUTS[channels];
    const stream = planStream(sourceFrames, sampleRate, bitRateKbps);
    const streamByteCount = stream.unpaddedFrameBytes + stream.audioBytes;

    const bytes = new Uint8Array(stream.unpaddedFrameBytes);
    const field = createFieldWriter(bytes);
    field.uint16(FRAME_SYNC_MPEG1_LAYER_III);
    field.uint8((bitRateIndex << 4) | (rateCodes.frameHeader << 2));
    field.uint8(layout.headerModeByte);
    field.skip(layout.sideInfoBytes);
    field.ascii('Info');
    field.uint32(ALL_FIELDS_FLAGS);
    field.uint32(stream.audioFrames);
    field.uint32(streamByteCount);
    for (let entry = 0; entry < TOC_ENTRIES; entry++) {
        field.uint8(Math.floor((256 * entry) / TOC_ENTRIES));
    }
    field.uint32(QUALITY_INDICATOR);
    field.ascii(ENCODER_VERSION);
    field.uint8(REVISION_0_CONSTANT_BIT_RATE);
    field.skip(1); // lowpass frequency: unknown
    field.skip(8); // ReplayGain peak, radio and audiophile gain: not set
    field.skip(1); // encoding flags and ATH type
    field.uint8(Math.min(bitRateKbps, 255));
    // Encoder delay and padding, 12 bits each.
    field.uint8(ENCODER_DELAY >> 4);
    field.uint8(((ENCODER_DELAY & 0x0f) << 4) | (stream.padding >> 8));
    field.uint8(stream.padding & 0xff);
    field.uint8((rateCodes.infoTag << 6) | (layout.infoTagStereoMode << 2));
    field.skip(1); // MP3 gain
    field.skip(2); // preset and surround
    // The audio does not exist yet when an append-only writer emits this frame, so its length and
    // CRC stay zero; a zero length tells a verifier there is nothing to check.
    field.skip(4);
    field.skip(2);
    field.uint16(crc16(bytes.subarray(0, field.position())));
    return { bytes, streamByteCount };
}
