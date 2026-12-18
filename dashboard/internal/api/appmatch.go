package api

import (
	"os"
	"path/filepath"
	"strings"

	"github.com/gamerx27/x27-linux-homelab/dashboard/internal/catalog"
	"github.com/gamerx27/x27-linux-homelab/dashboard/internal/compose"
	"github.com/gamerx27/x27-linux-homelab/dashboard/internal/docker"
)

// matchStacks fills in Stack.App for stacks that weren't installed from the store but are
// a copy of a store app: their images match the store app's compose template. Stacks with
// an App from .x27-app are left alone.
func matchStacks(stacks []docker.Stack, cs []docker.Container) {
	for i := range stacks {
		if stacks[i].App != "" {
			continue
		}
		if id := catalog.Match(stackImages(stacks[i], cs)); id != "" {
			stacks[i].App = id
		}
	}
}

// stackImages is the images a stack runs: from its containers, or from its compose file
// when it hasn't been started yet.
func stackImages(s docker.Stack, cs []docker.Container) []string {
	var images []string
	for _, c := range cs {
		if c.Project() != s.Name {
			continue
		}
		if c.Image != "" && !strings.HasPrefix(c.Image, "sha256:") {
			images = append(images, c.Image)
		}
	}
	if len(images) > 0 {
		return images
	}
	if b, err := os.ReadFile(composePath(s)); err == nil {
		return compose.Images(string(b))
	}
	return nil
}

func composePath(s docker.Stack) string {
	if s.File != "" {
		return s.File
	}
	if s.Dir == "" {
		return ""
	}
	for _, n := range []string{"compose.yml", "compose.yaml", "docker-compose.yml", "docker-compose.yaml"} {
		if p := filepath.Join(s.Dir, n); fileExists(p) {
			return p
		}
	}
	return ""
}

func fileExists(p string) bool {
	st, err := os.Stat(p)
	return err == nil && st.Mode().IsRegular()
}
