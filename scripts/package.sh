#!/usr/bin/env bash
# Build bloodshot and package a release archive.
# Usage: scripts/package.sh [VERSION] [TARGET]
# Set PORTABLE=1 to build with BLOOD_CPU=generic for older CPUs.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

VERSION="${1:-}"
if [ -z "$VERSION" ]; then
    VERSION="$(sed -n 's/^[[:space:]]*version:[[:space:]]*"\([^"]*\)".*/\1/p' package.blood | head -n 1)"
fi
if [ -z "$VERSION" ]; then
    echo "error: cannot read the version from package.blood; pass it as the first argument" >&2
    exit 2
fi
VERSION="${VERSION#v}"

TARGET="${2:-}"
if [ -z "$TARGET" ]; then
    case "$(uname -s)-$(uname -m)" in
        Darwin-arm64) TARGET="macos-arm64" ;;
        Darwin-x86_64) TARGET="macos-x86_64" ;;
        Linux-x86_64) TARGET="linux-x86_64" ;;
        Linux-aarch64 | Linux-arm64) TARGET="linux-arm64" ;;
        *)
            echo "error: unknown platform $(uname -s)-$(uname -m); pass the target as the second argument" >&2
            exit 2
            ;;
    esac
fi

if ! command -v blood >/dev/null 2>&1; then
    echo "error: blood is not on PATH; install Blood 0.0.22 first" >&2
    exit 2
fi

if [ "${PORTABLE:-0}" = "1" ]; then
    export BLOOD_CPU=generic
fi

mkdir -p dist
blood build bloodshot.main -o dist/bloodshot

ARCHIVE_NAME="bloodshot-${VERSION}-${TARGET}.tar.gz"
ARCHIVE="dist/${ARCHIVE_NAME}"

STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT

cp dist/bloodshot "$STAGE/bloodshot"
cp README.md "$STAGE/README.md"
cp LICENSE "$STAGE/LICENSE"
chmod 755 "$STAGE/bloodshot"

tar -czf "$ARCHIVE" -C "$STAGE" bloodshot README.md LICENSE

if command -v sha256sum >/dev/null 2>&1; then
    (cd dist && sha256sum "$ARCHIVE_NAME" > "${ARCHIVE_NAME}.sha256")
else
    (cd dist && shasum -a 256 "$ARCHIVE_NAME" > "${ARCHIVE_NAME}.sha256")
fi

echo "built $ARCHIVE"
echo "wrote ${ARCHIVE}.sha256"
