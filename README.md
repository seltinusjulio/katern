# Katern

**Katern** is a privacy-first, offline-capable PDF booklet converter that transforms portrait PDF documents (A5, Half Letter, A4, US Letter, or custom sizes) into print-ready **A4 landscape 2-up saddle-stitch booklets** (*bookfold imposition*).

All PDF parsing, imposition, auto-cropping, 3D previewing, and file generation run **100% locally**—either directly in your web browser or as a standalone portable Windows desktop app powered by **Tauri v2**. No files are ever uploaded to a server.

---

## Features

### Prepress & Imposition Engine
- **2-Up Saddle-Stitch Imposition:** Automatically pads documents to a multiple of 4 pages and arranges pages for double-sided A4 landscape printing and center folding.
- **Blank Page Placement:** Choose whether automatically added blank pages are placed at the end of the booklet or right before the back cover.
- **Flexible Source Dimensions & Scaling:** Auto-detect PDF dimensions or force presets (`A5`, `Half Letter`, `A4`, `US Letter`, or `Custom` mm), with `Fit to Slot` or `Actual Size (100%)` scaling and `Center`, `Spine`, or `Outer` alignment.
- **Margins & Print Marks:** Independently configure outer margins and spine gutter margins, toggle dashed center fold lines, and add subtle cover staple guide dots on the outer cover sheet.
- **Smart Auto-Crop:** Detect and trim excess white page margins with configurable padding and brightness threshold.

### Export & Printing
- **Multiple Print Modes:** Export a single combined duplex PDF (`Automatic Duplex — Flip on Short Edge`) or split odd/even sheet sides for manual duplex printers.
- **Compression & Quality Options:** Defaults to **Standard Lossless Vector** (crisp vector text with Flate compression), alongside `None`, `Balanced (~200 DPI)`, and `Compact (~150 DPI)` rasterized presets.
- **Batch Processing & ZIP Export:** Queue multiple PDFs at once, inspect individual settings, and export all converted booklets into a single ZIP archive with automatic filename deduplication.
- **Native Desktop File Saving:** When running the portable Windows build, exports open the native Windows *Save As* dialog via Tauri plugins.

### Interactive Previews
- **Sheet Viewer & Side-by-Side Mode:** Inspect front and back sides of every A4 print sheet with 50%–250% zoom controls.
- **Fullscreen Preview Theater:** Review the assembled booklet spread-by-spread or in flipbook mode with keyboard shortcuts and mouse-wheel navigation.
- **3D Booklet Studio:** Lazy-loaded Three.js WebGL simulation showing A4→A5 folding, center staples, and spread inspection.
- **Light & Dark Themes:** Swiss editorial prepress interface supporting both light and dark modes.

### Truly Offline Architecture
- Bundled UI typography (`@fontsource/archivo`, `@fontsource/plus-jakarta-sans`, `@fontsource/jetbrains-mono`) and local PDF.js CMaps & standard fonts—zero runtime external CDN dependencies.

---

## How Saddle-Stitch Imposition Works

For an 8-page A5 document printed on 2 sheets of A4 landscape paper:

| Sheet | Side | Left Slot | Right Slot |
| :--- | :--- | :--- | :--- |
| **Sheet 1** | Front | Page 8 (Back Cover) | Page 1 (Front Cover) |
| **Sheet 1** | Back | Page 2 | Page 7 |
| **Sheet 2** | Front | Page 6 | Page 3 |
| **Sheet 2** | Back | Page 4 | Page 5 |

**Recommended Print Settings:**
- **Paper Size:** A4
- **Orientation:** Landscape
- **Scale:** 100% / Actual Size
- **Double-Sided (Duplex):** **Flip on Short Edge**

Once printed, stack the sheets in order, fold them in half along the center crease, and staple along the spine.

---

## Tech Stack

- **Frontend:** React 19, TypeScript, Vite 8, Tailwind CSS v4, Lucide Icons
- **PDF & File Processing:** `pdf-lib`, `pdfjs-dist`, `jszip`
- **3D Visualization:** Three.js (code-split and lazy-loaded)
- **Desktop Wrapper:** Tauri v2 (`tauri-plugin-dialog`, `tauri-plugin-fs`)
- **Quality & Testing:** Vitest, Testing Library, Biome, TypeScript (`tsc`)

---

## Getting Started

### Prerequisites
- **Node.js** `22+` and `npm`
- *(Optional — for Desktop Builds)* **Rust** (stable toolchain) and **Microsoft Edge WebView2** (pre-installed on Windows 10/11)

### Run the Web App Locally

```bash
# Install dependencies
npm install

# Start the development server at http://localhost:3000
npm run dev
```

### Build for Production (Web)

```bash
# Run linting, typechecking, tests, and production bundle
npm run verify

# Or build directly into ./dist
npm run build
```

### Run & Build the Portable Desktop App (Tauri v2)

```bash
# Launch desktop app in development mode
npm run tauri dev

# Build standalone portable executable (no installer)
npm run tauri:build:portable
```

The standalone Windows binary is output to `src-tauri/target/release/katern.exe`.

---

## Available Scripts

| Script | Description |
| :--- | :--- |
| `npm run dev` | Start Vite dev server on port `3000` |
| `npm run build` | Build production web assets into `dist/` |
| `npm run preview` | Preview the production build locally |
| `npm run lint` | Run TypeScript typecheck (`tsc --noEmit`) and Biome linter |
| `npm run typecheck` | Run TypeScript type checking only |
| `npm run lint:biome` | Run Biome lint checks on `src/` |
| `npm test` | Run the full Vitest unit & integration test suite |
| `npm run test:coverage` | Run tests with V8 coverage report |
| `npm run verify` | Run `lint`, `test:coverage`, and `build` sequentially |
| `npm run tauri` | Invoke the Tauri CLI |
| `npm run tauri:build:portable` | Build portable desktop binary (`tauri build --no-bundle`) |
| `npm run release` | Manage semantic versioning and release metadata |
| `npm run changelog:generate` | Regenerate `CHANGELOG.md` from commit history |

---

## Project Structure

```text
.
├── .github/workflows/
│   ├── deploy.yml              # Automated web deployment to GitHub Pages
│   ├── build-portable.yml      # Auto-versioning, changelog & Windows portable release on main
│   └── release-windows.yml     # Tag-based / manual Windows portable release workflow
├── scripts/
│   ├── generate-changelog.js   # Conventional Commit changelog generator
│   ├── generate-icons.mjs      # Application icon generator
│   └── release.mjs             # Automated SemVer bumping & version sync script
├── src/
│   ├── components/             # UI modules (SheetViewer, BookletSettings, 3D Studio, Theater, etc.)
│   ├── context/                # Theme and Toast notification providers
│   ├── types/                  # Shared TypeScript interfaces for booklet imposition
│   └── utils/                  # Imposition math, PDF rendering/generation, auto-crop, ZIP & file save
├── src-tauri/                  # Tauri v2 Rust desktop shell & capabilities config
├── CHANGELOG.md                # Release history
└── package.json
```

---

## CI/CD & Releases

This repository includes automated GitHub Actions workflows:

- **Web Deployment (`deploy.yml`):** Verifies lint and tests on pushes to `main` and deploys the static bundle to GitHub Pages.
- **Portable Windows Releases (`build-portable.yml` & `release-windows.yml`):** Automatically bumps semantic versions across `package.json`, `src-tauri/tauri.conf.json`, and `src-tauri/Cargo.toml`, updates `CHANGELOG.md`, compiles the standalone `Katern.exe` on `windows-latest`, and publishes `.zip`, `.exe`, and `SHA256SUMS.txt` assets to GitHub Releases.

---

## Changelog

See [CHANGELOG.md](./CHANGELOG.md) for the full version history.

## License

Licensed under the **Apache License 2.0**.
