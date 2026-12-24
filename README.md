# bloodshot

bloodshot checks screenshots and rendered frames from the command line.
It compares an image against a reference, checks one image for common visual defects, and checks frame sequences for motion problems.
It also runs as a Model Context Protocol (MCP) server so coding agents can call the same checks.

bloodshot is written in [Blood](https://github.com/anomalyco/blood).

## What it does

- **Perceptual image diff.** Compares an expected image with an actual image in Oklab color space and reports the mean and maximum color difference (delta E), the percentage of changed pixels, and a bounding box for each changed region. It can estimate an integer shift between the images and report how confident it is. With a non-zero tolerance it ignores 1-unit channel rounding differences, which graphics drivers often produce. Rectangular masks exclude regions from the comparison.
- **Reference-free visual lint.** Checks one image without a reference. It reports blank screens, text or controls with low WCAG contrast, content that touches the image border (edge clipping), sibling controls that are misaligned by 1 to 6 pixels, and an unexpected theme or background color.
- **Frame sequence checks.** Reads two or more frames, or the frames of an animated GIF, and reports brightness flashes (flicker), large content jumps (layout jump), repeated frames (stutter), and sequences that do not change when a change is required (no-op).
- **Annotated output.** Writes a diff heatmap PNG, a side-by-side PNG (expected, actual, heatmap), a padded crop for each changed region, and a lint overlay PNG.
- **MCP server.** Speaks newline-delimited JSON-RPC 2.0 over standard input and output and exposes the diff, lint, sequence, and crop operations as tools.

bloodshot reads PNG, JPEG, WebP, BMP, QOI, PPM, and GIF files.
For single-image commands, GIF input uses the first frame. For `sequence`, a single GIF path uses all composited frames.

## Install

### Prebuilt binary

Download the archive for your platform from [GitHub Releases](https://github.com/SphericalKat/bloodshot/releases):

| Platform | Asset |
| --- | --- |
| macOS on Apple silicon | `bloodshot-<version>-macos-arm64.tar.gz` |
| Linux on x86_64 | `bloodshot-<version>-linux-x86_64.tar.gz` |
| Linux on arm64 | `bloodshot-<version>-linux-arm64.tar.gz` |

Each archive holds `bloodshot`, `README.md`, and `LICENSE`.
Each release also publishes a `.sha256` file for every archive.

```sh
VERSION=0.1.0
TARGET=macos-arm64   # or linux-x86_64, linux-arm64
curl -fsSLO "https://github.com/SphericalKat/bloodshot/releases/download/v${VERSION}/bloodshot-${VERSION}-${TARGET}.tar.gz"
curl -fsSLO "https://github.com/SphericalKat/bloodshot/releases/download/v${VERSION}/bloodshot-${VERSION}-${TARGET}.tar.gz.sha256"
shasum -a 256 -c "bloodshot-${VERSION}-${TARGET}.tar.gz.sha256"   # sha256sum -c on Linux
tar -xzf "bloodshot-${VERSION}-${TARGET}.tar.gz"
mkdir -p "$HOME/.local/bin"
install -m 755 bloodshot "$HOME/.local/bin/bloodshot"
```

### Build from source

Install Blood `0.0.22` from its [release page](https://github.com/anomalyco/blood/releases/tag/v0.0.22).
Linux builds also need Clang 16 or newer.
Then run:

```sh
blood pkg fetch
blood build bloodshot.main -o bloodshot
install -m 755 bloodshot "$HOME/.local/bin/bloodshot"
```

## CLI

```
bloodshot <command> [options]
```

| Command | Purpose |
| --- | --- |
| `diff <expected> <actual>` | Compare two images. |
| `lint <image>` | Check one image for common visual problems. |
| `sequence <file>...` | Check a frame sequence for motion problems. Pass one animated GIF to use its frames. |
| `crop <image> <x,y,w,h>` | Crop a region and save it as a PNG. |
| `mcp` | Run the MCP server on standard input and output. |
| `help` | Show help. |

Exit codes:

- `0`: the check passed or the command succeeded.
- `1`: a visual check failed.
- `2`: a usage error, an invalid argument, or a file or image error.

### Diff

```sh
bloodshot diff expected.png actual.png
bloodshot diff expected.png actual.png --max-delta-e 0.02 --max-mismatch-pct 0.1
bloodshot diff expected.png actual.png --mask 0,0,200,40 --mask 300,500,120,40:footer
bloodshot diff expected.png actual.png --out-diff heatmap.png --out-side-by-side side.png --out-crops-dir crops/
bloodshot diff expected.png actual.png --json
```

| Option | Default | Meaning |
| --- | --- | --- |
| `--max-delta-e F` | `0.02` | Largest allowed Oklab color difference per pixel. Use `0` for an exact comparison. |
| `--max-mismatch-pct F` | `0` | Largest allowed percentage of differing pixels. |
| `--mask x,y,w,h[:label]` | none | Ignore a rectangle. Repeat the option to add more masks. |
| `--max-shift N` | `16` | Largest shift in pixels to try when estimating movement. |
| `--out-diff PATH` | none | Write an annotated heatmap PNG. |
| `--out-side-by-side PATH` | none | Write expected, actual, and heatmap in one PNG. |
| `--out-crops-dir DIR` | none | Write a padded PNG crop for each changed region. |
| `--json` | off | Print the result as JSON. |

The text report lists the result, pixel counts, delta E values, and changed regions.
When it finds a shift, it also prints `dx`, `dy`, and a confidence value between `0` and `1`.
A shift means that content at `(x, y)` in the expected image appears at `(x + dx, y + dy)` in the actual image.

### Lint

```sh
bloodshot lint screen.png
bloodshot lint screen.png --min-contrast 4.5 --expect-theme dark --expect-bg '#101418'
bloodshot lint screen.png --out-annotated overlay.png --json
```

| Option | Default | Meaning |
| --- | --- | --- |
| `--min-contrast F` | `4.5` | Smallest allowed WCAG contrast ratio for text and controls. |
| `--expect-theme dark\|light` | none | Require a dark or light theme. |
| `--expect-bg #RRGGBB` | none | Require this background color. `#RGB` is also accepted. |
| `--out-annotated PATH` | none | Write an annotated overlay PNG. |
| `--json` | off | Print the result as JSON. |

Each finding has a rule name (`blank-screen`, `low-contrast`, `edge-clipping`, `alignment`, or `theme-palette`), a severity, a message, and, when available, a bounding box, a measured value, and a threshold.

### Sequence

```sh
bloodshot sequence frame0.png frame1.png frame2.png
bloodshot sequence anim.gif --expect-change
bloodshot sequence frame0.png frame1.png --flash-threshold 0.35 --stutter-frames 3 --json
```

| Option | Default | Meaning |
| --- | --- | --- |
| `--expect-change` | off | Fail when the sequence shows no visible change. |
| `--flash-threshold F` | `0.35` | Smallest mean brightness jump that counts as a flash. |
| `--stutter-frames N` | `3` | Number of repeated frames that counts as a stutter. |
| `--json` | off | Print the result as JSON. |

All frames must have the same width and height.
Each finding names its rule (`no-op`, `flicker`, `layout-jump`, or `stutter`) and the frame range it covers.

### Crop

```sh
bloodshot crop screen.png 120,80,400,300 --out region.png --pad 8
```

| Option | Default | Meaning |
| --- | --- | --- |
| `--out PATH` | required | Write the cropped PNG to this path. |
| `--pad N` | `0` | Add N pixels of padding around the region. |

The rectangle is clamped to the image bounds.

## MCP server

```sh
bloodshot mcp
```

The server reads newline-delimited JSON-RPC 2.0 requests from standard input and writes one response per line to standard output.
It supports `initialize`, `ping`, `tools/list`, and `tools/call`.
A client must send `initialize` before it calls `tools/list` or `tools/call`.
The server negotiates protocol version `2025-11-25`, `2025-06-18`, or `2024-11-05`.

| Tool | Purpose |
| --- | --- |
| `bloodshot_diff` | Compare two images. Accepts `expected_path`, `actual_path`, `max_delta_e`, `max_mismatch_pct`, `masks`, `max_shift`, `out_diff_path`, `out_side_by_side_path`, and `out_crops_dir`. |
| `bloodshot_lint` | Check one image. Accepts `image_path`, `min_contrast`, `expect_theme`, `expect_bg`, and `out_annotated_path`. |
| `bloodshot_sequence` | Check a frame sequence. Accepts `paths`, `expect_change`, `flash_threshold`, and `stutter_frames`. |
| `bloodshot_crop` | Crop a padded region. Accepts `image_path`, `rect`, `out_path`, and `pad`. |

Use the full path to the binary in the client configuration.
Replace `/Users/you/.local/bin/bloodshot` in the examples below with your path.

### Claude Code

Add this to `.mcp.json` in your project root:

```json
{
  "mcpServers": {
    "bloodshot": {
      "type": "stdio",
      "command": "/Users/you/.local/bin/bloodshot",
      "args": ["mcp"]
    }
  }
}
```

You can also run `claude mcp add bloodshot -- /Users/you/.local/bin/bloodshot mcp`.

### OpenCode

Add this to `opencode.json`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "bloodshot": {
      "type": "local",
      "command": ["/Users/you/.local/bin/bloodshot", "mcp"],
      "enabled": true
    }
  }
}
```

### Codex

Add this to `~/.codex/config.toml`:

```toml
[mcp_servers.bloodshot]
command = "/Users/you/.local/bin/bloodshot"
args = ["mcp"]
```

### Cursor

Add this to `.cursor/mcp.json` in your project or to `~/.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "bloodshot": {
      "command": "/Users/you/.local/bin/bloodshot",
      "args": ["mcp"]
    }
  }
}
```

## Development

```sh
blood check
blood test
blood lint types.blood io.blood diff.blood lint.blood sequence.blood annotate.blood mcp.blood main.blood
```

Build a release archive:

```sh
./scripts/package.sh 0.1.0 macos-arm64
```

The script builds `dist/bloodshot`, then writes `dist/bloodshot-<version>-<target>.tar.gz` and `dist/bloodshot-<version>-<target>.tar.gz.sha256`.
Set `PORTABLE=1` to build with `BLOOD_CPU=generic` so the binary runs on older CPUs.
If you omit the target, the script detects it from the current machine.

CI runs on macOS arm64 and Linux x86_64.
The release workflow builds archives for macOS arm64, Linux x86_64, and Linux arm64.

## License

MIT. See `LICENSE`.
