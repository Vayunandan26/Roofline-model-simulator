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
let renderedRoofs = [];
let selectedCacheRoofName = null;
const customizationBaselines = {};

function captureCustomizationBaseline(key, parameterIds, nameId) {
    customizationBaselines[key] = {
        name: document.getElementById(nameId).value,
        values: Object.fromEntries(parameterIds.map(id => {
            const value = document.getElementById(id).value.trim();
            return [id, value === '' ? 0 : Number(value)];
        }))
    };
}

function restoreNameWhenParametersMatch(key, parameterIds, nameId) {
    const baseline = customizationBaselines[key];
    if (!baseline) return;

    const matchesBaseline = parameterIds.every(id => {
        const value = document.getElementById(id).value.trim();
        const numericValue = value === '' ? 0 : Number(value);
        return Number.isFinite(numericValue) && numericValue === baseline.values[id];
    });
    document.getElementById(nameId).value = matchesBaseline ? baseline.name : '';
}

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
    if (typeof Go !== 'function') {
        console.warn('wasm_exec.js not loaded; using JS fallback mode.');
        loadFallbackData();
        return;
    }

    // Try web-local path first (GitHub Pages / web root), then repo-root output path
    const candidatePaths = ['../roofline.wasm', '../../output/wasm/roofline.wasm'];

    for (const path of candidatePaths) {
        try {
            const go = new Go();
            const result = await instantiateWasmFromUrl(path, go);
            go.run(result.instance);

            if (typeof window.goGetHardwarePresets !== 'function') {
                throw new Error('WASM loaded, but exported Go functions were not registered.');
            }

            wasmReady = true;
            hardwarePresets = JSON.parse(window.goGetHardwarePresets());
            kernelPresets = JSON.parse(window.goGetKernelPresets());
            initializeApp();
            return;
        } catch (err) {
            console.warn(`Failed loading WASM from ${path}:`, err.message);
        }
    }

    loadFallbackData();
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
        exceeds_peak: exceedsPeak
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
    syncKernelUI();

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
    captureCustomizationBaseline('hardware', ['custom-peak', 'custom-bw', 'custom-l1', 'custom-l2', 'custom-l3'], 'custom-name');
}

function syncKernelUI() {
    const presetIndex = parseInt(document.getElementById('kernel-preset').value, 10);
    const preset = kernelPresets[presetIndex];
    if (!preset) return;

    const kernel = scalePresetForHardware(preset, currentHardware);
    document.getElementById('kernel-name').value = kernel.name;
    document.getElementById('kernel-flops').value = (kernel.flops / 1e9).toString();
    document.getElementById('kernel-bytes').value = (kernel.bytes / 1e9).toString();
    document.getElementById('kernel-actual').value = kernel.actual_flops > 0
        ? (kernel.actual_flops / 1e9).toString()
        : '';
    captureCustomizationBaseline('kernel', ['kernel-flops', 'kernel-bytes', 'kernel-actual'], 'kernel-name');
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
    const updateNameWhenParametersChange = (key, parameterIds, nameId) => {
        parameterIds.forEach(id => {
            const input = document.getElementById(id);
            const updateName = () => restoreNameWhenParametersMatch(key, parameterIds, nameId);
            input.addEventListener('input', updateName);
            input.addEventListener('change', updateName);
        });
    };
    updateNameWhenParametersChange('hardware',
        ['custom-peak', 'custom-bw', 'custom-l1', 'custom-l2', 'custom-l3'],
        'custom-name'
    );
    updateNameWhenParametersChange('kernel',
        ['kernel-flops', 'kernel-bytes', 'kernel-actual'],
        'kernel-name'
    );

    document.getElementById('hardware-preset').addEventListener('change', (e) => {
        const idx = parseInt(e.target.value, 10);
        if (!Number.isNaN(idx) && hardwarePresets[idx]) {
            currentHardware = { ...hardwarePresets[idx] };
            hideCacheDetail();
            showInlineError('hw-error', '');
            syncHardwareUI();
            reanalyzeAllKernels();
        }
    });

    document.getElementById('apply-custom-hw').addEventListener('click', () => {
        const name = document.getElementById('custom-name').value.trim();
        const peak = parseFloat(document.getElementById('custom-peak').value) * 1e12;
        const bw = parseFloat(document.getElementById('custom-bw').value) * 1e9;
        const l1 = (parseFloat(document.getElementById('custom-l1').value) || 0) * 1e12;
        const l2 = (parseFloat(document.getElementById('custom-l2').value) || 0) * 1e12;
        const l3 = (parseFloat(document.getElementById('custom-l3').value) || 0) * 1e12;

        if (!name) {
            showInlineError('hw-error', 'Enter a name for this hardware configuration.');
            document.getElementById('custom-name').focus();
            return;
        }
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
        hideCacheDetail();
        syncHardwareUI();
        reanalyzeAllKernels();
    });

    document.getElementById('kernel-preset').addEventListener('change', syncKernelUI);

    document.getElementById('custom-kernel-section').addEventListener('toggle', (e) => {
        if (e.currentTarget.open) syncKernelUI();
    });

    document.getElementById('add-preset-kernel').addEventListener('click', () => {
        const idx = parseInt(document.getElementById('kernel-preset').value, 10);
        if (!Number.isNaN(idx) && kernelPresets[idx]) {
            addKernel(kernelPresets[idx], true);
        }
    });

    document.getElementById('add-custom-kernel').addEventListener('click', () => {
        const name = document.getElementById('kernel-name').value.trim();
        const flops = parseFloat(document.getElementById('kernel-flops').value) * 1e9;
        const bytes = parseFloat(document.getElementById('kernel-bytes').value) * 1e9;
        const actualRaw = document.getElementById('kernel-actual').value.trim();
        const actual = actualRaw === '' ? 0 : parseFloat(actualRaw) * 1e9;

        if (!name) {
            showInlineError('kernel-error', 'Enter a name for this kernel.');
            document.getElementById('kernel-name').focus();
            return;
        }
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
        if (!showCaches) hideCacheDetail();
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
    const assumptionEl = document.getElementById('analysis-assumption');
    const performanceLabel = document.getElementById('analysis-perf-label');
    performanceLabel.textContent = selected.fromPreset
        ? 'Modeled Performance'
        : kernel.actual_flops > 0 ? 'Measured Performance' : 'Theoretical Performance';
    if (selected.fromPreset && kernel.target_efficiency > 0) {
        assumptionEl.hidden = false;
        assumptionEl.textContent = `Illustrative preset: ${Math.round(kernel.target_efficiency * 100)}% of this hardware’s DRAM roof. This is a model assumption, not a chip benchmark; the reported efficiency is relative to the active roof shown above.`;
    } else {
        assumptionEl.hidden = true;
        assumptionEl.textContent = '';
    }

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
        const qualifier = selected.fromPreset ? 'modeled · ' : '';
        effText.textContent = `${qualifier}${analysis.efficiency.toFixed(1)}% of ${analysis.memory_level} roof`;
        effBar.style.width = `${Math.min(100, Math.max(0, analysis.efficiency))}%`;
        effBar.style.background = analysis.exceeds_peak ? '#ef4444' :
            analysis.efficiency >= 80 ? '#22c55e' :
            analysis.efficiency >= 50 ? '#38bdf8' : '#f59e0b';
    } else {
        effText.textContent = '100% (Theoretical Ceiling)';
        effBar.style.width = '100%';
        effBar.style.background = '#38bdf8';
    }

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
    const width = Math.max(1, container.clientWidth - padH);
    const compact = width < 480;
    const height = Math.max(compact ? 280 : 360, Math.min(540, Math.round(width * (compact ? 0.92 : 0.54))));

    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;

    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const focusMode = Boolean(selectedCacheRoofName && showCaches);

    const pad = compact
        ? { top: 20, right: 12, bottom: 46, left: Math.min(78, Math.max(62, width * 0.25)) }
        : { top: 28, right: 28, bottom: 52, left: 112 };
    const tickFontSize = compact ? 9 : 11;
    const labelFontSize = compact ? 9 : 11;
    const plotW = width - pad.left - pad.right;
    const plotH = height - pad.top - pad.bottom;

    const labelBounds = {
        left: pad.left + 4,
        right: pad.left + plotW - 4,
        top: pad.top + 4,
        bottom: pad.top + plotH - 4
    };
    const occupiedLabels = [];
    const drawLabel = (text, x, y, color, font, align = 'left') => {
        ctx.font = font;
        const textWidth = ctx.measureText(text).width;
        const textHeight = 14;
        const candidates = [
            [0, 0, align], [0, -18, align], [0, 18, align],
            [0, -36, align], [0, 36, align],
            [textWidth + 10, 0, 'left'], [-textWidth - 10, 0, 'right'],
            [textWidth / 2 + 8, -18, 'left'], [-textWidth / 2 - 8, -18, 'right']
        ];

        for (const [dx, dy, candidateAlign] of candidates) {
            const candidateX = x + dx;
            const candidateY = y + dy;
            const left = candidateAlign === 'right' ? candidateX - textWidth
                : candidateAlign === 'center' ? candidateX - textWidth / 2
                    : candidateX;
            const rect = {
                left,
                right: left + textWidth,
                top: candidateY - textHeight / 2,
                bottom: candidateY + textHeight / 2
            };
            if (rect.left < labelBounds.left || rect.right > labelBounds.right ||
                rect.top < labelBounds.top || rect.bottom > labelBounds.bottom) continue;
            const overlaps = occupiedLabels.some(other =>
                rect.left < other.right + 4 && rect.right + 4 > other.left &&
                rect.top < other.bottom + 3 && rect.bottom + 3 > other.top
            );
            if (overlaps) continue;

            ctx.fillStyle = color;
            ctx.font = font;
            ctx.textAlign = candidateAlign;
            ctx.textBaseline = 'middle';
            ctx.fillText(text, candidateX, candidateY);
            occupiedLabels.push(rect);
            return true;
        }
        return false;
    };

    const bounds = computeAxisBounds();
    const toX = (oi) => pad.left + ((Math.log10(oi) - bounds.minOIExp) / (bounds.maxOIExp - bounds.minOIExp)) * plotW;
    const toY = (p) => pad.top + (1 - (Math.log10(p) - bounds.minPerfExp) / (bounds.maxPerfExp - bounds.minPerfExp)) * plotH;

    // Clear background
    ctx.fillStyle = '#fffdf5';
    ctx.fillRect(0, 0, width, height);
    ctx.globalAlpha = focusMode ? 0.2 : 1;

    // Grid & Axis Ticks
    ctx.font = `${tickFontSize}px "JetBrains Mono", monospace`;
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
    ctx.font = `600 ${compact ? 10 : 12}px Inter, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'bottom';
    ctx.fillText('Operational Intensity (FLOPs / Byte)', pad.left + plotW / 2, height - 6);

    ctx.save();
    ctx.translate(20, pad.top + plotH / 2);
    ctx.rotate(-Math.PI / 2);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.fillText('Attainable Performance (FLOP/s)', 0, 0);
    ctx.restore();
    ctx.globalAlpha = 1;

    // Fetch exact curves from Go WASM (or fallback)
    const roofline = calculateRooflineWithEngine(currentHardware, bounds.minOI, bounds.maxOI, 120);
    renderedRoofs = [];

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
            ctx.globalAlpha = focusMode && roof.name !== selectedCacheRoofName ? 0.12 : 1;
            const screenPoints = roof.points.map(pt => ({ x: toX(pt.oi), y: toY(pt.performance) }));
            renderedRoofs.push({
                name: roof.name,
                bandwidth: roof.bandwidth,
                ridgePoint: roof.ridge_point,
                color,
                points: screenPoints
            });
            ctx.strokeStyle = color;
            ctx.lineWidth = 1.5;
            ctx.setLineDash([6, 4]);
            ctx.beginPath();
            screenPoints.forEach(({ x, y }, idx) => {
                if (idx === 0) ctx.moveTo(x, y);
                else ctx.lineTo(x, y);
            });
            ctx.stroke();
            ctx.setLineDash([]);

            if (showLabels && !focusMode && roof.ridge_point > 0 && (roof.name === 'L1 Cache' || roof.name === 'L2 Cache')) {
                const labelOI = roof.ridge_point * 0.6;
                const lx = toX(labelOI);
                const ly = toY(Math.min(currentHardware.peak_flops, roof.bandwidth * labelOI)) - 8;
                drawLabel(roof.name === 'L1 Cache' ? 'L1' : 'L2', lx, ly, color, `600 ${labelFontSize}px "JetBrains Mono", monospace`);
            }
        });
        ctx.globalAlpha = 1;
    }

    // Main DRAM + Compute Roofline
    if (roofline.main_curve && roofline.main_curve.length >= 2) {
        ctx.globalAlpha = focusMode ? 0.12 : 1;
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
        ctx.globalAlpha = 1;
    }

    // Ridge Point Marker
    if (roofline.ridge_point > 0) {
        ctx.globalAlpha = focusMode ? 0.2 : 1;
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
            drawLabel(`Peak: ${formatFLOPS(currentHardware.peak_flops)}`, rx + 8, ry - 10, '#111111', `600 ${labelFontSize}px "JetBrains Mono", monospace`);
            drawLabel(`Ridge: ${roofline.ridge_point.toFixed(1)} F/B`, rx + 8, ry + 12, '#333333', `600 ${labelFontSize}px "JetBrains Mono", monospace`);
        }
        ctx.globalAlpha = 1;
    }

    // Kernel Points
    renderedPoints = [];
    ctx.globalAlpha = focusMode ? 0.14 : 1;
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

        renderedPoints.push({ id, x, y, kernel, analysis });
    });
    ctx.globalAlpha = 1;

    if (focusMode) {
        const selectedRoof = renderedRoofs.find(roof => roof.name === selectedCacheRoofName);
        if (!selectedRoof) hideCacheDetail();
    }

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

function distanceToSegment(x, y, a, b) {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const lengthSquared = dx * dx + dy * dy;
    const t = lengthSquared === 0
        ? 0
        : Math.max(0, Math.min(1, ((x - a.x) * dx + (y - a.y) * dy) / lengthSquared));
    return Math.hypot(x - (a.x + t * dx), y - (a.y + t * dy));
}

function findHitRoof(mx, my) {
    let closest = null;
    let bestDistance = 9;
    for (const roof of renderedRoofs) {
        for (let i = 1; i < roof.points.length; i++) {
            const distance = distanceToSegment(mx, my, roof.points[i - 1], roof.points[i]);
            if (distance < bestDistance) {
                bestDistance = distance;
                closest = roof;
            }
        }
    }
    return closest;
}

function showChartTooltip(title, lines, mx, my) {
    const canvas = document.getElementById('roofline-canvas');
    const tooltip = document.getElementById('chart-tooltip');
    tooltip.textContent = '';

    const titleEl = document.createElement('strong');
    titleEl.textContent = title;
    tooltip.appendChild(titleEl);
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

function showCacheDetail(roof, mx, my) {
    const canvas = document.getElementById('roofline-canvas');
    const container = canvas.parentElement;
    const detail = document.getElementById('chart-roof-detail');
    selectedCacheRoofName = roof.name;
    detail.textContent = `${roof.name} · ${formatBW(roof.bandwidth)} · Ridge ${roof.ridgePoint.toFixed(1)} FLOPs/Byte`;
    detail.hidden = false;
    detail.style.left = `${Math.max(8, Math.min(container.clientWidth - detail.offsetWidth - 8, canvas.offsetLeft + mx + 12))}px`;
    detail.style.top = `${Math.max(8, Math.min(container.clientHeight - detail.offsetHeight - 8, canvas.offsetTop + my + 12))}px`;
}

function hideCacheDetail() {
    selectedCacheRoofName = null;
    const detail = document.getElementById('chart-roof-detail');
    if (detail) detail.hidden = true;
}

function handleCanvasHover(event) {
    const canvas = document.getElementById('roofline-canvas');
    const tooltip = document.getElementById('chart-tooltip');
    const { hit, mx, my } = findHitPoint(event);

    if (hit) {
        canvas.style.cursor = 'pointer';
        showChartTooltip(hit.kernel.name, [
            `OI: ${hit.analysis.operational_intensity.toFixed(2)} FLOPs/Byte`,
            `DRAM Roof: ${formatFLOPS(hit.analysis.max_attainable_flops)}`,
            `Achieved: ${hit.kernel.actual_flops > 0 ? formatFLOPS(hit.kernel.actual_flops) : 'Theoretical'}`,
            `Status: ${hit.analysis.bottleneck}`
        ], mx, my);
        return;
    }

    const roofHit = findHitRoof(mx, my);
    if (roofHit) {
        canvas.style.cursor = 'pointer';
        tooltip.hidden = true;
        return;
    }

    if (!hit) {
        tooltip.hidden = true;
        canvas.style.cursor = 'default';
        return;
    }
}

function handleCanvasClick(event) {
    const { hit, mx, my } = findHitPoint(event);
    if (hit) {
        hideCacheDetail();
        selectedKernelId = hit.id;
        renderKernelList();
        renderAnalysisPanel();
        drawChart();
        return;
    }

    const roofHit = findHitRoof(mx, my);
    if (roofHit) {
        document.getElementById('chart-tooltip').hidden = true;
        if (selectedCacheRoofName === roofHit.name) {
            hideCacheDetail();
        } else {
            showCacheDetail(roofHit, mx, my);
        }
        drawChart();
    } else {
        hideCacheDetail();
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
