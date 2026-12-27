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

func main() {
	webRoot := "web"
	builtAssets := []string{"index.html", "simulator/index.html", "style.css", "app.js", "wasm_exec.js", "roofline.wasm"}
	var missingAssets []string
	for _, asset := range builtAssets {
		if info, err := os.Stat(filepath.Join("dist", asset)); err != nil || !info.Mode().IsRegular() {
			missingAssets = append(missingAssets, asset)
		}
	}
	builtSiteAvailable := len(missingAssets) == 0
	if builtSiteAvailable {
		webRoot = "dist"
	}

	http.HandleFunc("/simulator.html", func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "/simulator/", http.StatusMovedPermanently)
	})
	http.Handle("/", http.FileServer(http.Dir(webRoot)))
	fmt.Println("Roofline Studio running at http://localhost:2684")
	if !builtSiteAvailable {
		log.Printf("dist/ is missing required assets (%s); serving web/ with JavaScript fallback. Run scripts/build-pages.sh to rebuild.", strings.Join(missingAssets, ", "))
	}
	log.Fatal(http.ListenAndServe(":2684", nil))
}
