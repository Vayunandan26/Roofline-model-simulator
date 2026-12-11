//go:build !js
// +build !js

package main

import (
	"fmt"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strings"
)

func formatFLOPS(f float64) string {
	switch {
	case f >= 1e15:
		return fmt.Sprintf("%.2f PFLOP/s", f/1e15)
	case f >= 1e12:
		return fmt.Sprintf("%.2f TFLOP/s", f/1e12)
	case f >= 1e9:
		return fmt.Sprintf("%.2f GFLOP/s", f/1e9)
	case f >= 1e6:
		return fmt.Sprintf("%.2f MFLOP/s", f/1e6)
	default:
		return fmt.Sprintf("%.2f FLOP/s", f)
	}
}

func formatBW(b float64) string {
	switch {
	case b >= 1e12:
		return fmt.Sprintf("%.2f TB/s", b/1e12)
	case b >= 1e9:
		return fmt.Sprintf("%.2f GB/s", b/1e9)
	default:
		return fmt.Sprintf("%.2f B/s", b)
	}
}

func main() {
	if len(os.Args) > 1 && os.Args[1] == "cli" {
		runCLI()
		return
	}

	webRoot := "web"
	builtAssets := []string{"index.html", "styles.css", "app.js", "wasm_exec.js", "roofline.wasm"}
	builtSiteAvailable := true
	for _, asset := range builtAssets {
		if _, err := os.Stat(filepath.Join("dist", asset)); err != nil {
			builtSiteAvailable = false
			break
		}
	}
	if builtSiteAvailable {
		webRoot = "dist"
	}

	http.Handle("/", http.FileServer(http.Dir(webRoot)))
	fmt.Println("Roofline Studio running at http://localhost:2684")
	if !builtSiteAvailable {
		log.Println("dist/ is missing generated WASM assets; serving web/ with JavaScript fallback")
	}
	log.Fatal(http.ListenAndServe(":2684", nil))
}

func runCLI() {
	hwPresets := GetHardwarePresets()
	kernelPresets := GetKernelPresets()

	hw := hwPresets[0]
	fmt.Println(strings.Repeat("=", 78))
	fmt.Printf("Roofline Model Simulator — %s\n", hw.Name)
	fmt.Printf("Peak Compute: %s | Memory BW: %s | Ridge Point: %.2f FLOPs/Byte\n",
		formatFLOPS(hw.PeakFLOPS), formatBW(hw.MemoryBW), hw.RidgePoint())
	fmt.Println(strings.Repeat("=", 78))
	fmt.Printf("%-28s %9s %14s %14s %8s  %s\n",
		"Kernel", "OI", "Max Roof", "Achieved", "Eff.", "Bottleneck")
	fmt.Println(strings.Repeat("-", 78))

	for _, preset := range kernelPresets {
		k := preset.WithScaledPerformance(hw)
		res := AnalyzeKernel(hw, k)
		fmt.Printf("%-28s %9.2f %14s %14s %7.1f%%  %s\n",
			k.Name,
			res.OperationalIntensity,
			formatFLOPS(res.MaxAttainableFLOPS),
			formatFLOPS(k.ActualFLOPS),
			res.Efficiency,
			res.Bottleneck,
		)
	}
}
