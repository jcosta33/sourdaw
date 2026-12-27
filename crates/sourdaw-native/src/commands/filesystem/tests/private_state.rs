use super::super::*;
use super::support::*;
use std::path::Path;

/// The grant document decides what every later launch may reach, so no file
/// command may resolve to it in either direction. It used to sit beside the
/// app's other data, inside a built-in root, which put a forged document
/// carrying a recursive read-write grant on `/` one `write_file_bytes`
/// away.
#[test]
fn the_grant_document_is_refused_for_reading_and_for_writing() {
    let location = canonicalize_through_missing_tail(
        &grant_registry::grant_file_location()
            .unwrap()
            .expect("an account should have an application data directory"),
    )
    .expect("the application data directory should resolve");

    assert_eq!(
        ensure_allowed_root(&location, GrantMode::Read)
            .unwrap_err()
            .to_string(),
        "Path is outside allowed native file roots"
    );
    assert_eq!(
        ensure_allowed_root(&location, GrantMode::ReadWrite)
            .unwrap_err()
            .to_string(),
        "Path is outside allowed native file roots"
    );
}

/// End to end through the command a renderer would forge with. The
/// destination is a probe name rather than the grant document itself, so a
/// mutation run that removes the guard plants a file nobody reads instead
/// of rewriting the real grants.
#[tokio::test]
async fn write_file_bytes_refuses_the_directory_holding_the_grant_document() {
    let destination = private_state_path("sourdaw-forged-grants-probe.json");

    let error = write_file_bytes(
        destination.to_string_lossy().into_owned(),
        br#"{"schema_version":1,"grants":[{"path":"/","mode":"read_write","recursive":true}]}"#,
    )
    .await
    .unwrap_err();

    assert_eq!(error, "Path is outside allowed native file roots");
}

/// Before the first launch creates the private directory there is nothing
/// on disk for canonicalisation to correct a spelling against, so `PRIVATE`
/// stayed `PRIVATE` and slipped past a refusal written as a byte prefix —
/// then a case-insensitive volume, the default on macOS and on Windows,
/// handed the planted document back as `private` at the next launch.
#[tokio::test]
async fn a_case_variant_spelling_does_not_reach_the_private_directory() {
    // The premise, stated rather than assumed: NTFS folds by Unicode
    // upcasing, and this is the spelling that fold collapses onto the real
    // directory name while an ASCII fold leaves it alone.
    assert_eq!("prıvate".to_uppercase(), "PRIVATE");

    for spelling in [
        "PRIVATE",
        "Private",
        "pRiVaTe",
        "private.",
        "private..",
        "private ",
        "PRIVATE. ",
        "prıvate",
        "PRıVATE",
        "prıvate. ",
    ] {
        let destination = spelled_private_state_path(spelling, &grant_document_name());

        assert_eq!(
            ensure_allowed_root(&destination, GrantMode::Read)
                .unwrap_err()
                .to_string(),
            "Path is outside allowed native file roots",
            "{spelling} must be refused for reading"
        );
        assert_eq!(
                write_file_bytes(
                    destination.to_string_lossy().into_owned(),
                    br#"{"schema_version":1,"grants":[{"path":"/","mode":"read_write","recursive":true}]}"#,
                )
                .await
                .unwrap_err(),
                "Path is outside allowed native file roots",
                "{spelling} must be refused for writing"
            );
    }

    // The control: a refusal that swallowed every neighbouring name would
    // pass every assertion above and quietly take the app's own storage
    // away from it. Checked without writing, because this half is admitted.
    for admitted in ["privates", "private-old"] {
        let destination = spelled_private_state_path(admitted, "state.json");

        assert!(
            ensure_allowed_root(&destination, GrantMode::ReadWrite).is_ok(),
            "{admitted} is an ordinary directory in the app's own data root"
        );
    }
}

/// The guard checks the canonical form of a destination but used to hand
/// back the caller's own spelling of it. Windows trims a trailing period
/// or space from every segment on the way to the filesystem, so the two
/// were not the same path and the write landed somewhere unchecked.
#[tokio::test]
async fn a_writable_resolution_answers_with_the_path_it_checked() {
    let dir = TempExportDir::create("checked-path");
    let destination = dir.path("new-folder").join("render.wav");

    let resolved = resolve_writable_file_path(&destination.to_string_lossy()).unwrap();

    let canonical_temp = ipc_temp_dir()
        .unwrap()
        .canonicalize()
        .expect("the IPC temp directory should resolve");
    assert!(
        resolved.starts_with(&canonical_temp),
        "{resolved:?} must be the canonical form, below {canonical_temp:?}"
    );
    assert_eq!(
        resolved,
        canonicalize_through_missing_tail(&destination).unwrap()
    );

    write_file_bytes(destination.to_string_lossy().into_owned(), b"render")
        .await
        .unwrap();
    assert_eq!(
        std::fs::read(&resolved).unwrap(),
        b"render",
        "the command must still create the file the caller named"
    );
}

/// The eager creation is what stops a caller's spelling from surviving
/// canonicalisation, so it is worth more than a call nothing compiles.
#[test]
fn creating_the_private_directory_succeeds_and_is_repeatable() {
    let dir = TempExportDir::create("private-create");
    let directory = dir.path("app-data").join(PRIVATE_DIR_NAME);

    create_private_state_directory(&directory).expect("the directory should be created");
    assert!(directory.is_dir());

    create_private_state_directory(&directory)
        .expect("creating an existing directory must not fail");
    assert!(directory.is_dir());
}

/// The private directory sits inside the application data root, and a user
/// could be talked into picking that root in a dialog. Neither route may
/// reach the state that decides what the other routes admit.
#[test]
fn a_recursive_grant_on_the_application_data_directory_still_refuses_the_private_directory() {
    let application_data = canonicalize_through_missing_tail(
        &dirs::data_dir()
            .expect("an account should have an application data directory")
            .join(APP_DIR_NAME),
    )
    .expect("the application data directory should resolve");
    let destination = private_state_path("sourdaw-forged-grants-probe.json");

    let error = grant_registry::with_grants_for_test(
        vec![grant_of(application_data, GrantMode::ReadWrite, true)],
        || {
            ensure_allowed_root(&destination, GrantMode::ReadWrite)
                .unwrap_err()
                .to_string()
        },
    );

    assert_eq!(error, "Path is outside allowed native file roots");
}

#[test]
fn a_grant_resolves_the_path_it_was_asked_for_and_refuses_a_relative_one() {
    let documents = user_documents_directory();

    assert_eq!(
        grant_registry::resolve_grant_target(&documents.join("new-export.wav")).unwrap(),
        documents.join("new-export.wav"),
        "a save target that does not exist yet still resolves through its parent"
    );
    assert_eq!(
        grant_registry::resolve_grant_target(Path::new("relative/pick.wav"))
            .unwrap_err()
            .to_string(),
        "Granted path must be absolute"
    );
}
