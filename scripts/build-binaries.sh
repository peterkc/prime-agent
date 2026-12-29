#!/usr/bin/env bash
#
# Build pi-agent binaries for all platforms locally.
# Mirrors .github/workflows/build-binaries.yml
#
# Usage:
#   ./scripts/build-binaries.sh [--skip-install] [--skip-build] [--offline-model-data] [--aot] [--platform <platform>] [--out <dir>]
#
# Options:
#   --skip-install       Skip npm ci
#   --skip-build         Skip the package build
#   --offline-model-data Build with bundled model data instead of refreshing it
#   --aot                Use Bun's AOT compiler for the host platform only.
#                        With --skip-build, AOT uses the existing built workspace packages.
#   --platform <name>    Build only for specified platform (host, all, darwin-arm64, darwin-x64, linux-x64, linux-arm64, windows-x64, windows-arm64)
#   --out <dir>          Output directory (default: packages/coding-agent/binaries)
#
# Output:
#   packages/coding-agent/binaries/
#     pi-darwin-arm64.tar.gz
#     pi-darwin-x64.tar.gz
#     pi-linux-x64.tar.gz
#     pi-linux-arm64.tar.gz
#     pi-windows-x64.zip
#     pi-windows-arm64.zip

set -euo pipefail

cd "$(dirname "$0")/.."

SKIP_INSTALL=false
SKIP_BUILD=false
OFFLINE_MODEL_DATA=false
AOT=false
PLATFORM=""
OUTPUT_DIR=""

while [[ $# -gt 0 ]]; do
    case $1 in
        --skip-install)
            SKIP_INSTALL=true
            shift
            ;;
        --skip-build)
            SKIP_BUILD=true
            shift
            ;;
        --offline-model-data)
            OFFLINE_MODEL_DATA=true
            shift
            ;;
        --aot)
            AOT=true
            shift
            ;;
        --platform)
            PLATFORM="$2"
            shift 2
            ;;
        --out)
            OUTPUT_DIR="$2"
            shift 2
            ;;
        *)
            echo "Unknown option: $1"
            exit 1
            ;;
    esac
done

if [[ "$AOT" == "true" || "$PLATFORM" == "host" ]]; then
    host_platform="$(node -p 'process.platform.replace(/^win32$/, "windows") + "-" + process.arch')"
    if [[ "$AOT" == "true" && -n "$PLATFORM" && "$PLATFORM" != "host" && "$PLATFORM" != "$host_platform" ]]; then
        echo "Bun AOT can only build the host platform ($host_platform)." >&2
        exit 1
    fi
    PLATFORM="$host_platform"
elif [[ "$PLATFORM" == "all" ]]; then
    PLATFORM=""
fi

# Validate platform if specified
if [[ -n "$PLATFORM" ]]; then
    case "$PLATFORM" in
        darwin-arm64|darwin-x64|linux-x64|linux-arm64|windows-x64|windows-arm64)
            ;;
        *)
            echo "Invalid platform: $PLATFORM"
            echo "Valid platforms: darwin-arm64, darwin-x64, linux-x64, linux-arm64, windows-x64, windows-arm64"
            exit 1
            ;;
    esac
fi

if [[ -z "$OUTPUT_DIR" ]]; then
    OUTPUT_DIR="packages/coding-agent/binaries"
fi
if [[ "$OUTPUT_DIR" != /* ]]; then
    OUTPUT_DIR="$(pwd)/$OUTPUT_DIR"
fi

if ! bun_version="$(bun --version)"; then
    echo "Binary compilation requires Bun 1.5.0 on PATH." >&2
    exit 1
fi
if [[ "$bun_version" != "1.5.0" ]]; then
    echo "Binary compilation requires Bun 1.5.0; found $bun_version." >&2
    exit 1
fi

if [[ "$SKIP_INSTALL" == "false" ]]; then
    echo "==> Installing dependencies..."
    npm ci --ignore-scripts
else
    echo "==> Skipping npm ci (--skip-install)"
fi

if [[ "$SKIP_BUILD" == "false" ]]; then
    if [[ "$OFFLINE_MODEL_DATA" == "true" ]]; then
        echo "==> Building all packages with bundled model data..."
        npm run build:offline
    else
        echo "==> Building all packages..."
        npm run build
    fi
else
    echo "==> Skipping package build (--skip-build)"
fi

echo "==> Building binaries..."
cd packages/coding-agent

# A host build must not remove releases already built for other platforms.
if [[ -n "$PLATFORM" ]]; then
    PLATFORMS=("$PLATFORM")
    rm -rf "$OUTPUT_DIR/$PLATFORM" "$OUTPUT_DIR/pi" # An interrupted archive step leaves pi behind.
    if [[ "$PLATFORM" == windows-* ]]; then
        rm -f "$OUTPUT_DIR/pi-$PLATFORM.zip"
    else
        rm -f "$OUTPUT_DIR/pi-$PLATFORM.tar.gz"
    fi
else
    PLATFORMS=(darwin-arm64 darwin-x64 linux-x64 linux-arm64 windows-x64 windows-arm64)
    rm -rf "$OUTPUT_DIR"
fi

for platform in "${PLATFORMS[@]}"; do
    echo "Building for $platform..."
    mkdir -p "$OUTPUT_DIR/$platform"
    bun_target="bun-$platform"
    if [[ "$platform" == *-x64 ]]; then
        bun_target="${bun_target}-baseline"
    fi

    # Root the embedded worker entries under the same ./src paths used by the runtime.
    # Keep cwd bunfig/.env disabled and package.json resolution enabled (#7684, #10473, #12012).
    binary=pi-agent
    if [[ "$platform" == windows-* ]]; then
        binary=pi-agent.exe
    fi
    set --
    if [[ "$AOT" == "true" ]]; then
        # The AOT checker uses built JS for the coding agent, with one shared config instance.
        set -- --aot --aot-allow-code-from-disk --tsconfig-override=../prime/tsconfig.bun-aot.json --define PRIME_BUN_AOT=true
    fi
    bun build --compile --no-compile-autoload-bunfig --no-compile-autoload-dotenv --compile-autoload-package-json \
        --target="$bun_target" --root=. --define PRIME_BUN_BINARY=true "$@" \
        ../prime/src/bun-cli.ts ./src/utils/image-resize-worker.ts ./src/extensions/codemode/worker.ts \
        --outfile "$OUTPUT_DIR/$platform/$binary"
done

echo "==> Creating release archives..."

# Copy shared files to each platform directory
for platform in "${PLATFORMS[@]}"; do
    cp package.json "$OUTPUT_DIR/$platform/"
    cp README.md "$OUTPUT_DIR/$platform/"
    cp CHANGELOG.md "$OUTPUT_DIR/$platform/"
    cp ../../node_modules/@silvia-odwyer/photon-node/photon_rs_bg.wasm "$OUTPUT_DIR/$platform/"
    mkdir -p "$OUTPUT_DIR/$platform/theme"
    cp dist/modes/interactive/theme/*.json "$OUTPUT_DIR/$platform/theme/"
    mkdir -p "$OUTPUT_DIR/$platform/assets"
    cp dist/modes/interactive/assets/* "$OUTPUT_DIR/$platform/assets/"
    cp -r dist/core/export-html "$OUTPUT_DIR/$platform/"
    cp -r docs "$OUTPUT_DIR/$platform/"
    cp -r examples "$OUTPUT_DIR/$platform/"
    # Keep the Python project beside the binary, not the build machine's venv.
    mkdir -p "$OUTPUT_DIR/$platform/runtime"
    tar -cf - --exclude=__pycache__ -C ../prime/runtime pyproject.toml uv.lock src \
        | tar -xf - -C "$OUTPUT_DIR/$platform/runtime"

    # Copy the selected architecture's native platform helpers next to the executable.
    native_platform="${platform/windows-/win32-}"
    native_path="native/${native_platform%-*}/prebuilds"
    mkdir -p "$OUTPUT_DIR/$platform/$native_path"
    cp -R "../tui/$native_path/$native_platform" "$OUTPUT_DIR/$platform/$native_path/"
done

# Create archives
cd "$OUTPUT_DIR"

for platform in "${PLATFORMS[@]}"; do
    if [[ "$platform" == windows-* ]]; then
        # Windows (zip)
        echo "Creating pi-$platform.zip..."
        (cd "$platform" && zip -r ../pi-$platform.zip .)
    else
        # Unix platforms (tar.gz) - use wrapper directory for mise compatibility
        echo "Creating pi-$platform.tar.gz..."
        mv "$platform" pi && tar -czf pi-$platform.tar.gz pi && mv pi "$platform"
    fi
done

# Extract archives for easy local testing
echo "==> Extracting archives for testing..."
for platform in "${PLATFORMS[@]}"; do
    rm -rf "$platform"
    if [[ "$platform" == windows-* ]]; then
        mkdir -p "$platform" && (cd "$platform" && unzip -q ../pi-$platform.zip)
    else
        tar -xzf pi-$platform.tar.gz && mv pi "$platform"
    fi
done

echo ""
echo "==> Build complete!"
echo "Archives available in $OUTPUT_DIR/"
ls -lh *.tar.gz *.zip 2>/dev/null || true
echo ""
echo "Extracted directories for testing:"
for platform in "${PLATFORMS[@]}"; do
    if [[ "$platform" == windows-* ]]; then
        echo "  $OUTPUT_DIR/$platform/pi-agent.exe"
    else
        echo "  $OUTPUT_DIR/$platform/pi-agent"
    fi
done
