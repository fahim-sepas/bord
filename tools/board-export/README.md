# One-time legacy exporter

This tool is outside the workspace. Only installations with legacy data need it.
Run from the repository root with Node 24 and a private output directory.

```sh
npm install --prefix tools/board-export --ignore-scripts
# Set BOARD_SOURCE_URL to the frozen source copy before running.
node tools/board-export/export.ts --out "$HOME/bord-cutover/collaboration.json"
```

An existing 0.64.0 install can be supplied with `--package-dir`. The exporter
checks the version, reads the feed from zero and cross-checks current messages,
threads, tasks, schedules and attachment metadata. No file bytes are copied.
The snapshot is sensitive. Review the warnings and follow the
[upgrade and rollback instructions](../../docs/board-import.md) before importing.
