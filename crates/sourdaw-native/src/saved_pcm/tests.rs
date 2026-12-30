use super::*;

use daw_engine::playback_windows::PlaybackCompletionError;
use daw_engine::scheduler::GraphCommand;
use daw_engine::timeline::{ClipPlacement, ClipPlayback, TimelineClip, TimelineTrack};
use sha2::{Digest, Sha256};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::PathBuf;
use uuid::Uuid;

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
