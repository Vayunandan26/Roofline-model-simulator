package main

import (
	"fmt"
	"math"
	"sort"
)

// Hardware represents the performance ceilings of a target processor (FP32 by default).
type Hardware struct {
	Name      string  `json:"name"`
	PeakFLOPS float64 `json:"peak_flops"` // Peak Compute Performance (FLOP/s)
	MemoryBW  float64 `json:"memory_bw"`  // Peak DRAM/HBM Bandwidth (Bytes/s)
	L1CacheBW float64 `json:"l1_bw"`      // L1 Cache Bandwidth (Bytes/s)
	L2CacheBW float64 `json:"l2_bw"`      // L2 Cache Bandwidth (Bytes/s)
	L3CacheBW float64 `json:"l3_bw"`      // L3 Cache Bandwidth (Bytes/s)
}

// Kernel represents a compute workload to analyze against a Hardware target.
type Kernel struct {
	Name             string  `json:"name"`
	FLOPs            float64 `json:"flops"`                       // Total floating-point operations
	Bytes            float64 `json:"bytes"`                       // Total bytes transferred
	ActualFLOPS      float64 `json:"actual_flops"`                // Measured performance (FLOP/s); 0 = theoretical
	TargetEfficiency float64 `json:"target_efficiency,omitempty"` // Optional preset scaling factor (0..1)
}

// RooflinePoint represents a single (Operational Intensity, Performance) coordinate.
type RooflinePoint struct {
	OI          float64 `json:"oi"`
	Performance float64 `json:"performance"`
}

// CacheRoof represents a cache-level memory roof curve.
type CacheRoof struct {
	Name       string          `json:"name"`
	Bandwidth  float64         `json:"bandwidth"`
	RidgePoint float64         `json:"ridge_point"`
	Points     []RooflinePoint `json:"points"`
}

// RooflineData bundles the main DRAM/Compute roofline and optional cache roofs.
type RooflineData struct {
	RidgePoint float64         `json:"ridge_point"`
	MainCurve  []RooflinePoint `json:"main_curve"`
	CacheRoofs []CacheRoof     `json:"cache_roofs"`
}

// AnalysisResult holds the complete Roofline analysis of a Kernel on a Hardware target.
type AnalysisResult struct {
	Kernel               Kernel   `json:"kernel"`
	Hardware             Hardware `json:"hardware"`
	OperationalIntensity float64  `json:"operational_intensity"`
	RidgePoint           float64  `json:"ridge_point"`
	MaxAttainableFLOPS   float64  `json:"max_attainable_flops"` // DRAM + Compute ceiling
	ActiveCeilingFLOPS   float64  `json:"active_ceiling_flops"` // Applicable ceiling (DRAM or Cache)
	Bottleneck           string   `json:"bottleneck"`
	MemoryLevel          string   `json:"memory_level"`
	Efficiency           float64  `json:"efficiency"`   // % of active ceiling
	ExceedsDRAM          bool     `json:"exceeds_dram"` // True if actual performance > DRAM roof
	ExceedsPeak          bool     `json:"exceeds_peak"` // True if actual performance > hardware PeakFLOPS
	Recommendations      []string `json:"recommendations"`
}

// RidgePoint returns the DRAM ridge point (PeakFLOPS / MemoryBW) in FLOPs/Byte.
func (h Hardware) RidgePoint() float64 {
	if h.MemoryBW <= 0 || h.PeakFLOPS <= 0 {
		return 0
	}
	return h.PeakFLOPS / h.MemoryBW
}

// AttainableWithBW returns min(PeakFLOPS, bw * oi) for any given bandwidth ceiling.
func (h Hardware) AttainableWithBW(oi, bw float64) float64 {
	if oi <= 0 || bw <= 0 || h.PeakFLOPS <= 0 {
		return 0
	}
	memPerf := bw * oi
	if memPerf < h.PeakFLOPS {
		return memPerf
	}
	return h.PeakFLOPS
}

// MaxAttainablePerformance returns the classic DRAM Roofline ceiling for an operational intensity.
func (h Hardware) MaxAttainablePerformance(oi float64) float64 {
	return h.AttainableWithBW(oi, h.MemoryBW)
}

// OperationalIntensity returns FLOPs / Bytes.
func (k Kernel) OperationalIntensity() float64 {
	if k.Bytes <= 0 || k.FLOPs <= 0 {
		return 0
	}
	return k.FLOPs / k.Bytes
}

// WithScaledPerformance returns a copy of the kernel whose ActualFLOPS is scaled
// to the target hardware if TargetEfficiency is set and ActualFLOPS is not pinned.
func (k Kernel) WithScaledPerformance(hw Hardware) Kernel {
	out := k
	if out.TargetEfficiency > 0 {
		oi := out.OperationalIntensity()
		dramRoof := hw.MaxAttainablePerformance(oi)
		if dramRoof > 0 {
			out.ActualFLOPS = dramRoof * out.TargetEfficiency
		}
	}
	return out
}

// buildLogOISamples generates log-spaced OI points in [minOI, maxOI] and inserts
// the exact ridge point so the Roofline knee is sharp.
func buildLogOISamples(minOI, maxOI, ridge float64, numPoints int) []float64 {
	if minOI <= 0 || maxOI <= minOI || numPoints < 2 {
		return nil
	}

	logMin := math.Log10(minOI)
	logMax := math.Log10(maxOI)
	step := (logMax - logMin) / float64(numPoints-1)

	ois := make([]float64, 0, numPoints+1)
	for i := 0; i < numPoints; i++ {
		ois = append(ois, math.Pow(10, logMin+float64(i)*step))
	}

	if ridge > minOI && ridge < maxOI {
		ois = append(ois, ridge)
		sort.Float64s(ois)
	}

	return ois
}

// GenerateRooflineCurve computes the main DRAM + Compute Roofline curve.
func GenerateRooflineCurve(hw Hardware, minOI, maxOI float64, numPoints int) []RooflinePoint {
	if hw.PeakFLOPS <= 0 || hw.MemoryBW <= 0 {
		return nil
	}
	ois := buildLogOISamples(minOI, maxOI, hw.RidgePoint(), numPoints)
	points := make([]RooflinePoint, 0, len(ois))
	for _, oi := range ois {
		points = append(points, RooflinePoint{
			OI:          oi,
			Performance: hw.MaxAttainablePerformance(oi),
		})
	}
	return points
}

// GenerateCacheRoofs computes optional L1, L2, and L3 cache ceiling curves.
func GenerateCacheRoofs(hw Hardware, minOI, maxOI float64, numPoints int) []CacheRoof {
	if hw.PeakFLOPS <= 0 || minOI <= 0 || maxOI <= minOI || numPoints < 2 {
		return nil
	}

	levels := []struct {
		name string
		bw   float64
	}{
		{"L1 Cache", hw.L1CacheBW},
		{"L2 Cache", hw.L2CacheBW},
		{"L3 Cache", hw.L3CacheBW},
	}

	roofs := make([]CacheRoof, 0, len(levels))
	for _, lvl := range levels {
		if lvl.bw <= 0 {
			continue
		}
		ridge := hw.PeakFLOPS / lvl.bw
		ois := buildLogOISamples(minOI, maxOI, ridge, numPoints)
		pts := make([]RooflinePoint, 0, len(ois))
		for _, oi := range ois {
			pts = append(pts, RooflinePoint{
				OI:          oi,
				Performance: hw.AttainableWithBW(oi, lvl.bw),
			})
		}
		roofs = append(roofs, CacheRoof{
			Name:       lvl.name,
			Bandwidth:  lvl.bw,
			RidgePoint: ridge,
			Points:     pts,
		})
	}
	return roofs
}

// CalculateRoofline returns the main curve, ridge point, and cache roofs in one payload.
func CalculateRoofline(hw Hardware, minOI, maxOI float64, numPoints int) RooflineData {
	if numPoints < 2 {
		numPoints = 100
	}
	return RooflineData{
		RidgePoint: hw.RidgePoint(),
		MainCurve:  GenerateRooflineCurve(hw, minOI, maxOI, numPoints),
		CacheRoofs: GenerateCacheRoofs(hw, minOI, maxOI, numPoints),
	}
}

// AnalyzeKernel evaluates a kernel against hardware DRAM, cache, and compute roofs.
func AnalyzeKernel(hw Hardware, k Kernel) AnalysisResult {
	res := AnalysisResult{
		Kernel:   k,
		Hardware: hw,
	}

	if hw.PeakFLOPS <= 0 || hw.MemoryBW <= 0 || k.FLOPs <= 0 || k.Bytes <= 0 || k.ActualFLOPS < 0 {
		res.Bottleneck = "Invalid Input"
		res.MemoryLevel = "N/A"
		res.Recommendations = []string{
			"Provide positive values for Peak FLOP/s, Memory Bandwidth, Kernel FLOPs, and Bytes (and non-negative Actual FLOP/s).",
		}
		return res
	}

	oi := k.OperationalIntensity()
	ridge := hw.RidgePoint()
	dramRoof := hw.MaxAttainablePerformance(oi)

	res.OperationalIntensity = oi
	res.RidgePoint = ridge
	res.MaxAttainableFLOPS = dramRoof
	res.ActiveCeilingFLOPS = dramRoof

	// Classify bottleneck, including cache-resident or out-of-bounds measured performance.
	const eps = 1.0001 // small floating-point tolerance
	if k.ActualFLOPS > hw.PeakFLOPS*eps {
		res.ExceedsPeak = true
		res.ExceedsDRAM = true
		res.Bottleneck = "Exceeds Hardware Peak"
		res.MemoryLevel = "Exceeds Peak"
		res.ActiveCeilingFLOPS = hw.PeakFLOPS
		res.Efficiency = (k.ActualFLOPS / hw.PeakFLOPS) * 100
	} else if k.ActualFLOPS > dramRoof*eps {
		res.ExceedsDRAM = true
		// Check cache hierarchy from slowest to fastest to find the tightest bounding roof.
		cacheLevels := []struct {
			name string
			bw   float64
		}{
			{"L3 Cache", hw.L3CacheBW},
			{"L2 Cache", hw.L2CacheBW},
			{"L1 Cache", hw.L1CacheBW},
		}
		matched := false
		for _, c := range cacheLevels {
			if c.bw <= hw.MemoryBW {
				continue
			}
			cRoof := hw.AttainableWithBW(oi, c.bw)
			if k.ActualFLOPS <= cRoof*eps {
				res.MemoryLevel = c.name
				res.Bottleneck = fmt.Sprintf("Cache-Resident (%s)", c.name)
				res.ActiveCeilingFLOPS = cRoof
				res.Efficiency = (k.ActualFLOPS / cRoof) * 100
				matched = true
				break
			}
		}
		if !matched {
			res.MemoryLevel = "On-Chip Cache / Registers"
			res.Bottleneck = "Cache-Resident (Above Configured Caches)"
			res.ActiveCeilingFLOPS = hw.PeakFLOPS
			res.Efficiency = (k.ActualFLOPS / hw.PeakFLOPS) * 100
		}
	} else {
		if oi < ridge {
			res.Bottleneck = "Memory-Bound"
			res.MemoryLevel = "DRAM"
		} else {
			res.Bottleneck = "Compute-Bound"
			res.MemoryLevel = "Compute"
		}
		if k.ActualFLOPS > 0 && dramRoof > 0 {
			res.Efficiency = (k.ActualFLOPS / dramRoof) * 100
		}
	}

	res.Recommendations = GenerateRecommendations(res)
	return res
}

// GenerateRecommendations produces actionable optimization suggestions for an analysis result.
func GenerateRecommendations(res AnalysisResult) []string {
	recs := []string{}
	oi := res.OperationalIntensity
	ridge := res.RidgePoint

	if res.ExceedsPeak {
		recs = append(recs,
			"Measured performance exceeds the configured FP32 Peak FLOP/s ceiling.",
			"Verify whether the kernel is utilizing lower-precision units (e.g., FP16/BF16/INT8 Tensor Cores) or check FLOP/timing measurements.",
		)
		return recs
	}

	if res.ExceedsDRAM {
		recs = append(recs,
			fmt.Sprintf("Achieved performance exceeds the DRAM roofline—working set is benefiting from %s bandwidth.", res.MemoryLevel),
			"To model cache-level efficiency accurately, ensure the byte count reflects traffic at the active cache level rather than compulsory DRAM traffic.",
		)
		if res.Efficiency < 70 {
			recs = append(recs, fmt.Sprintf("Current utilization of the %s roof is %.1f%%—reduce bank conflicts, improve coalescing, or increase warp/thread occupancy.", res.MemoryLevel, res.Efficiency))
		}
		return recs
	}

	if oi < ridge {
		gap := ridge / oi
		recs = append(recs,
			fmt.Sprintf("Kernel is DRAM memory-bound (OI %.2f < Ridge %.2f FLOPs/Byte; %.1fx below compute-bound threshold).", oi, ridge, gap),
			"Increase arithmetic intensity via loop tiling/blocking, operator fusion, or shared-memory/cache reuse.",
			"Reduce memory footprint using lower precision (FP16/BF16/INT8) or data compression where accuracy permits.",
			"Improve effective memory bandwidth with coalesced accesses, vectorized loads, and avoiding strided/random access patterns.",
		)
	} else {
		recs = append(recs,
			fmt.Sprintf("Kernel is compute-bound (OI %.2f >= Ridge %.2f FLOPs/Byte).", oi, ridge),
			"Maximize SIMD/SIMT execution efficiency (AVX-512, NEON, or GPU Tensor Cores / FMA instructions).",
			"Increase instruction-level parallelism (ILP) via loop unrolling and eliminate thread divergence or pipeline stalls.",
		)
	}

	if res.Kernel.ActualFLOPS > 0 && res.ActiveCeilingFLOPS > 0 {
		switch {
		case res.Efficiency < 50:
			recs = append(recs, fmt.Sprintf("Low roofline efficiency (%.1f%%)—profile for latency stalls, low occupancy, load imbalance, or synchronization overhead.", res.Efficiency))
		case res.Efficiency < 80:
			recs = append(recs, fmt.Sprintf("Moderate roofline efficiency (%.1f%%)—good headroom remains via microarchitectural tuning and instruction scheduling.", res.Efficiency))
		default:
			recs = append(recs, fmt.Sprintf("High roofline efficiency (%.1f%%)—kernel is operating close to the theoretical hardware limit.", res.Efficiency))
		}
	}

	return recs
}

// GetHardwarePresets returns realistic FP32 hardware profiles.
func GetHardwarePresets() []Hardware {
	return []Hardware{
		{
			Name:      "NVIDIA RTX 4090 (FP32)",
			PeakFLOPS: 82.6e12,
			MemoryBW:  1008e9,
			L1CacheBW: 25e12,
			L2CacheBW: 6e12,
			L3CacheBW: 0,
		},
		{
			Name:      "NVIDIA H100 SXM5 (FP32)",
			PeakFLOPS: 67e12,
			MemoryBW:  3.35e12,
			L1CacheBW: 33e12,
			L2CacheBW: 12e12,
			L3CacheBW: 0,
		},
		{
			Name:      "Apple M3 Max (FP32)",
			PeakFLOPS: 14.2e12,
			MemoryBW:  400e9,
			L1CacheBW: 8e12,
			L2CacheBW: 2e12,
			L3CacheBW: 0,
		},
		{
			Name:      "AMD EPYC 9654 (FP32)",
			PeakFLOPS: 5.8e12,
			MemoryBW:  460e9,
			L1CacheBW: 15e12,
			L2CacheBW: 5e12,
			L3CacheBW: 2e12,
		},
		{
			Name:      "Intel Xeon Platinum 8480+ (FP32)",
			PeakFLOPS: 4.5e12,
			MemoryBW:  307e9,
			L1CacheBW: 12e12,
			L2CacheBW: 4e12,
			L3CacheBW: 1.5e12,
		},
	}
}

// GetKernelPresets returns FP32-consistent reference workloads.
// TargetEfficiency scales realistic achieved performance relative to whichever hardware is selected.
func GetKernelPresets() []Kernel {
	return []Kernel{
		{
			Name:             "Vector Addition (FP32)",
			FLOPs:            1e9,
			Bytes:            12e9, // 2 reads + 1 write * 4 bytes (FP32) -> OI = 0.083 FLOPs/Byte
			TargetEfficiency: 0.82,
		},
		{
			Name:             "SpMV (CSR, FP32)",
			FLOPs:            2e9,
			Bytes:            16e9, // ~16 bytes per 2 FLOPs (value + col_idx + x) -> OI = 0.125 FLOPs/Byte
			TargetEfficiency: 0.55,
		},
		{
			Name:             "2D Stencil (5-Point, FP32)",
			FLOPs:            10e9,
			Bytes:            12e9, // OI = 0.833 FLOPs/Byte
			TargetEfficiency: 0.76,
		},
		{
			Name:             "Conv2D (ResNet Layer, FP32)",
			FLOPs:            120e9,
			Bytes:            2.4e9, // OI = 50 FLOPs/Byte
			TargetEfficiency: 0.65,
		},
		{
			Name:             "FlashAttention (FP32)",
			FLOPs:            500e9,
			Bytes:            2e9, // OI = 250 FLOPs/Byte
			TargetEfficiency: 0.72,
		},
		{
			Name:             "SGEMM (4096×4096, FP32)",
			FLOPs:            2 * 4096 * 4096 * 4096,
			Bytes:            3 * 4096 * 4096 * 4, // OI = 682.67 FLOPs/Byte
			TargetEfficiency: 0.84,
		},
	}
}
