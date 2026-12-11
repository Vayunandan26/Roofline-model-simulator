//go:build js && wasm
// +build js,wasm

package main

import (
	"encoding/json"
	"fmt"
	"syscall/js"
)

func marshalJSON(v any) string {
	data, err := json.Marshal(v)
	if err != nil {
		return fmt.Sprintf(`{"error":%q}`, err.Error())
	}
	return string(data)
}

func errorJSON(msg string) string {
	return marshalJSON(map[string]string{"error": msg})
}

func jsGetHardwarePresets(this js.Value, args []js.Value) any {
	return marshalJSON(GetHardwarePresets())
}

func jsGetKernelPresets(this js.Value, args []js.Value) any {
	return marshalJSON(GetKernelPresets())
}

func jsAnalyzeKernel(this js.Value, args []js.Value) any {
	if len(args) < 2 {
		return errorJSON("goAnalyzeKernel expects 2 arguments: (hardwareJSON, kernelJSON)")
	}

	var hw Hardware
	if err := json.Unmarshal([]byte(args[0].String()), &hw); err != nil {
		return errorJSON("invalid hardware JSON: " + err.Error())
	}

	var k Kernel
	if err := json.Unmarshal([]byte(args[1].String()), &k); err != nil {
		return errorJSON("invalid kernel JSON: " + err.Error())
	}

	return marshalJSON(AnalyzeKernel(hw, k))
}

func jsCalculateRoofline(this js.Value, args []js.Value) any {
	if len(args) < 4 {
		return errorJSON("goCalculateRoofline expects 4 arguments: (hardwareJSON, minOI, maxOI, numPoints)")
	}

	var hw Hardware
	if err := json.Unmarshal([]byte(args[0].String()), &hw); err != nil {
		return errorJSON("invalid hardware JSON: " + err.Error())
	}

	minOI := args[1].Float()
	maxOI := args[2].Float()
	numPoints := args[3].Int()

	if minOI <= 0 || maxOI <= minOI {
		return errorJSON("minOI must be > 0 and maxOI must be > minOI")
	}

	return marshalJSON(CalculateRoofline(hw, minOI, maxOI, numPoints))
}

func main() {
	js.Global().Set("goGetHardwarePresets", js.FuncOf(jsGetHardwarePresets))
	js.Global().Set("goGetKernelPresets", js.FuncOf(jsGetKernelPresets))
	js.Global().Set("goAnalyzeKernel", js.FuncOf(jsAnalyzeKernel))
	js.Global().Set("goCalculateRoofline", js.FuncOf(jsCalculateRoofline))

	select {}
}
