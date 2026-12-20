import hashlib
import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from scripts import guestKernelArchives


def archive(spec, content):
    return {"spec": spec, "size": len(content), "sha256": hashlib.sha256(content).hexdigest()}


IMAGE = b"generic kernel image"
MODULES = b"kernel modules containing snd-seq"
ARCHIVES = [
    archive("linux-image-7.0.0-48-generic:amd64=7.0.0-48.48", IMAGE),
    archive("linux-modules-7.0.0-48-generic:amd64=7.0.0-48.48", MODULES),
]


def write_archives(path, image=IMAGE):
    (path / "image.deb").write_bytes(image)
    (path / "modules.deb").write_bytes(MODULES)


class GuestKernelArchiveTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.cache = self.root / "guest-kernel-archives"

    def test_warm_archives_bypass_apt(self):
        self.cache.mkdir()
        write_archives(self.cache)
        with patch.object(subprocess, "run") as download:
            result = guestKernelArchives.acquire(ARCHIVES, self.cache, seed=False, cache_hit=True)
        self.assertEqual(result, self.cache)
        download.assert_not_called()

    def test_exact_cold_download_populates_seed(self):
        def download(command, *, check):
            self.assertTrue(check)
            self.assertEqual(command[3:5], ["bash", "scripts/aptWithoutMicrosoftFeed.sh"])
            self.assertEqual(command[5:9], ["--deadline", "8m", "--", "env"])
            self.assertEqual(command[9:12], [f"--chdir={self.cache}", "apt-get", "download"])
            self.assertEqual(command[12:], [archive["spec"] for archive in ARCHIVES])
            write_archives(self.cache)

        with patch.object(subprocess, "run", side_effect=download) as invocation:
            result = guestKernelArchives.acquire(ARCHIVES, self.cache, seed=True, cache_hit=False)
        self.assertEqual(result, self.cache)
        invocation.assert_called_once()

    def test_cache_with_same_size_wrong_content_cannot_mask_apt_timeout(self):
        self.cache.mkdir()
        write_archives(self.cache, image=b"x" * len(IMAGE))
        with patch.object(subprocess, "run", side_effect=subprocess.CalledProcessError(124, "apt-get")):
            with self.assertRaises(subprocess.CalledProcessError) as failure:
                guestKernelArchives.acquire(ARCHIVES, self.cache, seed=False, cache_hit=True)
        self.assertEqual(failure.exception.returncode, 124)

    def test_unverified_download_fails(self):
        def download(command, *, check):
            destination = Path(command[9].removeprefix("--chdir="))
            write_archives(destination, image=b"x" * len(IMAGE))

        with patch.object(subprocess, "run", side_effect=download):
            with self.assertRaisesRegex(ValueError, "integrity verification"):
                guestKernelArchives.acquire(ARCHIVES, self.cache, seed=False, cache_hit=False)

    def test_incomplete_extra_or_symlink_archives_are_rejected(self):
        self.cache.mkdir()
        write_archives(self.cache)
        image = self.cache / "image.deb"
        image.unlink()
        self.assertFalse(guestKernelArchives.verified_archives(self.cache, ARCHIVES))

        target = self.root / "image.deb"
        target.write_bytes(IMAGE)
        image.symlink_to(target)
        self.assertFalse(guestKernelArchives.verified_archives(self.cache, ARCHIVES))

        image.unlink()
        write_archives(self.cache)
        (self.cache / "extra.deb").touch()
        self.assertFalse(guestKernelArchives.verified_archives(self.cache, ARCHIVES))

    def test_manifest_key_changes_with_archive_identity_and_content(self):
        output = self.root / "outputs"
        with patch.dict(os.environ, {"RUNNER_TEMP": str(self.root), "GITHUB_OUTPUT": str(output)}):
            with patch("sys.argv", ["guestKernelArchives.py", "resolve"]):
                for archives in [
                    ARCHIVES,
                    [archive(ARCHIVES[0]["spec"].replace("48.48", "48.49"), IMAGE), ARCHIVES[1]],
                    [archive(ARCHIVES[0]["spec"].replace("amd64", "arm64"), IMAGE), ARCHIVES[1]],
                    [archive(ARCHIVES[0]["spec"], b"rebuilt image"), ARCHIVES[1]],
                ]:
                    with patch.object(guestKernelArchives, "resolve_archives", return_value=("7.0.0-48-generic", archives)):
                        guestKernelArchives.main()
                    manifest = self.root / "guest-kernel-archives.json"
                    self.assertEqual(json.loads(manifest.read_text()), archives)
        keys = [line for line in output.read_text().splitlines() if line.startswith("key=")]
        self.assertEqual(len(set(keys)), 4)

    def test_hash_must_come_from_a_trusted_ubuntu_index(self):
        name, version, arch = "linux-image-7.0.0-48-generic", "7.0.0-48.48", "amd64"
        package_file = SimpleNamespace(origin="Ubuntu")
        candidate = SimpleNamespace(
            parent_pkg=SimpleNamespace(name=name), ver_str=version, arch=arch,
            file_list=[(package_file, 1)],
        )

        class Records(dict):
            def lookup(self, entry):
                return True

        records = Records(Package=name, Version=version, Architecture=arch, SHA256=ARCHIVES[0]["sha256"], Size=len(IMAGE))
        index = SimpleNamespace(is_trusted=True)
        sources = SimpleNamespace(find_index=lambda source: index)
        self.assertEqual(guestKernelArchives.trusted_archive(records, sources, candidate), ARCHIVES[0])
        records["Version"] = "7.0.0-48.49"
        with self.assertRaisesRegex(ValueError, "does not match"):
            guestKernelArchives.trusted_archive(records, sources, candidate)
        records["Version"] = version
        index.is_trusted = False
        with self.assertRaisesRegex(ValueError, "trusted Ubuntu archive"):
            guestKernelArchives.trusted_archive(records, sources, candidate)
        index.is_trusted = True
        package_file.origin = "Third party"
        with self.assertRaisesRegex(ValueError, "trusted Ubuntu archive"):
            guestKernelArchives.trusted_archive(records, sources, candidate)
