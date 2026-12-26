use super::super::*;
use super::support::*;
use std::io::Write;

#[tokio::test]
async fn list_directory_refuses_a_file_with_the_not_a_directory_text() {
    let scratch = TempAuthorityDir::create_owned_scratch();
    let file = scratch.path("file.txt");
    std::fs::write(&file, b"x").unwrap();

    let error = list_directory(file.to_string_lossy().into_owned())
        .await
        .unwrap_err();

    assert_eq!(error, "Not a directory");
}

#[cfg(unix)]
#[tokio::test]
async fn list_directory_refuses_an_ungranted_path_with_the_outside_roots_text() {
    let error = list_directory("/etc".to_string()).await.unwrap_err();

    assert_eq!(error, "Path is outside allowed native file roots");
}

/// Regression (issue #2823): the export writers used to call
/// `std::fs::write` on the destination directly, truncating a previously
/// complete export before the replacement bytes were durable — a mid-write
/// failure (disk full, I/O fault) destroyed the only copy. A failure
/// injected mid-write, after real bytes have reached the temp file, must
/// leave the destination byte-for-byte untouched and no temp file behind.
#[test]
fn a_mid_write_failure_leaves_a_pre_existing_file_untouched() {
    let dir = TempExportDir::create("failure-existing");
    let destination = dir.path("mixdown.wav");
    std::fs::write(&destination, b"previous complete render")
        .expect("pre-existing export should be written");

    let error = replace_file_atomically(&destination, |file| {
        // Real bytes reach the temp file before the injected failure,
        // mirroring an I/O fault partway through an export.
        file.write_all(b"partial bytes")
            .map_err(|e| format!("Write error: {e}"))?;
        Err("injected write failure".to_string())
    })
    .unwrap_err();

    assert!(matches!(error, AtomicWriteError::Write(_)));
    assert_eq!(error.to_string(), "injected write failure");
    assert_eq!(
        std::fs::read(&destination).unwrap(),
        b"previous complete render",
        "a failed replace must leave the destination byte-for-byte intact"
    );
    assert!(
        temp_file_residue(&dir.root).is_empty(),
        "the temp file must be removed after a failed replace"
    );
}

/// The same failure against a not-yet-existing destination must create
/// nothing there: a truncated file would satisfy a later existence check
/// and masquerade as the export.
#[test]
fn a_mid_write_failure_creates_nothing_at_a_missing_destination() {
    let dir = TempExportDir::create("failure-missing");
    let destination = dir.path("project.sourdaw");

    let error = replace_file_atomically(&destination, |file| {
        file.write_all(b"partial")
            .map_err(|e| format!("Write error: {e}"))?;
        Err("injected write failure".to_string())
    })
    .unwrap_err();

    assert!(matches!(error, AtomicWriteError::Write(_)));
    assert_eq!(error.to_string(), "injected write failure");
    assert!(
        !destination.exists(),
        "a failed replace must not leave a file at the destination"
    );
    assert!(
        temp_file_residue(&dir.root).is_empty(),
        "the temp file must be removed after a failed replace"
    );
}

#[test]
fn a_successful_replace_swaps_the_destination_completely_and_leaves_no_temp_file() {
    let dir = TempExportDir::create("success-existing");
    let destination = dir.path("mixdown.wav");
    std::fs::write(&destination, b"previous complete render")
        .expect("pre-existing export should be written");

    replace_file_atomically(&destination, |file| {
        file.write_all(b"new complete render")
            .map_err(|e| format!("Write error: {e}"))
    })
    .unwrap();

    assert_eq!(
        std::fs::read(&destination).unwrap(),
        b"new complete render",
        "a successful replace must land the new bytes in full"
    );
    assert!(
        temp_file_residue(&dir.root).is_empty(),
        "the temp file must be renamed away on success"
    );
}

/// Rename-based replacement is also how a destination that does not exist
/// yet appears: it either exists complete or not at all, never truncated.
#[test]
fn a_successful_replace_can_create_a_missing_destination() {
    let dir = TempExportDir::create("success-missing");
    let destination = dir.path("project.sourdaw");

    replace_file_atomically(&destination, |file| {
        file.write_all(b"fresh export")
            .map_err(|e| format!("Write error: {e}"))
    })
    .unwrap();

    assert_eq!(
        std::fs::read(&destination).unwrap(),
        b"fresh export",
        "a created destination must hold the written bytes in full"
    );
    assert!(
        temp_file_residue(&dir.root).is_empty(),
        "the temp file must be renamed away on success"
    );
}

#[test]
fn recording_stage_cleans_failures_and_preserves_substitution() {
    let dir = TempExportDir::create("recording-stage");
    let target = dir.path("recording.wav");
    let path = target.to_str().unwrap();
    let checked = new_recording_destination(path).unwrap();
    let error = publish_new_recording(path, &checked, |mut file| {
        file.write_all(b"partial").unwrap();
        Err("injected write failure".into())
    })
    .unwrap_err();
    assert_eq!(error, "injected write failure");
    assert!(!target.exists());
    assert!(temp_file_residue(&dir.root).is_empty());

    let error = publish_new_recording(path, &checked, |mut file| {
        file.write_all(b"staged").unwrap();
        std::fs::write(&target, b"other").unwrap();
        Ok(())
    })
    .unwrap_err();
    assert_eq!(error, "Recording destination already exists");
    assert_eq!(std::fs::read(&target).unwrap(), b"other");
    assert!(temp_file_residue(&dir.root).is_empty());
    std::fs::remove_file(&target).unwrap();

    let error = publish_new_recording(path, &checked, |mut file| {
        file.write_all(b"owned").unwrap();
        let stage = temp_file_residue(&dir.root).pop().unwrap();
        std::fs::remove_file(&stage).unwrap();
        std::fs::write(stage, b"foreign").unwrap();
        Ok(())
    })
    .unwrap_err();
    assert!(error.contains("Recording stage identity changed"));
    assert!(error.contains("cleanup failed"));
    assert!(!target.exists());
    let residue = temp_file_residue(&dir.root);
    assert_eq!(residue.len(), 1);
    assert_eq!(std::fs::read(&residue[0]).unwrap(), b"foreign");
}

/// End to end through the command the renderer calls for every byte
/// export: an existing destination is replaced, and one whose directory
/// does not exist yet is still created.
#[tokio::test]
async fn write_file_bytes_replaces_an_existing_export_and_creates_missing_directories() {
    let dir = TempExportDir::create("command");
    let existing = dir.path("stem.wav");
    std::fs::write(&existing, b"previous stem").expect("pre-existing stem should be written");

    write_file_bytes(existing.to_string_lossy().into_owned(), b"new stem")
        .await
        .unwrap();

    assert_eq!(
        std::fs::read(&existing).unwrap(),
        b"new stem",
        "the command must replace an existing export with the new bytes"
    );
    assert!(
        temp_file_residue(&dir.root).is_empty(),
        "the command must not leave temp files behind"
    );

    let nested = dir.root.join("new-folder").join("project.sourdaw");
    write_file_bytes(nested.to_string_lossy().into_owned(), b"fresh project")
        .await
        .unwrap();
    assert_eq!(
        std::fs::read(&nested).unwrap(),
        b"fresh project",
        "the command must create a missing destination directory and file"
    );
}
