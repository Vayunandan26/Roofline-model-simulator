'use strict';

// Application State
let wasmReady = false;
let hardwarePresets = [];
let kernelPresets = [];
let currentHardware = null;
let plottedKernels = []; // [{ id, kernel, analysis, color, fromPreset }]
let selectedKernelId = null;
let renderedPoints = []; // [{ id, x, y, kernel, analysis }]

let showCaches = true;
let showGrid = true;
let showLabels = true;
let nextKernelId = 1;
let resizeRaf = null;

const KERNEL_COLORS = [
    '#38bdf8', '#22c55e', '#f59e0b', '#f43f5e',
    '#a855f7', '#14b8a6', '#fb7185', '#eab308'
];

// --- WASM Initialization with MIME-safe + Path-safe Fallback ---
async function instantiateWasmFromUrl(url, go) {
    const response = await fetch(url);
    if (!response.ok) {
        throw new Error(`HTTP ${response.status} fetching ${url}`);
    }

    if (typeof WebAssembly.instantiateStreaming === 'function') {
        try {
            return await WebAssembly.instantiateStreaming(response.clone(), go.importObject);
        } catch (streamErr) {
            // Fall back to ArrayBuffer when server sends non-application/wasm MIME type
            console.info(`instantiateStreaming fallback for ${url}:`, streamErr.message);
        }
    }

    const bytes = await response.arrayBuffer();
    return WebAssembly.instantiate(bytes, go.importObject);
}

async function initWasm() {
    const statusEl = document.getElementById('wasm-status');

    if (typeof Go !== 'function') {
        console.warn('wasm_exec.js not loaded; using JS fallback mode.');
        setStatusBadge(statusEl, 'JS Fallback Mode', 'fallback');
        loadFallbackData();
        return;
    }

    // Try web-local path first (GitHub Pages / web root), then repo-root output path
    const candidatePaths = ['roofline.wasm', '../output/wasm/roofline.wasm'];

    for (const path of candidatePaths) {
        try {
            const go = new Go();
            const result = await instantiateWasmFromUrl(path, go);
            go.run(result.instance);

            if (typeof window.goGetHardwarePresets !== 'function') {
                throw new Error('WASM loaded, but exported Go functions were not registered.');
            }

            wasmReady = true;
            setStatusBadge(statusEl, 'Go WASM Active', 'wasm');
            hardwarePresets = JSON.parse(window.goGetHardwarePresets());
            kernelPresets = JSON.parse(window.goGetKernelPresets());
            initializeApp();
            return;
        } catch (err) {
            console.warn(`Failed loading WASM from ${path}:`, err.message);
        }
    }

    setStatusBadge(statusEl, 'JS Fallback Mode', 'fallback');
    loadFallbackData();
}

function setStatusBadge(el, text, cls) {
    el.textContent = text;
    el.className = `status-badge ${cls}`;
}

// --- Minimal Fallback Mode (only used if WASM cannot be loaded) ---
function loadFallbackData() {
    hardwarePresets = [
        { name: 'NVIDIA RTX 4090 (FP32)', peak_flops: 82.6e12, memory_bw: 1008e9, l1_bw: 25e12, l2_bw: 6e12, l3_bw: 0 },
        { name: 'NVIDIA H100 SXM5 (FP32)', peak_flops: 67e12, memory_bw: 3.35e12, l1_bw: 33e12, l2_bw: 12e12, l3_bw: 0 },
        { name: 'Apple M3 Max (FP32)', peak_flops: 14.2e12, memory_bw: 400e9, l1_bw: 8e12, l2_bw: 2e12, l3_bw: 0 },
        { name: 'AMD EPYC 9654 (FP32)', peak_flops: 5.8e12, memory_bw: 460e9, l1_bw: 15e12, l2_bw: 5e12, l3_bw: 2e12 },
        { name: 'Intel Xeon Platinum 8480+ (FP32)', peak_flops: 4.5e12, memory_bw: 307e9, l1_bw: 12e12, l2_bw: 4e12, l3_bw: 1.5e12 }
    ];

    kernelPresets = [
        { name: 'Vector Addition (FP32)', flops: 1e9, bytes: 12e9, actual_flops: 0, target_efficiency: 0.82 },
        { name: 'SpMV (CSR, FP32)', flops: 2e9, bytes: 16e9, actual_flops: 0, target_efficiency: 0.55 },
        { name: '2D Stencil (5-Point, FP32)', flops: 10e9, bytes: 12e9, actual_flops: 0, target_efficiency: 0.76 },
        { name: 'Conv2D (ResNet Layer, FP32)', flops: 120e9, bytes: 2.4e9, actual_flops: 0, target_efficiency: 0.65 },
        { name: 'FlashAttention (FP32)', flops: 500e9, bytes: 2e9, actual_flops: 0, target_efficiency: 0.72 },
        { name: 'SGEMM (4096×4096, FP32)', flops: 2 * 4096 * 4096 * 4096, bytes: 3 * 4096 * 4096 * 4, actual_flops: 0, target_efficiency: 0.84 }
    ];

    initializeApp();
}

function fallbackCalculateRoofline(hw, minOI, maxOI, numPoints) {
    const ridge = hw.memory_bw > 0 ? hw.peak_flops / hw.memory_bw : 0;
    const sample = (bw, r) => {
        const logMin = Math.log10(minOI);
        const logMax = Math.log10(maxOI);
        const step = (logMax - logMin) / (numPoints - 1);
        const ois = [];
        for (let i = 0; i < numPoints; i++) ois.push(Math.pow(10, logMin + i * step));
        if (r > minOI && r < maxOI) {
            ois.push(r);
            ois.sort((a, b) => a - b);
        }
        return ois.map(oi => ({ oi, performance: Math.min(hw.peak_flops, bw * oi) }));
    };

    const cacheRoofs = [];
    [['L1 Cache', hw.l1_bw], ['L2 Cache', hw.l2_bw], ['L3 Cache', hw.l3_bw]].forEach(([name, bw]) => {
        if (bw > 0) {
            const cRidge = hw.peak_flops / bw;
            cacheRoofs.push({ name, bandwidth: bw, ridge_point: cRidge, points: sample(bw, cRidge) });
        }
    });

    return {
        ridge_point: ridge,
        main_curve: sample(hw.memory_bw, ridge),
        cache_roofs: cacheRoofs
    };
}

function fallbackAnalyzeKernel(hw, k) {
    const oi = k.bytes > 0 ? k.flops / k.bytes : 0;
    const ridge = hw.memory_bw > 0 ? hw.peak_flops / hw.memory_bw : 0;
    const dramRoof = Math.min(hw.peak_flops, hw.memory_bw * oi);
    const eps = 1.0001;

    let bottleneck = oi < ridge ? 'Memory-Bound' : 'Compute-Bound';
    let memoryLevel = oi < ridge ? 'DRAM' : 'Compute';
    let activeCeiling = dramRoof;
    let exceedsDRAM = false;
    let exceedsPeak = false;

    if (k.actual_flops > hw.peak_flops * eps) {
        exceedsPeak = true;
        exceedsDRAM = true;
        bottleneck = 'Exceeds Hardware Peak';
        memoryLevel = 'Exceeds Peak';
        activeCeiling = hw.peak_flops;
    } else if (k.actual_flops > dramRoof * eps) {
        exceedsDRAM = true;
        const levels = [['L3 Cache', hw.l3_bw], ['L2 Cache', hw.l2_bw], ['L1 Cache', hw.l1_bw]];
        let matched = false;
        for (const [name, bw] of levels) {
            if (bw <= hw.memory_bw) continue;
            const cRoof = Math.min(hw.peak_flops, bw * oi);
            if (k.actual_flops <= cRoof * eps) {
                memoryLevel = name;
                bottleneck = `Cache-Resident (${name})`;
                activeCeiling = cRoof;
                matched = true;
                break;
            }
        }
        if (!matched) {
            memoryLevel = 'On-Chip Cache / Registers';
            bottleneck = 'Cache-Resident (Above Configured Caches)';
            activeCeiling = hw.peak_flops;
        }
    }

    const efficiency = k.actual_flops > 0 && activeCeiling > 0
        ? (k.actual_flops / activeCeiling) * 100
        : 0;

    const recs = [];
    if (exceedsPeak) {
        recs.push('Measured performance exceeds the configured FP32 Peak FLOP/s ceiling.');
    } else if (exceedsDRAM) {
        recs.push(`Achieved performance exceeds DRAM bandwidth—likely resident in ${memoryLevel}.`);
    } else if (oi < ridge) {
        recs.push(`Kernel is DRAM memory-bound (OI ${oi.toFixed(2)} < Ridge ${ridge.toFixed(2)} FLOPs/Byte).`);
        recs.push('Increase operational intensity with tiling, operator fusion, or lower precision.');
    } else {
        recs.push(`Kernel is compute-bound (OI ${oi.toFixed(2)} >= Ridge ${ridge.toFixed(2)} FLOPs/Byte).`);
        recs.push('Improve SIMD/SIMT utilization, FMA throughput, and instruction-level parallelism.');
    }

    return {
        kernel: k,
        hardware: hw,
        operational_intensity: oi,
        ridge_point: ridge,
        max_attainable_flops: dramRoof,
        active_ceiling_flops: activeCeiling,
        bottleneck,
        memory_level: memoryLevel,
        efficiency,
        exceeds_dram: exceedsDRAM,
        exceeds_peak: exceedsPeak,
        recommendations: recs
    };
}

// --- Engine Wrappers (Go WASM Single Source of Truth) ---
function analyzeWithEngine(hw, kernel) {
    if (wasmReady && typeof window.goAnalyzeKernel === 'function') {
        const parsed = JSON.parse(window.goAnalyzeKernel(JSON.stringify(hw), JSON.stringify(kernel)));
        if (!parsed.error) return parsed;
        console.error('WASM goAnalyzeKernel error:', parsed.error);
    }
    return fallbackAnalyzeKernel(hw, kernel);
}

function calculateRooflineWithEngine(hw, minOI, maxOI, numPoints = 120) {
    if (wasmReady && typeof window.goCalculateRoofline === 'function') {
        const parsed = JSON.parse(window.goCalculateRoofline(JSON.stringify(hw), minOI, maxOI, numPoints));
        if (!parsed.error) return parsed;
        console.error('WASM goCalculateRoofline error:', parsed.error);
    }
    return fallbackCalculateRoofline(hw, minOI, maxOI, numPoints);
}

function scalePresetForHardware(preset, hw) {
    const copy = { ...preset };
    if (copy.target_efficiency > 0 && copy.bytes > 0) {
        const oi = copy.flops / copy.bytes;
        const dramRoof = Math.min(hw.peak_flops, hw.memory_bw * oi);
        copy.actual_flops = dramRoof * copy.target_efficiency;
    }
    return copy;
}

// --- App Setup ---
function initializeApp() {
    populateHardwareSelect();
    populateKernelSelect();
    bindEventListeners();

    currentHardware = { ...hardwarePresets[0] };
    syncHardwareUI();

    // Load two representative starter kernels (one memory-bound, one compute-bound)
    if (kernelPresets.length > 0) addKernel(kernelPresets[0], true);
    if (kernelPresets.length > 5) addKernel(kernelPresets[5], true);

    drawChart();
}

function populateHardwareSelect() {
    const select = document.getElementById('hardware-preset');
    select.textContent = '';
    hardwarePresets.forEach((hw, idx) => {
        const opt = document.createElement('option');
        opt.value = String(idx);
        opt.textContent = hw.name;
        select.appendChild(opt);
    });
}

function populateKernelSelect() {
    const select = document.getElementById('kernel-preset');
    select.textContent = '';
    kernelPresets.forEach((k, idx) => {
        const opt = document.createElement('option');
        opt.value = String(idx);
        const oi = k.bytes > 0 ? (k.flops / k.bytes).toFixed(2) : '0';
        opt.textContent = `${k.name} (OI: ${oi})`;
        select.appendChild(opt);
    });
}

function syncHardwareUI() {
    const ridge = currentHardware.memory_bw > 0
        ? currentHardware.peak_flops / currentHardware.memory_bw
        : 0;

    document.getElementById('hw-peak').textContent = formatFLOPS(currentHardware.peak_flops);
    document.getElementById('hw-bw').textContent = formatBW(currentHardware.memory_bw);
    document.getElementById('hw-ridge').textContent = `${ridge.toFixed(1)} F/B`;

    // Populate custom fields so users can tweak the currently active preset
    document.getElementById('custom-name').value = currentHardware.name;
    document.getElementById('custom-peak').value = (currentHardware.peak_flops / 1e12).toFixed(2);
    document.getElementById('custom-bw').value = (currentHardware.memory_bw / 1e9).toFixed(1);
    document.getElementById('custom-l1').value = currentHardware.l1_bw ? (currentHardware.l1_bw / 1e12).toFixed(2) : '';
    document.getElementById('custom-l2').value = currentHardware.l2_bw ? (currentHardware.l2_bw / 1e12).toFixed(2) : '';
    document.getElementById('custom-l3').value = currentHardware.l3_bw ? (currentHardware.l3_bw / 1e12).toFixed(2) : '';
}

function showInlineError(id, msg) {
    const el = document.getElementById(id);
    if (!msg) {
        el.hidden = true;
        el.textContent = '';
    } else {
        el.hidden = false;
        el.textContent = msg;
    }
}

function bindEventListeners() {
    document.getElementById('hardware-preset').addEventListener('change', (e) => {
        const idx = parseInt(e.target.value, 10);
        if (!Number.isNaN(idx) && hardwarePresets[idx]) {
            currentHardware = { ...hardwarePresets[idx] };
            showInlineError('hw-error', '');
            syncHardwareUI();
            reanalyzeAllKernels();
        }
    });

    document.getElementById('apply-custom-hw').addEventListener('click', () => {
        const name = document.getElementById('custom-name').value.trim() || 'Custom Hardware';
        const peak = parseFloat(document.getElementById('custom-peak').value) * 1e12;
        const bw = parseFloat(document.getElementById('custom-bw').value) * 1e9;
        const l1 = (parseFloat(document.getElementById('custom-l1').value) || 0) * 1e12;
        const l2 = (parseFloat(document.getElementById('custom-l2').value) || 0) * 1e12;
        const l3 = (parseFloat(document.getElementById('custom-l3').value) || 0) * 1e12;

        if (!Number.isFinite(peak) || !Number.isFinite(bw) || peak <= 0 || bw <= 0) {
            showInlineError('hw-error', 'Peak FLOP/s and DRAM Bandwidth must be positive numbers.');
            return;
        }
        if (l1 < 0 || l2 < 0 || l3 < 0) {
            showInlineError('hw-error', 'Cache bandwidths cannot be negative.');
            return;
        }

        showInlineError('hw-error', '');
        currentHardware = {
            name,
            peak_flops: peak,
            memory_bw: bw,
            l1_bw: l1,
            l2_bw: l2,
            l3_bw: l3
        };
        syncHardwareUI();
        reanalyzeAllKernels();
    });

    document.getElementById('add-preset-kernel').addEventListener('click', () => {
        const idx = parseInt(document.getElementById('kernel-preset').value, 10);
        if (!Number.isNaN(idx) && kernelPresets[idx]) {
            addKernel(kernelPresets[idx], true);
        }
    });

    document.getElementById('add-custom-kernel').addEventListener('click', () => {
        const name = document.getElementById('kernel-name').value.trim() || `Custom Kernel #${nextKernelId}`;
        const flops = parseFloat(document.getElementById('kernel-flops').value) * 1e9;
        const bytes = parseFloat(document.getElementById('kernel-bytes').value) * 1e9;
        const actualRaw = document.getElementById('kernel-actual').value.trim();
        const actual = actualRaw === '' ? 0 : parseFloat(actualRaw) * 1e9;

        if (!Number.isFinite(flops) || !Number.isFinite(bytes) || flops <= 0 || bytes <= 0) {
            showInlineError('kernel-error', 'FLOPs and Memory Bytes must be positive numbers.');
            return;
        }
        if (!Number.isFinite(actual) || actual < 0) {
            showInlineError('kernel-error', 'Measured performance must be zero or positive.');
            return;
        }

        showInlineError('kernel-error', '');
        addKernel({ name, flops, bytes, actual_flops: actual, target_efficiency: 0 }, false);
    });

    document.getElementById('clear-kernels').addEventListener('click', () => {
        plottedKernels = [];
        selectedKernelId = null;
        renderKernelList();
        renderAnalysisPanel();
        drawChart();
    });

    document.getElementById('toggle-caches').addEventListener('change', (e) => {
        showCaches = e.target.checked;
        drawChart();
    });
    document.getElementById('toggle-grid').addEventListener('change', (e) => {
        showGrid = e.target.checked;
        drawChart();
    });
    document.getElementById('toggle-labels').addEventListener('change', (e) => {
        showLabels = e.target.checked;
        drawChart();
    });

    const canvas = document.getElementById('roofline-canvas');
    canvas.addEventListener('mousemove', handleCanvasHover);
    canvas.addEventListener('mouseleave', () => {
        document.getElementById('chart-tooltip').hidden = true;
        canvas.style.cursor = 'default';
    });
    canvas.addEventListener('click', handleCanvasClick);

    window.addEventListener('resize', () => {
        if (resizeRaf) cancelAnimationFrame(resizeRaf);
        resizeRaf = requestAnimationFrame(() => {
            drawChart();
            resizeRaf = null;
        });
    });
}

// --- Kernel Management ---
function addKernel(baseKernel, fromPreset) {
    const resolved = fromPreset ? scalePresetForHardware(baseKernel, currentHardware) : { ...baseKernel };
    const analysis = analyzeWithEngine(currentHardware, resolved);
    const id = nextKernelId++;
    const color = KERNEL_COLORS[(plottedKernels.length) % KERNEL_COLORS.length];

    plottedKernels.push({ id, baseKernel: { ...baseKernel }, kernel: resolved, analysis, color, fromPreset });
    selectedKernelId = id;

    renderKernelList();
    renderAnalysisPanel();
    drawChart();
}

function removeKernel(id) {
    plottedKernels = plottedKernels.filter(item => item.id !== id);
    if (selectedKernelId === id) {
        selectedKernelId = plottedKernels.length > 0 ? plottedKernels[plottedKernels.length - 1].id : null;
    }
    renderKernelList();
    renderAnalysisPanel();
    drawChart();
}

function reanalyzeAllKernels() {
    plottedKernels = plottedKernels.map(item => {
        const resolved = item.fromPreset
            ? scalePresetForHardware(item.baseKernel, currentHardware)
            : { ...item.kernel };
        return {
            ...item,
            kernel: resolved,
            analysis: analyzeWithEngine(currentHardware, resolved)
        };
    });
    renderKernelList();
    renderAnalysisPanel();
    drawChart();
}

// --- Safe DOM Rendering (No XSS via innerHTML) ---
function renderKernelList() {
    const list = document.getElementById('kernel-list');
    list.textContent = '';

    if (plottedKernels.length === 0) {
        const empty = document.createElement('p');
        empty.className = 'muted';
        empty.textContent = 'No kernels plotted yet.';
        list.appendChild(empty);
        return;
    }

    plottedKernels.forEach(item => {
        const row = document.createElement('div');
        row.className = `kernel-item${item.id === selectedKernelId ? ' selected' : ''}`;
        row.addEventListener('click', () => {
            selectedKernelId = item.id;
            renderKernelList();
            renderAnalysisPanel();
            drawChart();
        });

        const info = document.createElement('div');
        info.className = 'kernel-info';

        const dot = document.createElement('span');
        dot.className = 'kernel-dot';
        dot.style.background = item.color;

        const textWrap = document.createElement('div');
        textWrap.className = 'kernel-text';

        const nameEl = document.createElement('div');
        nameEl.className = 'kernel-name';
        nameEl.textContent = item.kernel.name;

        const metaEl = document.createElement('div');
        metaEl.className = 'kernel-meta';
        metaEl.textContent = `OI: ${item.analysis.operational_intensity.toFixed(2)} | ${item.analysis.bottleneck}`;

        textWrap.append(nameEl, metaEl);
        info.append(dot, textWrap);

        const removeBtn = document.createElement('button');
        removeBtn.type = 'button';
        removeBtn.className = 'kernel-remove';
        removeBtn.title = 'Remove kernel';
        removeBtn.textContent = '×';
        removeBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            removeKernel(item.id);
        });

        row.append(info, removeBtn);
        list.appendChild(row);
    });
}

function renderAnalysisPanel() {
    const emptyEl = document.getElementById('analysis-empty');
    const contentEl = document.getElementById('analysis-content');
    const selected = plottedKernels.find(k => k.id === selectedKernelId);

    if (!selected) {
        emptyEl.hidden = false;
        contentEl.hidden = true;
        return;
    }

    emptyEl.hidden = true;
    contentEl.hidden = false;

    const { kernel, analysis } = selected;
    document.getElementById('analysis-kernel-name').textContent = kernel.name;

    const badge = document.getElementById('analysis-bottleneck');
    badge.textContent = analysis.bottleneck;
    badge.className = 'bottleneck-badge ' + (
        analysis.exceeds_peak ? 'danger' :
        analysis.exceeds_dram ? 'cache' :
        analysis.bottleneck === 'Compute-Bound' ? 'compute' : 'memory'
    );

    document.getElementById('analysis-oi').textContent = `${analysis.operational_intensity.toFixed(2)} FLOPs/B`;
    document.getElementById('analysis-max-perf').textContent = formatFLOPS(analysis.max_attainable_flops);
    document.getElementById('analysis-actual-perf').textContent =
        kernel.actual_flops > 0 ? formatFLOPS(kernel.actual_flops) : 'Theoretical Ceiling';
    document.getElementById('analysis-memory-level').textContent = analysis.memory_level;

    const effText = document.getElementById('analysis-efficiency');
    const effBar = document.getElementById('efficiency-bar');

    if (kernel.actual_flops > 0) {
        effText.textContent = `${analysis.efficiency.toFixed(1)}% of ${analysis.memory_level} roof`;
        effBar.style.width = `${Math.min(100, Math.max(0, analysis.efficiency))}%`;
        effBar.style.background = analysis.exceeds_peak ? '#ef4444' :
            analysis.efficiency >= 80 ? '#22c55e' :
            analysis.efficiency >= 50 ? '#38bdf8' : '#f59e0b';
    } else {
        effText.textContent = '100% (Theoretical Ceiling)';
        effBar.style.width = '100%';
        effBar.style.background = '#38bdf8';
    }

    const recList = document.getElementById('analysis-recommendations');
    recList.textContent = '';
    (analysis.recommendations || []).forEach(rec => {
        const li = document.createElement('li');
        li.textContent = rec;
        recList.appendChild(li);
    });
}

// --- Dynamic Log–Log Axis Bounds ---
function computeAxisBounds() {
    let minOIExp = -2;  // 0.01
    let maxOIExp = 4;   // 10,000
    let minPerfExp = 9; // 1 GFLOP/s
    let maxPerfExp = 15; // 1 PFLOP/s

    if (currentHardware && currentHardware.peak_flops > 0 && currentHardware.memory_bw > 0) {
        const ridge = currentHardware.peak_flops / currentHardware.memory_bw;
        minOIExp = Math.min(minOIExp, Math.floor(Math.log10(ridge)) - 2);
        maxOIExp = Math.max(maxOIExp, Math.ceil(Math.log10(ridge)) + 2);
        maxPerfExp = Math.max(maxPerfExp, Math.ceil(Math.log10(currentHardware.peak_flops)) + 1);
        minPerfExp = Math.min(minPerfExp, Math.floor(Math.log10(currentHardware.memory_bw * Math.pow(10, minOIExp))));
    }

    plottedKernels.forEach(({ kernel, analysis }) => {
        const oi = analysis.operational_intensity;
        const perf = kernel.actual_flops > 0 ? kernel.actual_flops : analysis.max_attainable_flops;
        if (oi > 0) {
            minOIExp = Math.min(minOIExp, Math.floor(Math.log10(oi)) - 1);
            maxOIExp = Math.max(maxOIExp, Math.ceil(Math.log10(oi)) + 1);
        }
        if (perf > 0) {
            minPerfExp = Math.min(minPerfExp, Math.floor(Math.log10(perf)) - 1);
            maxPerfExp = Math.max(maxPerfExp, Math.ceil(Math.log10(perf)) + 1);
        }
    });

    return {
        minOIExp,
        maxOIExp,
        minPerfExp,
        maxPerfExp,
        minOI: Math.pow(10, minOIExp),
        maxOI: Math.pow(10, maxOIExp),
        minPerf: Math.pow(10, minPerfExp),
        maxPerf: Math.pow(10, maxPerfExp)
    };
}

// --- Canvas Roofline Renderer ---
function drawChart() {
    if (!currentHardware) return;

    const canvas = document.getElementById('roofline-canvas');
    const container = canvas.parentElement;
    const style = getComputedStyle(container);
    const padH = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
    const width = Math.max(260, container.clientWidth - padH);
    const height = Math.max(360, Math.min(540, Math.round(width * 0.54)));

    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;

    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const pad = { top: 28, right: 28, bottom: 52, left: 74 };
    const plotW = width - pad.left - pad.right;
    const plotH = height - pad.top - pad.bottom;

    const bounds = computeAxisBounds();
    const toX = (oi) => pad.left + ((Math.log10(oi) - bounds.minOIExp) / (bounds.maxOIExp - bounds.minOIExp)) * plotW;
    const toY = (p) => pad.top + (1 - (Math.log10(p) - bounds.minPerfExp) / (bounds.maxPerfExp - bounds.minPerfExp)) * plotH;

    // Clear background
    ctx.fillStyle = '#fffdf5';
    ctx.fillRect(0, 0, width, height);

    // Grid & Axis Ticks
    ctx.font = '11px "JetBrains Mono", monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    for (let e = bounds.minOIExp; e <= bounds.maxOIExp; e++) {
        const x = toX(Math.pow(10, e));
        if (showGrid) {
            ctx.strokeStyle = 'rgba(17, 17, 17, 0.12)';
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.moveTo(x, pad.top);
            ctx.lineTo(x, pad.top + plotH);
            ctx.stroke();
        }
        ctx.fillStyle = '#333333';
        ctx.fillText(formatOIExp(e), x, pad.top + plotH + 8);
    }

    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    for (let e = bounds.minPerfExp; e <= bounds.maxPerfExp; e++) {
        const y = toY(Math.pow(10, e));
        if (showGrid) {
            ctx.strokeStyle = 'rgba(17, 17, 17, 0.12)';
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.moveTo(pad.left, y);
            ctx.lineTo(pad.left + plotW, y);
            ctx.stroke();
        }
        ctx.fillStyle = '#333333';
        ctx.fillText(formatPerfExp(e), pad.left - 8, y);
    }

    // Plot Area Border
    ctx.strokeStyle = '#111111';
    ctx.lineWidth = 1.5;
    ctx.strokeRect(pad.left, pad.top, plotW, plotH);

    // Axis Titles
    ctx.fillStyle = '#111111';
    ctx.font = '600 12px Inter, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'bottom';
    ctx.fillText('Operational Intensity (FLOPs / Byte)', pad.left + plotW / 2, height - 6);

    ctx.save();
    ctx.translate(16, pad.top + plotH / 2);
    ctx.rotate(-Math.PI / 2);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.fillText('Attainable Performance (FLOP/s)', 0, 0);
    ctx.restore();

    // Fetch exact curves from Go WASM (or fallback)
    const roofline = calculateRooflineWithEngine(currentHardware, bounds.minOI, bounds.maxOI, 120);

    // Clip all rooflines and markers strictly to the plot area
    ctx.save();
    ctx.beginPath();
    ctx.rect(pad.left, pad.top, plotW, plotH);
    ctx.clip();

    // Cache Roofs
    if (showCaches && Array.isArray(roofline.cache_roofs)) {
        const cacheColors = { 'L1 Cache': '#a855f7', 'L2 Cache': '#315bff', 'L3 Cache': '#00a878' };
        roofline.cache_roofs.forEach(roof => {
            if (!roof.points || roof.points.length < 2) return;
            const color = cacheColors[roof.name] || '#555555';
            ctx.strokeStyle = color;
            ctx.lineWidth = 1.5;
            ctx.setLineDash([6, 4]);
            ctx.beginPath();
            roof.points.forEach((pt, idx) => {
                const x = toX(pt.oi);
                const y = toY(pt.performance);
                if (idx === 0) ctx.moveTo(x, y);
                else ctx.lineTo(x, y);
            });
            ctx.stroke();
            ctx.setLineDash([]);

            if (showLabels && roof.ridge_point > 0) {
                const lx = Math.max(pad.left + 8, Math.min(pad.left + plotW - 110, toX(roof.ridge_point * 0.6)));
                const ly = Math.max(pad.top + 14, toY(Math.min(currentHardware.peak_flops, roof.bandwidth * roof.ridge_point * 0.6)) - 8);
                ctx.fillStyle = color;
                ctx.font = '10px "JetBrains Mono", monospace';
                ctx.textAlign = 'left';
                ctx.fillText(`${roof.name} (${formatBW(roof.bandwidth)})`, lx, ly);
            }
        });
    }

    // Main DRAM + Compute Roofline
    if (roofline.main_curve && roofline.main_curve.length >= 2) {
        ctx.strokeStyle = '#315bff';
        ctx.lineWidth = 3;
        ctx.beginPath();
        roofline.main_curve.forEach((pt, idx) => {
            const x = toX(pt.oi);
            const y = toY(pt.performance);
            if (idx === 0) ctx.moveTo(x, y);
            else ctx.lineTo(x, y);
        });
        ctx.stroke();
    }

    // Ridge Point Marker
    if (roofline.ridge_point > 0) {
        const rx = toX(roofline.ridge_point);
        const ry = toY(currentHardware.peak_flops);
        ctx.strokeStyle = 'rgba(17, 17, 17, 0.45)';
        ctx.lineWidth = 1;
        ctx.setLineDash([4, 4]);
        ctx.beginPath();
        ctx.moveTo(rx, ry);
        ctx.lineTo(rx, pad.top + plotH);
        ctx.stroke();
        ctx.setLineDash([]);

        ctx.fillStyle = '#ffd52f';
        ctx.beginPath();
        ctx.arc(rx, ry, 4.5, 0, Math.PI * 2);
        ctx.fill();

        if (showLabels) {
            ctx.fillStyle = '#111111';
            ctx.font = '600 11px "JetBrains Mono", monospace';
            ctx.textAlign = 'left';
            ctx.fillText(`Peak: ${formatFLOPS(currentHardware.peak_flops)}`, rx + 8, ry - 10);
            ctx.fillStyle = '#333333';
            ctx.fillText(`Ridge: ${roofline.ridge_point.toFixed(1)} F/B`, rx + 8, ry + 12);
        }
    }

    // Kernel Points
    renderedPoints = [];
    plottedKernels.forEach(item => {
        const { id, kernel, analysis, color } = item;
        const oi = analysis.operational_intensity;
        const perf = kernel.actual_flops > 0 ? kernel.actual_flops : analysis.max_attainable_flops;
        if (oi <= 0 || perf <= 0) return;

        const x = toX(oi);
        const y = toY(perf);
        const roofY = toY(analysis.active_ceiling_flops || analysis.max_attainable_flops);

        // Headroom dashed connector to ceiling
        if (kernel.actual_flops > 0 && kernel.actual_flops < analysis.active_ceiling_flops) {
            ctx.strokeStyle = color;
            ctx.globalAlpha = 0.45;
            ctx.setLineDash([3, 3]);
            ctx.lineWidth = 1.5;
            ctx.beginPath();
            ctx.moveTo(x, y);
            ctx.lineTo(x, roofY);
            ctx.stroke();
            ctx.setLineDash([]);
            ctx.globalAlpha = 1;
        }

        const isSelected = id === selectedKernelId;
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.arc(x, y, isSelected ? 7.5 : 5.5, 0, Math.PI * 2);
        ctx.fill();

        ctx.strokeStyle = analysis.exceeds_peak ? '#ff4f70' : '#111111';
        ctx.lineWidth = isSelected ? 2.5 : 1.5;
        ctx.stroke();

        if (showLabels) {
            ctx.fillStyle = '#111111';
            ctx.font = isSelected ? '700 11px Inter, sans-serif' : '11px Inter, sans-serif';
            ctx.textAlign = x > pad.left + plotW - 130 ? 'right' : 'left';
            const offset = x > pad.left + plotW - 130 ? -10 : 10;
            ctx.fillText(kernel.name, x + offset, y - 6);
        }

        renderedPoints.push({ id, x, y, kernel, analysis });
    });

    ctx.restore();
}

function findHitPoint(event) {
    const canvas = document.getElementById('roofline-canvas');
    const rect = canvas.getBoundingClientRect();
    const mx = event.clientX - rect.left;
    const my = event.clientY - rect.top;

    let closest = null;
    let bestDist = 14;
    for (const pt of renderedPoints) {
        const d = Math.hypot(pt.x - mx, pt.y - my);
        if (d < bestDist) {
            bestDist = d;
            closest = pt;
        }
    }
    return { hit: closest, mx, my };
}

function handleCanvasHover(event) {
    const canvas = document.getElementById('roofline-canvas');
    const tooltip = document.getElementById('chart-tooltip');
    const { hit, mx, my } = findHitPoint(event);

    if (!hit) {
        tooltip.hidden = true;
        canvas.style.cursor = 'default';
        return;
    }

    canvas.style.cursor = 'pointer';
    tooltip.textContent = '';

    const title = document.createElement('strong');
    title.textContent = hit.kernel.name;
    tooltip.appendChild(title);

    const lines = [
        `OI: ${hit.analysis.operational_intensity.toFixed(2)} FLOPs/Byte`,
        `DRAM Roof: ${formatFLOPS(hit.analysis.max_attainable_flops)}`,
        `Achieved: ${hit.kernel.actual_flops > 0 ? formatFLOPS(hit.kernel.actual_flops) : 'Theoretical'}`,
        `Status: ${hit.analysis.bottleneck}`
    ];
    lines.forEach(line => {
        const div = document.createElement('div');
        div.textContent = line;
        tooltip.appendChild(div);
    });

    tooltip.hidden = false;
    const container = canvas.parentElement;
    const left = Math.min(container.clientWidth - tooltip.offsetWidth - 12, Math.max(12, mx + 14));
    const top = Math.max(12, my - tooltip.offsetHeight - 10);
    tooltip.style.left = `${left}px`;
    tooltip.style.top = `${top}px`;
}

function handleCanvasClick(event) {
    const { hit } = findHitPoint(event);
    if (hit) {
        selectedKernelId = hit.id;
        renderKernelList();
        renderAnalysisPanel();
        drawChart();
    }
}

// --- Formatters ---
function formatFLOPS(f) {
    if (f >= 1e15) return `${(f / 1e15).toFixed(2)} PFLOP/s`;
    if (f >= 1e12) return `${(f / 1e12).toFixed(2)} TFLOP/s`;
    if (f >= 1e9) return `${(f / 1e9).toFixed(2)} GFLOP/s`;
    if (f >= 1e6) return `${(f / 1e6).toFixed(2)} MFLOP/s`;
    return `${f.toFixed(1)} FLOP/s`;
}

function formatBW(b) {
    if (b >= 1e12) return `${(b / 1e12).toFixed(2)} TB/s`;
    if (b >= 1e9) return `${(b / 1e9).toFixed(0)} GB/s`;
    return `${b.toFixed(0)} B/s`;
}

function formatOIExp(e) {
    if (e < 0) return Math.pow(10, e).toFixed(Math.abs(e));
    if (e >= 3) return `10^${e}`;
    return String(Math.pow(10, e));
}

function formatPerfExp(e) {
    if (e >= 15) return `${Math.pow(10, e - 15)} PF/s`;
    if (e >= 12) return `${Math.pow(10, e - 12)} TF/s`;
    if (e >= 9) return `${Math.pow(10, e - 9)} GF/s`;
    if (e >= 6) return `${Math.pow(10, e - 6)} MF/s`;
    return `10^${e}`;
}

window.addEventListener('DOMContentLoaded', initWasm);
