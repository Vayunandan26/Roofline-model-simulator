//go:build !js
// +build !js

package main

import (
	"fmt"
	"log"
	"net/http"
	"os"
	"path/filepath"
)

func main() {
	webRoot := "web"
	builtAssets := []string{"index.html", "simulator/index.html", "style.css", "app.js", "wasm_exec.js", "roofline.wasm"}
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

	http.HandleFunc("/simulator.html", func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "/simulator/", http.StatusMovedPermanently)
	})
	http.Handle("/", http.FileServer(http.Dir(webRoot)))
	fmt.Println("Roofline Studio running at http://localhost:2684")
	if !builtSiteAvailable {
		log.Println("dist/ is missing generated WASM assets; serving web/ with JavaScript fallback")
	}
	log.Fatal(http.ListenAndServe(":2684", nil))
}
