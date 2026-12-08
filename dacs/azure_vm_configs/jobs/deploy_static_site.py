#!/usr/bin/env python3
"""Upload only the public site to an existing Azure Storage static website."""

import argparse
from pathlib import Path
import re
import shutil
import subprocess
import sys


SITE = Path(__file__).resolve().parents[1] / "site"
CONTENT_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--account", required=True, help="Existing StorageV2 account name.")
    parser.add_argument("--subscription", required=True, help="Explicit deployment subscription.")
    parser.add_argument("--az", default="az", help="Azure CLI executable.")
    args = parser.parse_args()
    if not re.fullmatch(r"[a-z0-9]{3,24}", args.account):
        parser.error("Storage account names require 3-24 lowercase letters and digits, with no hyphens.")
    az = shutil.which(args.az)
    if not az:
        parser.error("Azure CLI was not found.")
    if not (SITE / "data" / "manifest.json").is_file():
        parser.error("Refresh the VM data before deploying.")
    files = sorted(path for path in SITE.rglob("*") if path.is_file())
    if any(path.suffix not in CONTENT_TYPES or path.is_symlink() for path in files):
        parser.error("The site contains an unexpected file type or symbolic link. Review it before publishing.")
    common = ["--account-name", args.account, "--auth-mode", "login",
              "--subscription", args.subscription, "--only-show-errors", "--output", "none"]
    subprocess.run([az, "storage", "blob", "service-properties", "update", *common,
                    "--static-website", "--index-document", "index.html", "--404-document", "404.html"],
                   check=True)
    # Upload the manifest last so clients can detect incomplete snapshot updates.
    files.sort(key=lambda path: path.relative_to(SITE).as_posix() == "data/manifest.json")
    for path in files:
        relative = path.relative_to(SITE).as_posix()
        subprocess.run([az, "storage", "blob", "upload", *common,
                        "--container-name", "$web", "--name", relative, "--file", str(path),
                        "--overwrite", "true", "--no-progress", "--content-type", CONTENT_TYPES[path.suffix],
                        "--content-cache-control", "no-cache"], check=True)
    print(f"Uploaded {len(files)} public files. Verify the account's primaryEndpoints.web URL.")


if __name__ == "__main__":
    try:
        main()
    except (OSError, subprocess.CalledProcessError) as error:
        print(f"Deployment failed: {error}", file=sys.stderr)
        sys.exit(1)
