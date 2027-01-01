package catalog

import "testing"

func TestMatchByImage(t *testing.T) {
	cases := []struct {
		name   string
		images []string
		want   string
	}{
		{"jellyfin", []string{"lscr.io/linuxserver/jellyfin:latest"}, "jellyfin"},
		{"adguard", []string{"adguard/adguardhome:latest"}, "adguard-home"},
		{"vaultwarden", []string{"vaultwarden/server:latest"}, "vaultwarden"},
		{"unbound", []string{"git.xlabsx27.com/x27/unbound:latest"}, "unbound"},
		{"x-dashboard", []string{"git.xlabsx27.com/x27/x-dashboard:latest"}, "x-dashboard"},
		{"x-search", []string{"git.xlabsx27.com/x27/x-search:latest"}, "x-search"},
		{"x-yt-dlp-archiver", []string{"git.xlabsx27.com/x27/x-yt-dlp-archiver:latest"}, "x-yt-dlp-archiver"},
		{"nginx-proxy-manager", []string{"jc21/nginx-proxy-manager:latest"}, "nginx-proxy-manager"},
		{"forgejo", []string{"data.forgejo.org/forgejo/forgejo:17"}, "forgejo"},
		{"forgejo-lts", []string{"data.forgejo.org/forgejo/forgejo:15"}, "forgejo-lts"},
		{"qbittorrent alone", []string{"lscr.io/linuxserver/qbittorrent:latest"}, "qbittorrent"},
		{"arr-stack", []string{
			"lscr.io/linuxserver/qbittorrent:latest",
			"lscr.io/linuxserver/prowlarr:latest",
			"lscr.io/linuxserver/sonarr:latest",
			"lscr.io/linuxserver/radarr:latest",
			"lscr.io/linuxserver/bazarr:latest",
			"ghcr.io/seerr-team/seerr:latest",
		}, "arr-stack"},
		{"nextcloud", []string{
			"docker.io/library/postgres:17",
			"docker.io/valkey/valkey:9-alpine",
			"docker.io/library/nextcloud:stable",
		}, "nextcloud"},
		{"immich", []string{
			"ghcr.io/immich-app/immich-server:release",
			"ghcr.io/immich-app/immich-machine-learning:release",
			"docker.io/valkey/valkey:9",
			"ghcr.io/immich-app/postgres:14-vectorchord0.4.3-pgvectors0.2.0",
		}, "immich"},
		{"immich v4", []string{
			"ghcr.io/immich-app/immich-server:v4",
			"ghcr.io/immich-app/immich-machine-learning:v4-cuda",
			"docker.io/valkey/valkey:9",
			"ghcr.io/immich-app/postgres:19-vectorchord1.5.0",
		}, "immich"},
		{"paperless", []string{
			"docker.io/library/redis:7",
			"docker.io/library/postgres:17",
			"ghcr.io/paperless-ngx/paperless-ngx:latest",
		}, "paperless-ngx"},
		{"postgres alone", []string{"postgres:17"}, ""},
		{"unknown", []string{"example.com/not-in-store:latest"}, ""},
		{"nginx not in store", []string{"docker.io/library/nginx:latest"}, ""},
	}
	for _, c := range cases {
		if got := Match(c.images); got != c.want {
			t.Errorf("%s: got %q, want %q", c.name, got, c.want)
		}
	}
}

func TestEveryAppHasImages(t *testing.T) {
	for _, a := range List() {
		if len(a.images) == 0 {
			t.Errorf("%s: no images found in its compose template", a.ID)
		}
	}
}
