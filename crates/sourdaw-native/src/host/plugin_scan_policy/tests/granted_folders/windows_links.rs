use super::*;
use crate::host::runtime_scope::RuntimeScope;
use std::os::windows::ffi::{OsStrExt, OsStringExt};

fn junction(target: &Path, link: &Path) {
    let status = std::process::Command::new("cmd")
        .arg("/C")
        .arg("mklink")
        .arg("/J")
        .arg(RuntimeScope::comparable_path(link))
        .arg(RuntimeScope::comparable_path(target))
        .status()
        .expect("cmd runs");
    assert!(status.success(), "junction {} created", link.display());
}

/// The folder's 8.3 spelling, which must differ from its own: a
/// volume with short names disabled cannot run this test.
fn short_name(path: &Path) -> PathBuf {
    let wide: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
    let mut buffer = vec![0u16; 1024];
    // SAFETY: `wide` is NUL-terminated and the buffer is writable.
    let length = unsafe {
        windows::Win32::Storage::FileSystem::GetShortPathNameW(
            windows::core::PCWSTR(wide.as_ptr()),
            Some(&mut buffer),
        )
    } as usize;
    assert!(
        length > 0 && length < buffer.len(),
        "short name of {}",
        path.display()
    );
    let short = PathBuf::from(std::ffi::OsString::from_wide(&buffer[..length]));
    assert_ne!(short, path, "8.3 names are generated on this volume");
    short
}

/// `path` on the local administrative share: `\\localhost\C$\…`.
fn on_admin_share(path: &Path) -> PathBuf {
    let plain = RuntimeScope::comparable_path(path);
    let text = plain.to_str().expect("test paths are UTF-8");
    let (drive, rest) = text.split_once(":\\").expect("a drive path");
    let unc = PathBuf::from(format!(r"\\localhost\{drive}$\{rest}"));
    assert!(unc.is_dir(), "the runner serves {}", unc.display());
    unc
}

#[test]
fn a_directory_symlink_inside_a_grant_is_refused_whether_or_not_the_request_exists() {
    let tree = TempTree::create("policy-windows-symlink");
    let forbidden = forbidden_in(&tree);
    let folder = tree.dir("Plugins");
    tree.dir("Plugins/Sub");
    grant_at(&tree.store(), &forbidden, &folder).expect("pick is valid");
    std::os::windows::fs::symlink_dir(folder.join("Sub"), folder.join("Link"))
        .expect("the runner may create directory symlinks");
    let policy = fresh_policy(&tree, &forbidden);

    for path in [folder.join("Link"), folder.join("Link").join("Missing")] {
        let result = policy.authorize_scan_root(&path);
        assert!(is_unauthorized(&result), "{}: {result:?}", path.display());
    }
}

#[test]
fn a_junction_inside_a_grant_is_refused_whether_or_not_the_request_exists() {
    let tree = TempTree::create("policy-windows-junction");
    let forbidden = forbidden_in(&tree);
    let folder = tree.dir("Plugins");
    let outside = tree.dir("Outside");
    tree.dir("Outside/Scan");
    grant_at(&tree.store(), &forbidden, &folder).expect("pick is valid");
    junction(&outside, &folder.join("Link"));
    let policy = fresh_policy(&tree, &forbidden);

    for path in [
        folder.join("Link"),
        folder.join("Link").join("Scan"),
        folder.join("Link").join("Missing"),
    ] {
        let result = policy.authorize_scan_root(&path);
        assert!(is_unauthorized(&result), "{}: {result:?}", path.display());
    }
}

#[test]
fn a_short_name_authorizes_the_folder_its_long_name_does_and_nothing_else() {
    let tree = TempTree::create("policy-windows-short-name");
    let forbidden = forbidden_in(&tree);
    let folder = tree.dir("Plugins With A Long Name");
    let vendor = tree.dir("Plugins With A Long Name/Vendor");
    let outside = tree.dir("Outside With A Long Name");
    grant_at(&tree.store(), &forbidden, &folder).expect("pick is valid");
    let policy = fresh_policy(&tree, &forbidden);

    assert_eq!(
        policy.authorize_scan_root(&short_name(&folder).join("Vendor")),
        Ok(vendor)
    );
    let result = policy.authorize_scan_root(&short_name(&outside));
    assert!(is_unauthorized(&result), "{result:?}");
}

#[test]
fn a_share_path_is_compared_with_a_grant_made_through_the_same_share() {
    let tree = TempTree::create("policy-windows-unc");
    let forbidden = forbidden_in(&tree);
    tree.dir("Plugins/Vendor");
    tree.dir("Outside");
    let folder = on_admin_share(&tree.path("Plugins"));
    let outside = on_admin_share(&tree.path("Outside"));
    grant_at(&tree.store(), &forbidden, &folder).expect("pick is valid");
    let policy = fresh_policy(&tree, &forbidden);

    let authorized = policy
        .authorize_scan_root(&folder.join("Vendor"))
        .expect("a folder under the grant, through the same share");
    assert!(
        authorized
            .as_os_str()
            .to_string_lossy()
            .starts_with(r"\\?\UNC\"),
        "{}",
        authorized.display()
    );
    for path in [
        outside.clone(),
        PathBuf::from(format!(
            r"\\?\UNC{}\..\Outside",
            &folder.to_string_lossy()[1..]
        )),
    ] {
        let result = policy.authorize_scan_root(&path);
        assert!(is_unauthorized(&result), "{}: {result:?}", path.display());
    }
}
