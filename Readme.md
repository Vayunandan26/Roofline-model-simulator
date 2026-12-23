![Roofline Model Simulator header](./static//roofline-header.png)

# Roofline Model Simulator

A browser-based Roofline Model simulator with a Go calculation engine compiled to WebAssembly. The intro page at the site root links to the simulator, where you can explore compute and memory ceilings, cache-level roofs, operational intensity, and workload bottlenecks.

## What it does

The Roofline Model estimates attainable performance from peak compute throughput, memory bandwidth, and operational intensity:

$$P = \min(\pi, \beta I)$$

The ridge point is the operational intensity where the memory roof meets the compute ceiling:

$$I_{ridge} = \frac{\pi}{\beta}$$

The simulator plots these ceilings on a log–log canvas and analyzes workloads as memory-bound, compute-bound, cache-resident, or beyond configured hardware limits. It reports the active roof and efficiency for measured performance.

## Features

- Five FP32 hardware presets: NVIDIA RTX 4090, NVIDIA H100 SXM5, Apple M3 Max, AMD EPYC 9654, and Intel Xeon Platinum 8480+.
- Custom hardware parameters for peak compute, DRAM bandwidth, and optional L1/L2/L3 bandwidths.
- Six FP32 workload presets: Vector Addition, SpMV, 2D 5-Point Stencil, Conv2D, FlashAttention, and SGEMM.
- Custom workloads with FLOP count, memory traffic, and optional measured performance.
- Main DRAM/compute roofline and optional cache roofs, with toggles for cache roofs, gridlines, and labels.
- Kernel bottleneck analysis, including operational intensity, DRAM ceiling, achieved performance, active roof, and roofline efficiency.
- Go WebAssembly engine in the browser, with a JavaScript fallback if WebAssembly assets are unavailable.

## Repository layout

```text
.
├── core.go                 # Roofline calculations, analysis, and presets
├── main.go                 # Local HTTP server
├── main_js.go              # WebAssembly exports
├── scripts/build-pages.sh  # Builds the static site and WebAssembly assets
├── web/
│   ├── index.html          # Intro page
│   ├── simulator/index.html # Simulator interface at /simulator/
│   ├── style.css           # Page styling
│   └── app.js              # UI, chart, WASM loader, and fallback
└── docs/github-pages.md    # GitHub Pages deployment notes
```

The build creates `dist/` with the frontend, `roofline.wasm`, and Go's `wasm_exec.js` runtime. `dist/` is generated and is not committed.

## Requirements

- Go 1.25 or later (see `go.mod`).

## Run locally

Build the static assets and start the local server:

```bash
./scripts/build-pages.sh
go run .
```

Open [http://localhost:2684](http://localhost:2684). The server uses `dist/` when its generated assets are present. Without a build, it serves `web/` and the interface uses its JavaScript fallback.

## GitHub Pages

See [docs/github-pages.md](docs/github-pages.md) for the static site build and deployment notes.

## License

GPL-3.0; see [LICENSE](LICENSE).
