# ISO to ZIP64 Converter (Max 100 GB)

A zero-RAM streaming web application that inspects `.iso` disc images and converts their contents into standard `.zip` / **ZIP64** archives, supporting input files up to **100 GB** (`100 GiB` / `107,374,182,400 bytes`).

## Features

- **100 GB File Limit Enforced**: Validated in the browser UI, Web Worker, and Node.js backend (`413 Payload Too Large`).
- **Broad ISO Filesystem Support**:
  - **ISO 9660** (ECMA-119), including raw 2352-byte CD Mode 1 / Mode 2 XA images
  - **Joliet** (UTF-16BE Unicode long filenames, Levels 1–3)
  - **Rock Ridge** (SUSP/RRIP UTF-8 names, continuation areas `CE`, POSIX modes, symlinks `SL`, and deep directory relocation `CL`/`RE`)
  - **Multi-Extent ISO 9660** files (`> 4 GB`)
  - **UDF (ECMA-167 / 1.02–2.60)** including inline File Entries, Short/Long/Extended Allocation Descriptors, Allocation Extent chains, and Type 2 Metadata Partitions
- **True ZIP64 Output**: Automatically emits ZIP64 Local File Headers, 64-bit Data Descriptors, Central Directory Extra Fields (`0x0001`), and ZIP64 EOCD/Locator records when entry sizes, archive offsets, or entry counts exceed 32-bit ZIP limits.
- **Three Delivery Engines**:
  1. **Direct-to-Disk Stream** (`showSaveFilePicker` in Chromium): Zero network upload, constant ~32 MB RAM, streams directly to disk up to 100 GB.
  2. **Server Streaming Pipeline** (Node.js backend): Uploads in 32 MiB chunks (up to 100 GB) and streams ZIP64 straight to the browser Download Manager (works in all browsers).
  3. **Quick Browser Download** (`Blob`): Instant in-memory download for archives ≤ 1.5 GB.
- **Interactive ISO Explorer**: Browse folders, search paths, switch filesystem views (e.g., UDF vs Joliet vs Rock Ridge), and include/exclude individual files or directories.
- **Live Telemetry & Controls**: Throughput (`MB/s`), ETA, output byte counter, Pause/Resume, and Cancel.

## Running Locally

```bash
cd iso-to-zip
npm start
```

Open `http://127.0.0.1:3000` in your browser.

## Running Tests

```bash
cd iso-to-zip
npm test
```
