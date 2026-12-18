package api

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/gamerx27/x27-linux-homelab/dashboard/internal/docker"
)

func TestMatchStacks(t *testing.T) {
	dir := t.TempDir()
	composeFile := filepath.Join(dir, "compose.yml")
	if err := os.WriteFile(composeFile, []byte("services:\n  app:\n    image: lscr.io/linuxserver/jellyfin:latest\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	cs := []docker.Container{
		{ID: "1", Image: "lscr.io/linuxserver/jellyfin:latest", Labels: map[string]string{"com.docker.compose.project": "jellyfin"}},
		{ID: "2", Image: "example.com/custom:latest", Labels: map[string]string{"com.docker.compose.project": "custom"}},
	}
	stacks := []docker.Stack{
		{Name: "jellyfin"},
		{Name: "custom"},
		{Name: "from-file", File: composeFile},
		{Name: "already", App: "vaultwarden"},
	}
	matchStacks(stacks, cs)
	want := map[string]string{"jellyfin": "jellyfin", "custom": "", "from-file": "jellyfin", "already": "vaultwarden"}
	for _, s := range stacks {
		if s.App != want[s.Name] {
			t.Errorf("%s: got App %q, want %q", s.Name, s.App, want[s.Name])
		}
	}
}
