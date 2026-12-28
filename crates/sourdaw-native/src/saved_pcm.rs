//! Control-side admission and bounded reads for a validated saved stereo generation.
//!
//! Admission copies and hashes each authorized channel into a private unlinked (or
//! delete-on-close) file. One 32 KiB scratch serves both scan and playback; temporary
//! disk is exactly twice the declared channel length. All methods and drops belong
//! on the control side, never the render callback.
use std::fs::{File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::PathBuf;

use daw_engine::playback_windows::{
    PlaybackCompletionError, PlaybackReadError, PlaybackWindowReader, PlaybackWindowRequest,
};
use daw_engine::timeline::{ClipPlacement, ClipPlayback, TimelineClip};
use sha2::{Digest, Sha256};
use uuid::Uuid;

const SCRATCH_BYTES: usize = 32_768;

#[derive(Debug)]
pub enum SavedPcmError {
    InvalidMetadata,
    Length,
    Identity,
    Io(io::Error),
}
impl From<io::Error> for SavedPcmError {
    fn from(error: io::Error) -> Self {
        Self::Io(error)
    }
}

/// Two channel handles are supplied by the caller that validated the saved generation.
/// Digests are ordered left then right and contain the raw SHA-256 bytes.
pub struct SavedPcmGeneration {
    pub channels: [File; 2],
    pub hashes: [[u8; 32]; 2],
    pub frames: u64,
    pub source_rate: u32,
    pub revision: u64,
}

pub struct SavedPcmSource {
    channels: [File; 2],
    frames: u64,
    revision: u64,
    scratch: Box<[u8]>,
    reader: PlaybackWindowReader,
    last_reads: [(u64, usize); 2],
}

fn private_file() -> io::Result<File> {
    let path: PathBuf = std::env::temp_dir().join(format!("sourdaw-pcm-{}", Uuid::new_v4()));
    let mut options = OpenOptions::new();
    options.read(true).write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
        let file = options.open(&path)?;
        std::fs::remove_file(&path)?;
        Ok(file)
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        const GENERIC_READ: u32 = 0x8000_0000;
        const GENERIC_WRITE: u32 = 0x4000_0000;
        const DELETE: u32 = 0x0001_0000;
        const FILE_FLAG_DELETE_ON_CLOSE: u32 = 0x0400_0000;

        // FILE_FLAG_DELETE_ON_CLOSE requires DELETE in the desired access;
        // std's read+write access mode does not include it.
        options
            .access_mode(GENERIC_READ | GENERIC_WRITE | DELETE)
            .share_mode(0)
            .custom_flags(FILE_FLAG_DELETE_ON_CLOSE);
        options.open(path)
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = path;
        Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "private snapshots unavailable",
        ))
    }
}

fn snapshot(
    mut input: File,
    expected: [u8; 32],
    bytes: u64,
    scratch: &mut [u8],
) -> Result<File, SavedPcmError> {
    let metadata = input.metadata()?;
    if !metadata.is_file() || metadata.len() != bytes {
        return Err(SavedPcmError::Length);
    }
    input.seek(SeekFrom::Start(0))?;
    let mut output = private_file()?;
    let mut digest = Sha256::new();
    let mut remaining = bytes;
    while remaining > 0 {
        let count = remaining.min(scratch.len() as u64) as usize;
        match input.read_exact(&mut scratch[..count]) {
            Ok(()) => (),
            Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => {
                return Err(SavedPcmError::Length)
            }
            Err(error) => return Err(error.into()),
        }
        digest.update(&scratch[..count]);
        output.write_all(&scratch[..count])?;
        remaining -= count as u64;
    }
    let mut trailing = [0u8; 1];
    let trailing_bytes = loop {
        match input.read(&mut trailing) {
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            result => break result?,
        }
    };
    if trailing_bytes != 0 || input.metadata()?.len() != bytes {
        return Err(SavedPcmError::Length);
    }
    if digest.finalize().as_slice() != expected {
        return Err(SavedPcmError::Identity);
    }
    Ok(output)
}

impl SavedPcmSource {
    pub fn admit(
        generation: SavedPcmGeneration,
        native_rate: u32,
        clip_id: usize,
        placement: ClipPlacement,
        playback: ClipPlayback,
    ) -> Result<(Box<TimelineClip>, Self), SavedPcmError> {
        let SavedPcmGeneration {
            channels,
            hashes,
            frames,
            source_rate,
            revision,
        } = generation;
        if placement
            .start_frame
            .checked_add(placement.length_frames)
            .is_none()
            || placement
                .source_offset_frames
                .checked_add(placement.length_frames)
                .is_none()
        {
            return Err(SavedPcmError::InvalidMetadata);
        }
        let bytes = frames
            .checked_mul(4)
            .filter(|_| frames > 0)
            .ok_or(SavedPcmError::InvalidMetadata)?;
        bytes.checked_mul(2).ok_or(SavedPcmError::InvalidMetadata)?;
        if source_rate == 0 || source_rate != native_rate || playback.playback_rate != 1.0 {
            return Err(SavedPcmError::InvalidMetadata);
        }
        let mut scratch = vec![0; SCRATCH_BYTES].into_boxed_slice();
        let [left, right] = channels;
        let left = snapshot(left, hashes[0], bytes, &mut scratch[..])?;
        let right = snapshot(right, hashes[1], bytes, &mut scratch[..])?;
        let (clip, reader) =
            TimelineClip::new_windowed(clip_id, placement, playback, revision, frames)
                .ok_or(SavedPcmError::InvalidMetadata)?;
        Ok((
            clip,
            Self {
                channels: [left, right],
                frames,
                revision,
                scratch,
                reader,
                last_reads: [(0, 0); 2],
            },
        ))
    }
    pub fn next_request(&mut self) -> Option<PlaybackWindowRequest> {
        self.reader.next_request()
    }
    /// Byte offsets and actual bytes read by the last completion, in channel order.
    pub fn last_reads(&self) -> [(u64, usize); 2] {
        self.last_reads
    }
    pub fn is_closed(&self) -> bool {
        self.reader.is_closed()
    }
    pub fn diagnostics(&mut self) -> daw_engine::playback_windows::PlaybackWindowDiagnostics {
        self.reader.diagnostics()
    }
    pub fn complete(
        &mut self,
        request: PlaybackWindowRequest,
    ) -> Result<(), PlaybackCompletionError> {
        let channels = &mut self.channels;
        let scratch = &mut self.scratch;
        let frames = self.frames;
        let last_reads = &mut self.last_reads;
        *last_reads = [(0, 0); 2];
        self.reader.complete(request, self.revision, |pcm| {
            let end = request
                .start_frame
                .checked_add(request.frames as u64)
                .ok_or(PlaybackReadError::Failed)?;
            if end > frames || pcm.len() != request.frames {
                return Err(PlaybackReadError::Failed);
            }
            let offset = request
                .start_frame
                .checked_mul(4)
                .ok_or(PlaybackReadError::Failed)?;
            for (channel, file) in channels.iter_mut().enumerate() {
                file.seek(SeekFrom::Start(offset))
                    .map_err(|_| PlaybackReadError::Failed)?;
                last_reads[channel].0 = offset;
                for chunk in pcm.chunks_mut(SCRATCH_BYTES / 4) {
                    let bytes = &mut scratch[..chunk.len() * 4];
                    let mut read = 0;
                    while read < bytes.len() {
                        let n = match file.read(&mut bytes[read..]) {
                            Ok(n) => n,
                            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                            Err(_) => return Err(PlaybackReadError::Failed),
                        };
                        if n == 0 {
                            return Err(PlaybackReadError::Failed);
                        }
                        read += n;
                        last_reads[channel].1 += n;
                    }
                    let (words, _) = bytes.as_chunks::<4>();
                    for (sample, raw) in chunk.iter_mut().zip(words) {
                        sample[channel] = f32::from_le_bytes(*raw);
                    }
                }
            }
            Ok(pcm.len())
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use daw_engine::scheduler::GraphCommand;
    use daw_engine::timeline::TimelineTrack;
    use std::fs;

    struct CallbackHarness {
        engine: daw_engine::EngineHandle,
        device: daw_engine::CaptureLifecycleDriver,
    }

    struct Files {
        directory: PathBuf,
        paths: [PathBuf; 2],
        hashes: [[u8; 32]; 2],
    }
    impl Drop for Files {
        fn drop(&mut self) {
            fs::remove_dir_all(&self.directory).unwrap();
        }
    }
    fn files(frames: u64) -> Files {
        let directory = std::env::temp_dir().join(format!("sourdaw-pcm-test-{}", Uuid::new_v4()));
        fs::create_dir(&directory).unwrap();
        let paths = [directory.join("left.f32le"), directory.join("right.f32le")];
        let mut hashes = [[0; 32]; 2];
        for channel in 0..2 {
            let mut file = File::create(&paths[channel]).unwrap();
            file.set_len(frames * 4).unwrap();
            for (frame, bits) in [
                (
                    0,
                    if channel == 0 {
                        0x3e800000u32
                    } else {
                        0xbf000000u32
                    },
                ),
                (3, if channel == 0 { 0x3e000000 } else { 0xbe000000 }),
                (4, if channel == 0 { 0x3e400000 } else { 0xbe400000 }),
                (8_192, if channel == 0 { 0x3f000000 } else { 0xbe800000 }),
                (
                    frames - 1,
                    if channel == 0 { 0x3f400000 } else { 0xbf400000 },
                ),
            ] {
                file.seek(SeekFrom::Start(frame * 4)).unwrap();
                file.write_all(&bits.to_le_bytes()).unwrap();
            }
            drop(file);
            let mut reader = File::open(&paths[channel]).unwrap();
            let mut hash = Sha256::new();
            let mut scratch = [0u8; SCRATCH_BYTES];
            loop {
                let n = reader.read(&mut scratch).unwrap();
                if n == 0 {
                    break;
                }
                hash.update(&scratch[..n]);
            }
            hashes[channel].copy_from_slice(&hash.finalize());
        }
        Files {
            directory,
            paths,
            hashes,
        }
    }
    fn handles(files: &Files) -> [File; 2] {
        [
            File::open(&files.paths[0]).unwrap(),
            File::open(&files.paths[1]).unwrap(),
        ]
    }
    fn placement(frames: u64) -> ClipPlacement {
        ClipPlacement {
            start_frame: 0,
            source_offset_frames: 0,
            length_frames: frames,
        }
    }
    fn admit(
        files: &Files,
        frames: u64,
    ) -> Result<(Box<TimelineClip>, SavedPcmSource), SavedPcmError> {
        SavedPcmSource::admit(
            SavedPcmGeneration {
                channels: handles(files),
                hashes: files.hashes,
                frames,
                source_rate: 48_000,
                revision: 17,
            },
            48_000,
            23,
            placement(frames),
            ClipPlayback::at_gain(1.0),
        )
    }
    #[test]
    fn saved_pcm_admission_rejects_corruption_order_and_lengths() {
        let files = files(8193);
        let swapped = [
            File::open(&files.paths[1]).unwrap(),
            File::open(&files.paths[0]).unwrap(),
        ];
        assert!(matches!(
            SavedPcmSource::admit(
                SavedPcmGeneration {
                    channels: swapped,
                    hashes: files.hashes,
                    frames: 8193,
                    source_rate: 48_000,
                    revision: 17
                },
                48_000,
                23,
                placement(8193),
                ClipPlayback::at_gain(1.0)
            ),
            Err(SavedPcmError::Identity)
        ));
        let mut file = OpenOptions::new()
            .write(true)
            .open(&files.paths[0])
            .unwrap();
        file.write_all(&[1, 2, 3, 4]).unwrap();
        drop(file);
        assert!(matches!(admit(&files, 8193), Err(SavedPcmError::Identity)));
        OpenOptions::new()
            .write(true)
            .open(&files.paths[0])
            .unwrap()
            .set_len(4)
            .unwrap();
        assert!(matches!(admit(&files, 8193), Err(SavedPcmError::Length)));
        assert!(matches!(
            SavedPcmSource::admit(
                SavedPcmGeneration {
                    channels: handles(&files),
                    hashes: files.hashes,
                    frames: 8193,
                    source_rate: 44_100,
                    revision: 17
                },
                48_000,
                23,
                placement(8193),
                ClipPlayback::at_gain(1.0)
            ),
            Err(SavedPcmError::InvalidMetadata)
        ));
    }
    #[test]
    fn saved_pcm_admission_rejects_right_channel_corruption_and_length() {
        let corrupted = files(8193);
        let mut file = OpenOptions::new()
            .write(true)
            .open(&corrupted.paths[1])
            .unwrap();
        file.write_all(&[1, 2, 3, 4]).unwrap();
        drop(file);
        assert!(matches!(
            admit(&corrupted, 8193),
            Err(SavedPcmError::Identity)
        ));

        let truncated = files(8193);
        OpenOptions::new()
            .write(true)
            .open(&truncated.paths[1])
            .unwrap()
            .set_len(4)
            .unwrap();
        assert!(matches!(
            admit(&truncated, 8193),
            Err(SavedPcmError::Length)
        ));
    }
    #[test]
    fn saved_pcm_backing_truncation_is_a_read_failure_not_eof() {
        let files = files(8193);
        let (engine, device) = daw_engine::capture_lifecycle_fixture(64, false).unwrap();
        let mut harness = CallbackHarness { engine, device };
        let (clip, mut source) = admit(&files, 8193).unwrap();
        source.channels[0].set_len(4).unwrap();
        harness
            .engine
            .send_graph_batch(vec![
                GraphCommand::AddTrack(TimelineTrack::new(11)),
                GraphCommand::AddClip(11, clip),
                GraphCommand::SetTransportPlayback {
                    is_playing: true,
                    song_pos_seconds: 0.0,
                },
            ])
            .unwrap();
        harness.device.render_pcm(1).unwrap();
        let request = source.next_request().unwrap();
        source.complete(request).unwrap();
        assert_eq!(source.last_reads(), [(0, 4), (0, 0)]);
        harness.device.render_pcm(1).unwrap();
        assert_eq!(source.diagnostics().failed_reads, 1);
    }
    #[test]
    fn saved_pcm_nonfinite_verified_sample_is_malformed_not_failed() {
        let mut files = files(8193);
        let mut file = OpenOptions::new()
            .write(true)
            .open(&files.paths[0])
            .unwrap();
        file.write_all(&f32::NAN.to_le_bytes()).unwrap();
        drop(file);
        files.hashes[0].copy_from_slice(&Sha256::digest(fs::read(&files.paths[0]).unwrap()));
        let (engine, device) = daw_engine::capture_lifecycle_fixture(64, false).unwrap();
        let mut harness = CallbackHarness { engine, device };
        let (clip, mut source) = admit(&files, 8193).unwrap();
        harness
            .engine
            .send_graph_batch(vec![
                GraphCommand::AddTrack(TimelineTrack::new(11)),
                GraphCommand::AddClip(11, clip),
                GraphCommand::SetTransportPlayback {
                    is_playing: true,
                    song_pos_seconds: 0.0,
                },
            ])
            .unwrap();
        harness.device.render_pcm(1).unwrap();
        let request = source.next_request().unwrap();
        source.complete(request).unwrap();
        let output = harness.device.render_pcm(1).unwrap();
        assert!(output.iter().all(|sample| sample.to_bits() == 0));
        let diagnostics = source.diagnostics();
        assert_eq!(diagnostics.malformed_replies, 1);
        assert_eq!(diagnostics.failed_reads, 0);
    }
    #[test]
    fn saved_pcm_long_source_reaches_production_callback_and_survives_mutation() {
        let frames = 28_800_001;
        let files = files(frames);
        let (engine, device) = daw_engine::capture_lifecycle_fixture(64, false).unwrap();
        let mut harness = CallbackHarness { engine, device };
        let engine = &mut harness.engine;
        let device = &mut harness.device;
        assert_eq!(engine.sample_rate(), 48_000.0);
        let (clip, mut source) = SavedPcmSource::admit(
            SavedPcmGeneration {
                channels: handles(&files),
                hashes: files.hashes,
                frames,
                source_rate: 48_000,
                revision: 17,
            },
            48_000,
            23,
            placement(frames + 32),
            ClipPlayback::at_gain(1.0),
        )
        .unwrap();
        OpenOptions::new()
            .write(true)
            .open(&files.paths[0])
            .unwrap()
            .set_len(0)
            .unwrap();
        OpenOptions::new()
            .write(true)
            .open(&files.paths[1])
            .unwrap()
            .write_all(&[0; 4])
            .unwrap();
        assert!(matches!(admit(&files, frames), Err(SavedPcmError::Length)));
        engine
            .send_graph_batch(vec![
                GraphCommand::AddTrack(TimelineTrack::new(11)),
                GraphCommand::AddClip(11, clip),
                GraphCommand::SetTransportPlayback {
                    is_playing: true,
                    song_pos_seconds: 0.0,
                },
            ])
            .unwrap();
        assert_eq!(
            device
                .render_pcm(1)
                .unwrap()
                .iter()
                .map(|x| x.to_bits())
                .collect::<Vec<_>>(),
            vec![0, 0]
        );
        let held = source.next_request().unwrap();
        assert_eq!((held.start_frame, held.frames), (0, 8192));
        engine.seek_frames(2).unwrap();
        device.render_pcm(1).unwrap();
        let current = source.next_request().unwrap();
        assert_eq!(current.start_frame, held.start_frame);
        assert_ne!(current.playback_epoch, held.playback_epoch);
        source.complete(held).unwrap();
        assert_eq!(source.last_reads(), [(0, 32768); 2]);
        let output = device.render_pcm(1).unwrap();
        assert_eq!(
            output.iter().map(|x| x.to_bits()).collect::<Vec<_>>(),
            vec![0, 0]
        );
        assert_eq!(source.diagnostics().stale_replies, 1);
        source.complete(current).unwrap();
        let output = device.render_pcm(1).unwrap();
        assert_eq!(
            output.iter().map(|x| x.to_bits()).collect::<Vec<_>>(),
            vec![0x3e400000, 0xbe400000]
        );
        engine.seek_frames(0).unwrap();
        let output = device.render_pcm(1).unwrap();
        assert_eq!(
            output.iter().map(|x| x.to_bits()).collect::<Vec<_>>(),
            vec![0x3e800000, 0xbf000000]
        );
        engine.seek_frames(8192).unwrap();
        device.render_pcm(1).unwrap();
        let located = source.next_request().unwrap();
        assert_eq!((located.start_frame, located.frames), (8192, 8192));
        source.complete(located).unwrap();
        assert_eq!(source.last_reads(), [(32768, 32768); 2]);
        device.render_pcm(1).unwrap();
        engine.seek_frames(8192).unwrap();
        let output = device.render_pcm(1).unwrap();
        assert_eq!(
            output.iter().map(|x| x.to_bits()).collect::<Vec<_>>(),
            vec![0x3f000000, 0xbe800000]
        );
        engine.seek_frames(frames - 1).unwrap();
        device.render_pcm(1).unwrap();
        let end = source.next_request().unwrap();
        assert_eq!((end.start_frame, end.frames), (28_794_880, 5121));
        source.complete(end).unwrap();
        assert_eq!(source.last_reads(), [(115_179_520, 20_484); 2]);
        device.render_pcm(1).unwrap();
        engine.seek_frames(frames - 1).unwrap();
        let output = device.render_pcm(1).unwrap();
        assert_eq!(
            output.iter().map(|x| x.to_bits()).collect::<Vec<_>>(),
            vec![0x3f400000, 0xbf400000]
        );
        let output = device.render_pcm(1).unwrap();
        assert_eq!(
            output.iter().map(|x| x.to_bits()).collect::<Vec<_>>(),
            vec![0, 0]
        );
        assert!(source.next_request().is_none());
        engine.seek_frames(16_384).unwrap();
        device.render_pcm(1).unwrap();
        let held_at_close = source.next_request().unwrap();
        engine
            .send_graph_batch(vec![GraphCommand::RemoveClip(11, 23)])
            .unwrap();
        device.render_pcm(1).unwrap();
        device.service_owner_commands();
        assert!(source.is_closed());
        assert_eq!(
            source.complete(held_at_close),
            Err(PlaybackCompletionError::Closed)
        );
        assert_eq!(source.last_reads(), [(0, 0); 2]);
    }
}
