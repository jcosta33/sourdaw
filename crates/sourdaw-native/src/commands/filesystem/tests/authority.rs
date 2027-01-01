use super::super::*;
use super::support::*;
use crate::host::runtime_scope::RuntimeScope;
use std::path::Path;

#[test]
fn legacy_mode_denies_reserved_scope_namespace() {
    let fixture = RuntimeScope::test_root();
    grant_registry::with_grants_for_test(
        vec![grant_of(
            fixture
                .root
                .parent()
                .unwrap()
                .parent()
                .unwrap()
                .to_path_buf(),
            GrantMode::ReadWrite,
            true,
        )],
        || {
            assert!(writable(&fixture.root.join("native/data/document")).is_err());
            assert!(writable(&fixture.root.join("chromium/userData/Cookies")).is_err());
        },
    );
}

#[test]
fn a_refused_scope_marks_every_path_private() {
    RuntimeScope::test_in_refused_process(
        concat!(module_path!(), "::a_refused_scope_marks_every_path_private"),
        || {
            // The legacy IPC root is a public built-in root when no scope was asked for.
            let legacy_ipc = std::env::temp_dir()
                .join(IPC_TEMP_DIR_NAME)
                .join("audio.wav");
            assert!(is_private_state_path(&legacy_ipc));
        },
    );
}

#[test]
fn a_refused_scope_resolves_no_renderer_path() {
    RuntimeScope::test_in_refused_process(
        concat!(
            module_path!(),
            "::a_refused_scope_resolves_no_renderer_path"
        ),
        || assert!(resolve_renderer_path("audio.wav").is_err()),
    );
}

#[test]
fn a_refused_scope_names_no_private_state_directory() {
    RuntimeScope::test_in_refused_process(
        concat!(
            module_path!(),
            "::a_refused_scope_names_no_private_state_directory"
        ),
        || assert!(private_state_directory().is_err()),
    );
}

#[test]
fn a_refused_scope_names_no_project_directory() {
    RuntimeScope::test_in_refused_process(
        concat!(
            module_path!(),
            "::a_refused_scope_names_no_project_directory"
        ),
        || assert!(project_directory().is_err()),
    );
}

#[test]
fn scoped_native_private_paths_outrank_recursive_grants() {
    RuntimeScope::test_in_process(
        concat!(
            module_path!(),
            "::scoped_native_private_paths_outrank_recursive_grants"
        ),
        |root| {
            grant_registry::with_grants_for_test(
                vec![grant_of(root.to_path_buf(), GrantMode::ReadWrite, true)],
                || {
                    for relative in [
                        "native/data/private/grants.json",
                        "native/data/PRIVATE./forged",
                        "chromium/userData/Cookies",
                        "chromium/sessionData/Cache",
                        "logs/main.log",
                    ] {
                        assert!(writable(&root.join(relative)).is_err(), "{relative}");
                    }
                    for relative in [
                        "native/data/document",
                        "native/cache/entry",
                        "native/ipc/audio.wav",
                        "native/projects/project.sourdaw",
                    ] {
                        assert!(writable(&root.join(relative)).is_ok(), "{relative}");
                    }
                },
            );
        },
    );
}

#[test]
fn foreign_scope_paths_outrank_recursive_grants() {
    RuntimeScope::test_in_process(
        concat!(
            module_path!(),
            "::foreign_scope_paths_outrank_recursive_grants"
        ),
        |root| {
            let parent = root.parent().unwrap();
            let home = parent.parent().unwrap();
            grant_registry::with_grants_for_test(
                vec![grant_of(home.to_path_buf(), GrantMode::ReadWrite, true)],
                || {
                    assert!(writable(
                        &parent
                            .join(uuid::Uuid::new_v4().to_string())
                            .join("native/data/document")
                    )
                    .is_err());
                    assert!(writable(&parent.join("chromium/private")).is_err());
                    assert!(writable(
                        &home
                            .join(".SOURDAW-NATıVE-RUNTIME-SCOPES-V1. ")
                            .join(uuid::Uuid::new_v4().to_string())
                            .join("native/data/forged")
                    )
                    .is_err());
                },
            );
        },
    );
}

#[test]
fn legacy_private_paths_stay_denied_in_scoped_mode() {
    RuntimeScope::test_in_process(
        concat!(
            module_path!(),
            "::legacy_private_paths_stay_denied_in_scoped_mode"
        ),
        |_| {
            let roots = [
                dirs::data_dir().map(|root| root.join(APP_DIR_NAME)),
                dirs::cache_dir().map(|root| root.join(APP_DIR_NAME)),
                Some(std::env::temp_dir().join(IPC_TEMP_DIR_NAME)),
                dirs::document_dir().map(|root| root.join(PROJECT_DIR_NAME)),
            ];
            for root in roots.into_iter().flatten() {
                let root = canonicalize_through_missing_tail(&root).unwrap();
                grant_registry::with_grants_for_test(
                    vec![grant_of(
                        root.parent().unwrap().to_path_buf(),
                        GrantMode::ReadWrite,
                        true,
                    )],
                    || {
                        assert!(writable(&root.join("private/grants.json")).is_err());
                        assert!(writable(&root.join("legacy-document")).is_err());
                        let alias = root.with_file_name(format!(
                            "{}. ",
                            root.file_name().unwrap().to_string_lossy().to_uppercase()
                        ));
                        assert!(writable(&alias.join("prıvate/forged")).is_err());
                    },
                );
            }
        },
    );
}

#[test]
fn scoped_relative_paths_use_scoped_ipc_root() {
    RuntimeScope::test_in_process(
        concat!(
            module_path!(),
            "::scoped_relative_paths_use_scoped_ipc_root"
        ),
        |root| {
            assert_eq!(
                resolve_renderer_path("audio.wav").unwrap(),
                root.join("native/ipc/audio.wav")
            );
            assert_eq!(
                writable(Path::new("audio.wav")).unwrap(),
                root.join("native/ipc/audio.wav")
            );
            assert!(resolve_renderer_path("../escape.wav").is_err());
        },
    );
}

#[test]
fn native_application_data_paths_share_one_directory_identity() {
    assert_eq!(APP_DIR_NAME, "com.sourdaw.app");

    let roots = built_in_roots().unwrap();
    if let Some(data_dir) = dirs::data_dir() {
        assert!(roots.contains(&data_dir.join(APP_DIR_NAME)));
    }
    if let Some(cache_dir) = dirs::cache_dir() {
        assert!(roots.contains(&cache_dir.join(APP_DIR_NAME)));
    }

    let verified_cached_model_source = include_str!("../../verified_cached_model.rs");
    let registry_store_location_source =
        include_str!("../../../host/plugin_registry_store/location.rs");
    let registry_store_sources = [
        include_str!("../../../host/plugin_registry_store.rs"),
        include_str!("../../../host/plugin_registry_store/io.rs"),
        registry_store_location_source,
        include_str!("../../../host/plugin_registry_store/persisted.rs"),
        include_str!("../../../host/plugin_registry_store/persistence.rs"),
        include_str!("../../../host/plugin_registry_store/quarantine.rs"),
        include_str!("../../../host/plugin_registry_store/rescan.rs"),
        include_str!("../../../host/plugin_registry_store/state.rs"),
        include_str!("../../../host/plugin_registry_store/store.rs"),
    ];
    for source in
        std::iter::once(verified_cached_model_source).chain(registry_store_sources.iter().copied())
    {
        assert!(
            !source.contains(".join(\"com.sourdaw.app\")"),
            "native application-data consumers must not own the directory identity"
        );
    }
    assert!(
        verified_cached_model_source.contains(".join(APP_DIR_NAME)"),
        "every native application-data path must join the shared identity"
    );
    assert!(
        registry_store_location_source.contains(".join(APP_DIR_NAME)"),
        "every native application-data path must join the shared identity"
    );
}

#[test]
fn should_resolve_relative_renderer_paths_inside_ipc_temp_root() {
    let resolved = resolve_renderer_path("__sourdaw_stems_input_1.wav").unwrap();

    assert!(resolved.starts_with(ipc_temp_dir().unwrap()));
    assert!(resolved.ends_with("__sourdaw_stems_input_1.wav"));
}

#[test]
fn should_reject_parent_segments_in_relative_renderer_paths() {
    let result = resolve_renderer_path("../outside.wav");

    assert!(result.is_err());
    assert_eq!(
        result.unwrap_err().to_string(),
        "Renderer path must not contain parent-directory traversal"
    );
}

#[test]
fn webview_boundary_rejects_renderer_paths_over_ipc_limit() {
    let path = format!("/{}", "x".repeat(4096));

    let result = resolve_renderer_path(&path);

    assert_eq!(
        result.unwrap_err().to_string(),
        "Native file path exceeds 4096-byte IPC limit"
    );
}

#[test]
fn webview_boundary_rejects_file_payloads_over_ipc_limit() {
    let result = ensure_file_ipc_size(1_073_741_825, "read_file_bytes");

    assert_eq!(
        result.unwrap_err().to_string(),
        "read_file_bytes payload exceeds 1073741824-byte IPC limit"
    );
}

#[cfg(unix)]
#[test]
fn should_reject_absolute_paths_outside_allowed_roots() {
    let result = resolve_existing_file_path("/etc/passwd");

    assert!(result.is_err());
    assert_eq!(
        result.unwrap_err().to_string(),
        "Path is outside allowed native file roots"
    );
}

/// The reproduction on #3313: a renderer that named a path in the user's
/// documents folder could write there, because the folder itself was an
/// allowed root. With no grant it must be refused.
#[test]
fn an_ungranted_user_document_is_not_writable() {
    let destination = user_documents_directory().join("sourdaw-grant-probe.txt");

    let error =
        grant_registry::with_grants_for_test(Vec::new(), || writable(&destination).unwrap_err());

    assert_eq!(error, "Path is outside allowed native file roots");
}

#[test]
fn a_writable_directory_grant_admits_a_file_below_it() {
    let documents = user_documents_directory();
    let destination = documents.join("sourdaw-grant-probe.txt");

    let resolved = grant_registry::with_grants_for_test(
        vec![grant_of(documents, GrantMode::ReadWrite, true)],
        || writable(&destination),
    );

    assert_eq!(resolved.unwrap(), destination);
}

#[test]
fn a_read_grant_refuses_a_writable_resolution() {
    let documents = user_documents_directory();
    let destination = documents.join("sourdaw-grant-probe.txt");

    let error = grant_registry::with_grants_for_test(
        vec![grant_of(documents, GrantMode::Read, true)],
        || writable(&destination).unwrap_err(),
    );

    assert_eq!(error, "Path is outside allowed native file roots");
}

#[test]
fn a_single_file_grant_refuses_a_sibling() {
    let documents = user_documents_directory();
    let granted = documents.join("sourdaw-granted-save.txt");
    let sibling = documents.join("sourdaw-other-save.txt");
    let nested = granted.join("nested-save.txt");

    let (granted_result, sibling_error, nested_error) = grant_registry::with_grants_for_test(
        vec![grant_of(granted.clone(), GrantMode::ReadWrite, false)],
        || {
            (
                writable(&granted),
                writable(&sibling).unwrap_err(),
                writable(&nested).unwrap_err(),
            )
        },
    );

    assert_eq!(granted_result.unwrap(), granted);
    assert_eq!(sibling_error, "Path is outside allowed native file roots");
    assert_eq!(
        nested_error, "Path is outside allowed native file roots",
        "a grant on one file names that file, not a subtree beneath its name"
    );
}

#[test]
fn renderer_temp_authority_requires_owned_scratch_or_explicit_grant() {
    let external = TempAuthorityDir::create_external_sibling();
    let sentinel = external.path("sentinel.txt");
    let refused_destination = external.path("refused-write.txt");
    let granted_destination = external.path("granted-write.txt");
    std::fs::write(&sentinel, b"unrelated temporary data")
        .expect("the external sentinel should be written");

    let scratch = TempAuthorityDir::create_owned_scratch();
    let scratch_relative = scratch
        .root
        .strip_prefix(ipc_temp_dir().unwrap())
        .expect("owned scratch should be below the IPC temp directory");
    let scratch_file = scratch_relative.join("scratch.txt");

    let (external_without_grant, scratch_without_grant) =
        grant_registry::with_grants_for_test(Vec::new(), || {
            crate::block_on_test(async {
                let external = run_file_commands(
                    &sentinel,
                    &external.root,
                    &refused_destination,
                    b"renderer replacement",
                )
                .await;
                let scratch = run_file_commands(
                    &scratch_file,
                    scratch_relative,
                    &scratch_file,
                    b"owned scratch data",
                )
                .await;
                (external, scratch)
            })
        });

    let external_root = external
        .root
        .canonicalize()
        .expect("the external directory should resolve");
    let external_with_grant = grant_registry::with_grants_for_test(
        vec![grant_of(external_root, GrantMode::ReadWrite, true)],
        || {
            crate::block_on_test(async {
                run_file_commands(
                    &sentinel,
                    &external.root,
                    &granted_destination,
                    b"granted temporary data",
                )
                .await
            })
        },
    );

    assert_eq!(
        external_without_grant.read.unwrap_err(),
        "Path is outside allowed native file roots"
    );
    assert_eq!(
        external_without_grant.list.unwrap_err(),
        "Path is outside allowed native file roots"
    );
    assert_eq!(
        external_without_grant.write.unwrap_err(),
        "Path is outside allowed native file roots"
    );
    assert_eq!(
        std::fs::read(&sentinel).unwrap(),
        b"unrelated temporary data",
        "refused commands must leave unrelated temporary data untouched"
    );
    assert!(
        !refused_destination.exists(),
        "a refused write must not create an external temporary file"
    );

    scratch_without_grant
        .write
        .expect("relative owned scratch should remain writable");
    assert_eq!(scratch_without_grant.read.unwrap(), b"owned scratch data");
    assert!(scratch_without_grant
        .list
        .unwrap()
        .iter()
        .any(|entry| entry.name == "scratch.txt"));

    assert_eq!(
        external_with_grant.read.unwrap(),
        b"unrelated temporary data"
    );
    assert!(external_with_grant
        .list
        .unwrap()
        .iter()
        .any(|entry| entry.name == "sentinel.txt"));
    external_with_grant
        .write
        .expect("an explicit recursive read-write grant should permit writing");
    assert_eq!(
        std::fs::read(&granted_destination).unwrap(),
        b"granted temporary data"
    );
}

#[test]
fn a_read_write_pick_inside_a_plugin_folder_is_refused_and_not_granted() {
    let plugin_folder = crate::host::plugin_folder_grants::plugin_code_roots()
        .into_iter()
        .next()
        .expect("every supported platform defines a plugin folder");
    let pick = plugin_folder.join("Vendor");

    grant_registry::with_grants_for_test(Vec::new(), || {
        let refused = crate::block_on_test(grant_path(
            pick.to_string_lossy().into_owned(),
            "readwrite".to_string(),
            true,
        ));
        assert!(
            refused
                .as_ref()
                .is_err_and(|message| message.contains("plugin folder")),
            "unexpected result {refused:?}"
        );
        assert!(!grant_registry::admits(&pick, GrantMode::Read));
    });
}

#[cfg(unix)]
#[test]
fn a_read_write_pick_through_a_link_into_a_granted_plugin_folder_is_refused() {
    use crate::host::plugin_folder_grants::test_support::{store_grants, TempTree};

    let tree = TempTree::create("grant-path-link");
    let plugin_folder = tree.dir("Granted/Plugins");
    let vendor = tree.dir("Granted/Plugins/Vendor");
    store_grants(&tree.store(), &[plugin_folder]);
    let link = tree.path("Shortcut");
    std::os::unix::fs::symlink(&vendor, &link).expect("link should be created");

    crate::host::plugin_folder_grants::with_store_location_for_test(&tree.store(), || {
        grant_registry::with_grants_for_test(Vec::new(), || {
            let refused = crate::block_on_test(grant_path(
                link.to_string_lossy().into_owned(),
                "readwrite".to_string(),
                true,
            ));
            assert!(
                refused
                    .as_ref()
                    .is_err_and(|message| message.contains("plugin folder")),
                "unexpected result {refused:?}"
            );
            assert!(!grant_registry::admits(&vendor, GrantMode::Read));
            assert!(!grant_registry::admits(&link, GrantMode::Read));
        });
    });
}

#[tokio::test]
async fn list_directory_refuses_a_missing_path_with_the_not_accessible_text() {
    let scratch = TempAuthorityDir::create_owned_scratch();
    let missing = scratch.path("missing");

    let error = list_directory(missing.to_string_lossy().into_owned())
        .await
        .unwrap_err();

    assert_eq!(error, "File not found or not accessible");
}
