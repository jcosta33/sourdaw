use serde::{Deserialize, Serialize};
use std::io::Cursor;
use symphonia::core::codecs::audio::well_known::CODEC_ID_FLAC;
use symphonia::core::codecs::audio::AudioDecoderOptions;
use symphonia::core::codecs::CodecParameters;
use symphonia::core::errors::Error as SymphoniaError;
use symphonia::core::formats::probe::Hint;
use symphonia::core::formats::{FormatOptions, TrackType};
use symphonia::core::io::MediaSourceStream;
use symphonia::core::meta::MetadataOptions;

const MAX_RETAINED_DECODE_WARNINGS: usize = 4;
const MAX_RECOVERABLE_PACKET_ERRORS: u64 = 256;

/// Decoded PCM in the per-channel (planar) layout.
///
/// Every channel holds exactly the same number of samples: the decoder only
/// accumulates whole frames, so a truncated trailing frame is dropped rather
/// than leaving the leading lanes one sample longer than the trailing ones.
///
/// This is accumulated lane by lane as packets arrive, never by splitting a
/// finished interleaved buffer — an interleaved intermediate would hold a
/// second full copy of the file's PCM alive for the length of the split.
#[derive(Debug, Serialize, Deserialize)]
pub struct DecodedAudio {
    pub sample_rate: u32,
    pub channels: u32,
    pub samples: Vec<Vec<f32>>,
    pub duration_seconds: f64,
    pub codec: String,
    /// Total recoverable packets discarded while decoding this file.
    #[serde(default)]
    pub decode_warning_count: u64,
    /// Recoverable packet corruption encountered while decoding this file.
    #[serde(default)]
    pub decode_warnings: Vec<String>,
}

/// Decoded PCM as a single interleaved buffer — the layout Web Audio and the
/// wasm bridge consume.
///
/// Accumulated directly from the decoder's own interleaved packets, so callers
/// that want this layout never pay for a planar copy plus a re-interleave. Peak
/// footprint is one PCM buffer rather than two.
#[derive(Debug)]
pub struct InterleavedAudio {
    pub sample_rate: u32,
    /// Channel count reported by the *decoder*, not by the container.
    pub channels: u32,
    /// `[L0, R0, L1, R1, …]`; length is always `channels * frame_count`.
    pub interleaved: Vec<f32>,
    pub duration_seconds: f64,
    pub codec: String,
    /// Total recoverable packets discarded while decoding this file.
    pub decode_warning_count: u64,
    /// Recoverable packet corruption encountered while decoding this file.
    pub decode_warnings: Vec<String>,
}

impl InterleavedAudio {
    /// Frames present in the buffer. Zero when the channel count is zero.
    pub fn frame_count(&self) -> usize {
        if self.channels == 0 {
            return 0;
        }
        self.interleaved.len() / self.channels as usize
    }
}

/// Why an audio file could not be decoded.
///
/// `Display` is the message the native command and the wasm decoder hand to
/// TypeScript, so rewording a variant changes what the renderer receives.
#[derive(Debug)]
pub enum AudioDecodeError {
    /// The file on disk could not be opened.
    OpenFailed(std::io::Error),
    /// No container format recognised the bytes.
    ProbeFailed(SymphoniaError),
    /// The container holds no audio track.
    NoAudioTrack,
    /// The audio track carries no audio codec parameters.
    MissingAudioCodecParameters,
    /// The audio track declares no sample rate.
    UnknownSampleRate,
    /// The audio track declares a sample rate of zero.
    ZeroSampleRate,
    /// The audio track declares zero channels.
    ZeroTrackChannels,
    /// No decoder could be built for the track's codec.
    DecoderCreationFailed(SymphoniaError),
    /// The container failed while reading the next packet.
    ReadFailed(SymphoniaError),
    /// A packet failed to decode with an error that is not recoverable.
    DecodeFailed(SymphoniaError),
    /// More packets failed recoverably than the decode budget allows.
    TooManyRecoverablePacketErrors,
    /// A decoded packet declares zero channels.
    ZeroPacketChannels,
    /// A decoded packet disagrees with the channel count established earlier.
    ChannelCountChanged { established: u32, found: u32 },
    /// A FLAC stream's decoded audio fails its declared MD5 checksum.
    FlacChecksumMismatch,
    /// The stream decoded to no frames and no packet was skipped.
    NoDecodableFrames,
    /// The stream decoded to no frames after `skipped` corrupt packets were discarded.
    NoDecodableFramesAfterCorruption { skipped: u64 },
}

impl std::fmt::Display for AudioDecodeError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::OpenFailed(error) => write!(formatter, "Failed to open file: {error}"),
            Self::ProbeFailed(error) => write!(formatter, "Failed to probe audio format: {error}"),
            Self::NoAudioTrack => formatter.write_str("No audio track found"),
            Self::MissingAudioCodecParameters => {
                formatter.write_str("Audio track has no audio codec parameters")
            }
            Self::UnknownSampleRate => formatter.write_str("Unknown sample rate"),
            Self::ZeroSampleRate => formatter.write_str("Audio track declares zero sample rate"),
            Self::ZeroTrackChannels => formatter.write_str("Audio track declares zero channels"),
            Self::DecoderCreationFailed(error) => {
                write!(formatter, "Failed to create decoder: {error}")
            }
            Self::ReadFailed(error) => write!(formatter, "Read error: {error}"),
            Self::DecodeFailed(error) => write!(formatter, "Decode error: {error}"),
            Self::TooManyRecoverablePacketErrors => write!(
                formatter,
                "Audio decode aborted after {MAX_RECOVERABLE_PACKET_ERRORS} recoverable packet errors"
            ),
            Self::ZeroPacketChannels => formatter.write_str("Decoded packet declares zero channels"),
            Self::ChannelCountChanged { established, found } => write!(
                formatter,
                "Audio stream changes channel count mid-file: {established} then {found}"
            ),
            Self::FlacChecksumMismatch => formatter.write_str(
                "FLAC stream failed MD5 verification: the decoded audio does not match the \
                 checksum declared in the file",
            ),
            Self::NoDecodableFrames => formatter.write_str("Audio file contains no decodable frames"),
            Self::NoDecodableFramesAfterCorruption { skipped } => write!(
                formatter,
                "Audio file contains no decodable frames after skipping {skipped} corrupt packets"
            ),
        }
    }
}

impl std::error::Error for AudioDecodeError {}

#[derive(Default)]
struct DecodeDiagnostics {
    warning_count: u64,
    warnings: Vec<String>,
}

impl DecodeDiagnostics {
    fn record(&mut self, error: &SymphoniaError) {
        self.warning_count = self.warning_count.saturating_add(1);
        if self.warnings.len() < MAX_RETAINED_DECODE_WARNINGS {
            self.warnings.push(error.to_string());
        }
    }
}

/// Decode an audio file from disk by path.
/// Supports WAV, FLAC, MP3, OGG/Vorbis, AAC, ALAC, and more.
/// Prefer this over `decode_audio_file_bytes` when the file is on disk — avoids reading
/// the entire file into memory before passing it over the desktop IPC boundary.
pub fn decode_audio_file(path: &str) -> Result<DecodedAudio, AudioDecodeError> {
    let file = std::fs::File::open(path).map_err(AudioDecodeError::OpenFailed)?;
    build_planar_audio(decode_from_stream(MediaSourceStream::new(
        Box::new(file),
        Default::default(),
    ))?)
}

/// Decode audio from an in-memory byte buffer.
/// Use this when bytes are already loaded (e.g. from a network fetch or embedded archive).
pub fn decode_audio_file_bytes(file_bytes: Vec<u8>) -> Result<DecodedAudio, AudioDecodeError> {
    build_planar_audio(decode_from_stream(MediaSourceStream::new(
        Box::new(Cursor::new(file_bytes)),
        Default::default(),
    ))?)
}

/// Decode audio from an in-memory byte buffer straight into the interleaved
/// layout.
///
/// Prefer this over `decode_audio_file_bytes` when the consumer wants
/// interleaved PCM (the browser/wasm path): it hands back exactly what the
/// decoder produced, with no per-frame scatter into lanes.
pub fn decode_audio_file_bytes_interleaved(
    file_bytes: Vec<u8>,
) -> Result<InterleavedAudio, AudioDecodeError> {
    build_interleaved_audio(decode_from_stream(MediaSourceStream::new(
        Box::new(Cursor::new(file_bytes)),
        Default::default(),
    ))?)
}

/// Everything a finished decode carries, before it is shaped into a layout.
struct DecodedStream<A> {
    sample_rate: u32,
    codec: String,
    accumulator: A,
    diagnostics: DecodeDiagnostics,
}

fn decode_from_stream<A: PacketAccumulator>(
    mss: MediaSourceStream,
) -> Result<DecodedStream<A>, AudioDecodeError> {
    let hint = Hint::new();
    let format_opts = FormatOptions::default();
    let metadata_opts = MetadataOptions::default();

    let mut format_reader = symphonia::default::get_probe()
        .probe(&hint, mss, format_opts, metadata_opts)
        .map_err(AudioDecodeError::ProbeFailed)?;

    let track = format_reader
        .default_track(TrackType::Audio)
        .ok_or(AudioDecodeError::NoAudioTrack)?;

    let audio_params = match &track.codec_params {
        Some(CodecParameters::Audio(params)) => params,
        _ => return Err(AudioDecodeError::MissingAudioCodecParameters),
    };

    let codec_name = audio_params.codec.to_string();
    let sample_rate = audio_params
        .sample_rate
        .ok_or(AudioDecodeError::UnknownSampleRate)?;
    if sample_rate == 0 {
        return Err(AudioDecodeError::ZeroSampleRate);
    }
    // The container's declaration is validated here (a zero-channel track is
    // rejected before any decode work) but it never lays out samples: symphonia
    // interleaves per the *decoded* buffer's spec, and a container that
    // disagrees with the in-band configuration — a CAF audio description
    // against an ALAC magic cookie, say, which symphonia cross-checks against
    // nothing — would otherwise smear the stream across the wrong lanes with
    // nothing reported. The layout count comes from each decoded packet
    // instead.
    //
    // That per-packet spec is also the boundary of an upstream symphonia
    // defect: a frame that renders fewer channels than its buffer declares — a
    // FLAC frame whose header under-declares against STREAMINFO, or an AAC
    // packet synthesizing fewer channel pairs than the declared configuration —
    // still reports the full declared spec while its surplus planes carry the
    // previous packet's samples, so malformed FLAC-in-container or crafted
    // ADTS AAC input yields stale lanes on decode success. No released
    // symphonia (0.5.4–0.6.1, including `main`) rejects this; the channel-count
    // inequality check exists only on the diverged `master` branch and is
    // unreleased. FLAC is caught after the fact by end-of-stream MD5
    // verification (enabled below — the validator hashes every declared plane,
    // so stale planes poison the hash); AAC has no equivalent check.
    channel_count(audio_params)?;
    let track_id = track.id;

    // Verify is enabled for FLAC alone: `verify_ok` is only ever decided by
    // the FLAC decoder's end-of-stream MD5 check, and every other decoder's
    // finalize reports nothing.
    let is_flac = audio_params.codec == CODEC_ID_FLAC;
    let decoder_opts = AudioDecoderOptions::default().verify(is_flac);

    let mut decoder = symphonia::default::get_codecs()
        .make_audio_decoder(audio_params, &decoder_opts)
        .map_err(AudioDecodeError::DecoderCreationFailed)?;

    let mut accumulator = A::default();
    let mut diagnostics = DecodeDiagnostics::default();

    loop {
        let packet = match format_reader.next_packet() {
            Ok(Some(p)) => p,
            Ok(None) => break,
            Err(error) => return Err(AudioDecodeError::ReadFailed(error)),
        };

        if packet.track_id != track_id {
            continue;
        }

        let decoded = decoder.decode(&packet).map(|decoded| {
            let channels = decoded.spec().channels().count() as u32;
            let mut interleaved = Vec::new();
            decoded.copy_to_vec_interleaved(&mut interleaved);
            DecodedPacket {
                channels,
                interleaved,
            }
        });
        append_decoded_packet(decoded, &mut accumulator, &mut diagnostics)?;
    }

    // MD5 verification reports only at end of stream: by the time it fails,
    // every plane — stale ones included — has already been accumulated lane by
    // lane, and nothing marks which frames lied. The decode is rejected
    // outright rather than deliver audio that is not a faithful decode,
    // matching the other stream-contradicts-itself failures above.
    let finalization = decoder.finalize();
    if is_flac && finalization.verify_ok == Some(false) {
        return Err(AudioDecodeError::FlacChecksumMismatch);
    }

    Ok(DecodedStream {
        sample_rate,
        codec: codec_name,
        accumulator,
        diagnostics,
    })
}

/// One decoded packet together with the channel count its own spec declares.
struct DecodedPacket {
    channels: u32,
    interleaved: Vec<f32>,
}

/// The channel bookkeeping every accumulator shares.
///
/// Two invariants hold for every buffer that leaves an accumulator: the channel
/// count is the decoder's and is identical across every packet, and only whole
/// frames are kept — a truncated trailing frame is dropped rather than left to
/// skew one lane against another. Both layouts answer to the same rules, so
/// they answer to the same code.
#[derive(Default)]
struct ChannelLayout {
    channels: Option<u32>,
}

impl ChannelLayout {
    /// Establish or confirm the stream's channel count and hand back the
    /// packet's whole-frame prefix.
    fn whole_frames<'packet>(
        &mut self,
        packet: &'packet DecodedPacket,
    ) -> Result<&'packet [f32], AudioDecodeError> {
        if packet.channels == 0 {
            return Err(AudioDecodeError::ZeroPacketChannels);
        }

        match self.channels {
            None => self.channels = Some(packet.channels),
            Some(established) if established != packet.channels => {
                return Err(AudioDecodeError::ChannelCountChanged {
                    established,
                    found: packet.channels,
                });
            }
            Some(_) => {}
        }

        let frame_size = packet.channels as usize;
        let whole_frames = packet.interleaved.len() - packet.interleaved.len() % frame_size;

        Ok(&packet.interleaved[..whole_frames])
    }

    /// The established channel count, or zero when no packet ever arrived.
    fn channel_count(&self) -> u32 {
        self.channels.unwrap_or(0)
    }
}

/// A sink for decoded packets in one PCM layout.
///
/// Each layout accumulates in its own final shape as packets arrive, so a
/// decode never materializes the file's PCM twice.
trait PacketAccumulator: Default {
    fn append(&mut self, packet: DecodedPacket) -> Result<(), AudioDecodeError>;
}

/// Accumulates decoded packets as one interleaved buffer.
#[derive(Default)]
struct InterleavedAccumulator {
    layout: ChannelLayout,
    samples: Vec<f32>,
}

impl PacketAccumulator for InterleavedAccumulator {
    fn append(&mut self, packet: DecodedPacket) -> Result<(), AudioDecodeError> {
        let frames = self.layout.whole_frames(&packet)?;
        self.samples.extend_from_slice(frames);

        Ok(())
    }
}

/// Accumulates decoded packets as per-channel lanes, deinterleaving each packet
/// as it arrives.
///
/// Splitting a finished interleaved buffer instead would hold the whole file's
/// PCM in both layouts at once, doubling peak memory for exactly as long as the
/// split takes.
#[derive(Default)]
struct PlanarAccumulator {
    layout: ChannelLayout,
    lanes: Vec<Vec<f32>>,
}

impl PacketAccumulator for PlanarAccumulator {
    fn append(&mut self, packet: DecodedPacket) -> Result<(), AudioDecodeError> {
        let frames = self.layout.whole_frames(&packet)?;
        let frame_size = packet.channels as usize;

        if self.lanes.is_empty() {
            self.lanes.resize_with(frame_size, Vec::new);
        }

        for frame in frames.chunks_exact(frame_size) {
            for (lane, &sample) in self.lanes.iter_mut().zip(frame) {
                lane.push(sample);
            }
        }

        Ok(())
    }
}

/// Duration of a decode, or the reason it produced nothing usable.
fn decoded_duration(
    total_frames: usize,
    sample_rate: u32,
    diagnostics: &DecodeDiagnostics,
) -> Result<f64, AudioDecodeError> {
    if total_frames == 0 {
        if diagnostics.warning_count > 0 {
            return Err(AudioDecodeError::NoDecodableFramesAfterCorruption {
                skipped: diagnostics.warning_count,
            });
        }
        return Err(AudioDecodeError::NoDecodableFrames);
    }

    Ok(total_frames as f64 / sample_rate as f64)
}

fn build_interleaved_audio(
    stream: DecodedStream<InterleavedAccumulator>,
) -> Result<InterleavedAudio, AudioDecodeError> {
    let channels = stream.accumulator.layout.channel_count();
    let total_frames = if channels == 0 {
        0
    } else {
        stream.accumulator.samples.len() / channels as usize
    };
    let duration_seconds = decoded_duration(total_frames, stream.sample_rate, &stream.diagnostics)?;

    Ok(InterleavedAudio {
        sample_rate: stream.sample_rate,
        channels,
        interleaved: stream.accumulator.samples,
        duration_seconds,
        codec: stream.codec,
        decode_warning_count: stream.diagnostics.warning_count,
        decode_warnings: stream.diagnostics.warnings,
    })
}

fn build_planar_audio(
    stream: DecodedStream<PlanarAccumulator>,
) -> Result<DecodedAudio, AudioDecodeError> {
    let channels = stream.accumulator.layout.channel_count();
    let total_frames = stream.accumulator.lanes.first().map_or(0, Vec::len);
    let duration_seconds = decoded_duration(total_frames, stream.sample_rate, &stream.diagnostics)?;

    Ok(DecodedAudio {
        sample_rate: stream.sample_rate,
        channels,
        samples: stream.accumulator.lanes,
        duration_seconds,
        codec: stream.codec,
        decode_warning_count: stream.diagnostics.warning_count,
        decode_warnings: stream.diagnostics.warnings,
    })
}

fn channel_count(
    audio_params: &symphonia::core::codecs::audio::AudioCodecParameters,
) -> Result<u32, AudioDecodeError> {
    let channels = audio_params
        .channels
        .as_ref()
        .map(|channels| channels.count() as u32)
        .unwrap_or(2);
    if channels == 0 {
        return Err(AudioDecodeError::ZeroTrackChannels);
    }

    Ok(channels)
}

fn append_decoded_packet<A: PacketAccumulator>(
    decoded: Result<DecodedPacket, SymphoniaError>,
    accumulator: &mut A,
    diagnostics: &mut DecodeDiagnostics,
) -> Result<(), AudioDecodeError> {
    let packet = match decoded {
        Ok(packet) => packet,
        Err(error @ SymphoniaError::DecodeError(_)) | Err(error @ SymphoniaError::IoError(_)) => {
            if diagnostics.warning_count >= MAX_RECOVERABLE_PACKET_ERRORS {
                return Err(AudioDecodeError::TooManyRecoverablePacketErrors);
            }
            diagnostics.record(&error);
            return Ok(());
        }
        Err(error) => return Err(AudioDecodeError::DecodeFailed(error)),
    };

    accumulator.append(packet)
}

#[cfg(test)]
mod tests;
