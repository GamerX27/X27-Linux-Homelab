package compose

import (
	"slices"
	"testing"
)

func TestImages(t *testing.T) {
	text := `
services:
  app:
    image: lscr.io/linuxserver/jellyfin:latest
    # image: ignored/comment:latest
  db:
    image: "docker.io/library/postgres:17" # inline comment
  other:
    image: 'ghcr.io/immich-app/immich-server:${IMMICH_VERSION:-release}'
`
	got := Images(text)
	want := []string{
		"lscr.io/linuxserver/jellyfin:latest",
		"docker.io/library/postgres:17",
		"ghcr.io/immich-app/immich-server:${IMMICH_VERSION:-release}",
	}
	if !slices.Equal(got, want) {
		t.Fatalf("got %q, want %q", got, want)
	}
}
