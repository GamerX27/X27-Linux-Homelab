package catalog

import (
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/gamerx27/x27-linux-homelab/dashboard/internal/hardware"
)

var testHW = hardware.Info{GPUs: []hardware.GPU{
	{ID: "renderD128", Vendor: "intel", Name: "Intel UHD Graphics 630", Render: "/dev/dri/renderD128", GIDs: []int{105, 39}, Usable: true},
	{ID: "renderD129", Vendor: "amd", Name: "AMD Radeon", Render: "/dev/dri/renderD129", GIDs: []int{105}, Usable: true},
	{ID: "nvidia0", Vendor: "nvidia", Name: "NVIDIA GeForce RTX 3060", Usable: true},
	{ID: "nvidia1", Vendor: "nvidia", Name: "Broken", Problem: "no runtime"},
}}

// Every app renders with its defaults and with each GPU it supports, and the result is
// valid compose (checked with docker compose when it's installed).
func TestEveryAppRenders(t *testing.T) {
	if len(List()) < 10 {
		t.Fatalf("only %d apps", len(List()))
	}
	_, dockerErr := exec.LookPath("docker")
	for _, a := range List() {
		if _, err := os.Stat(IconFile(a.ID)); err != nil {
			t.Errorf("%s: icon: %v", a.ID, err)
		}
		gpus := []string{""}
		if a.GPU != nil {
			for _, g := range testHW.GPUs {
				if g.Usable && contains(a.GPU.Vendors, g.Vendor) {
					gpus = append(gpus, g.ID)
				}
			}
		}
		for _, g := range gpus {
			opts := map[string]string{}
			for _, o := range a.Options {
				if o.Required {
					opts[o.ID] = "x27check1"
				}
			}
			r, err := a.Render(Install{Name: a.ID, GPU: g, Options: opts}, 1000, 1000, "Europe/Oslo", testHW)
			if err != nil {
				t.Fatalf("%s gpu=%q: %v", a.ID, g, err)
			}
			if strings.Contains(r.Compose, "[[") || strings.Contains(r.Compose, "<no value>") {
				t.Errorf("%s: unrendered template:\n%s", a.ID, r.Compose)
			}
			// Apps that publish ports have a web page; a background service (a CI runner) doesn't.
			if a.WebPort == "" && a.WebFixed == 0 && len(r.Ports) > 0 {
				t.Errorf("%s: no web port", a.ID)
			}
			if dockerErr == nil {
				dir := t.TempDir()
				os.WriteFile(filepath.Join(dir, "compose.yml"), []byte(r.Compose), 0o600)
				os.WriteFile(filepath.Join(dir, ".env"), []byte(r.Env), 0o600)
				if out, err := exec.Command("docker", "compose", "--project-directory", dir, "-f", filepath.Join(dir, "compose.yml"), "config", "-q").CombinedOutput(); err != nil {
					t.Errorf("%s gpu=%q: compose invalid: %s\n%s", a.ID, g, out, r.Compose)
				}
			}
		}
	}
}

func contains(s []string, v string) bool {
	for _, x := range s {
		if x == v {
			return true
		}
	}
	return false
}

func TestJellyfinGPU(t *testing.T) {
	a, _ := Get("jellyfin")
	r, err := a.Render(Install{Name: "jellyfin", GPU: "renderD128", Options: map[string]string{"media": "/var/mnt/media/"}}, 1000, 1000, "UTC", testHW)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"lscr.io/linuxserver/jellyfin", "/dev/dri:/dev/dri", "jellyfin-opencl-intel", `"/var/mnt/media:/media"`, "PUID=1000"} {
		if !strings.Contains(r.Compose, want) {
			t.Errorf("compose lacks %q:\n%s", want, r.Compose)
		}
	}
	x := r.Files["config/encoding.xml"]
	if !strings.HasPrefix(x, "<?xml") || !strings.Contains(x, "<HardwareAccelerationType>qsv<") || !strings.Contains(x, "<VaapiDevice>/dev/dri/renderD128<") ||
		!strings.Contains(x, "<EnableTonemapping>true<") || !strings.Contains(x, "<EnableVppTonemapping>true<") {
		t.Errorf("encoding.xml:\n%s", x)
	}
	r, _ = a.Render(Install{Name: "jellyfin", GPU: "renderD129"}, 1000, 1000, "UTC", testHW)
	if strings.Contains(r.Compose, "DOCKER_MODS") || !strings.Contains(r.Files["config/encoding.xml"], ">vaapi<") || !strings.Contains(r.Files["config/encoding.xml"], "<EnableTonemapping>false<") {
		t.Errorf("amd:\n%s\n%s", r.Compose, r.Files["config/encoding.xml"])
	}
	r, _ = a.Render(Install{Name: "jellyfin", GPU: "nvidia0"}, 1000, 1000, "UTC", testHW)
	if !strings.Contains(r.Compose, `device_ids: ["0"]`) || strings.Contains(r.Compose, "/dev/dri") || !strings.Contains(r.Files["config/encoding.xml"], ">nvenc<") {
		t.Errorf("nvidia:\n%s\n%s", r.Compose, r.Files["config/encoding.xml"])
	}
	r, _ = a.Render(Install{Name: "jellyfin"}, 1000, 1000, "UTC", testHW)
	if len(r.Files) != 0 || strings.Contains(r.Compose, "devices") {
		t.Errorf("no GPU still got %v\n%s", r.Files, r.Compose)
	}
	if _, err := a.Render(Install{Name: "jellyfin", GPU: "nvidia1"}, 1000, 1000, "UTC", testHW); err == nil {
		t.Error("an unusable GPU was accepted")
	}
}

func TestImmichGPU(t *testing.T) {
	a, _ := Get("immich")
	r, _ := a.Render(Install{Name: "photos", GPU: "renderD128"}, 1000, 1000, "UTC", testHW)
	if !strings.Contains(r.Compose, "release}-openvino") || strings.Count(r.Compose, "/dev/dri:/dev/dri") != 2 {
		t.Errorf("intel:\n%s", r.Compose)
	}
	r, _ = a.Render(Install{Name: "photos", GPU: "renderD129"}, 1000, 1000, "UTC", testHW)
	if strings.Contains(r.Compose, "release}-") || strings.Count(r.Compose, "/dev/dri:/dev/dri") != 1 {
		t.Errorf("amd: ML should stay on the CPU:\n%s", r.Compose)
	}
	r, _ = a.Render(Install{Name: "photos", GPU: "nvidia0"}, 1000, 1000, "UTC", testHW)
	if !strings.Contains(r.Compose, "release}-cuda") || strings.Count(r.Compose, "driver: nvidia") != 2 {
		t.Errorf("nvidia:\n%s", r.Compose)
	}
	if !strings.Contains(r.Compose, "container_name: photos_server") {
		t.Error("container names don't follow the stack name")
	}
	if !strings.Contains(r.Env, "DB_PASSWORD=") || len(strings.TrimSpace(strings.SplitN(strings.SplitN(r.Env, "DB_PASSWORD=", 2)[1], "\n", 2)[0])) < 20 {
		t.Errorf("no generated password:\n%s", r.Env)
	}
}

func TestOptionChecks(t *testing.T) {
	a, _ := Get("jellyfin")
	for _, bad := range []map[string]string{
		{"port": "0"}, {"port": "70000"}, {"port": "abc"},
		{"port": "127.0.0.1:0"}, {"port": "127.0.0.1:70000"}, {"port": "127.0.0.1:abc"},
		{"port": "127.0.0.1"}, {"port": "not-an-ip:8222"}, {"port": "127.0.0.1:8222:extra"},
		{"media": "../etc"}, {"media": "/x/../etc"}, {"media": "media"}, {"media": "/a:b"}, {"media": `/a"b`}, {"media": "/a$b"}, {"media": "/a\nb"},
	} {
		if _, err := a.Render(Install{Name: "j", Options: bad}, 1, 1, "UTC", testHW); err == nil {
			t.Errorf("accepted %v", bad)
		}
	}
	q, _ := Get("qbittorrent")
	if _, err := q.Render(Install{Name: "q", Options: map[string]string{"port": "6881"}}, 1, 1, "UTC", testHW); err == nil {
		t.Error("two options on one port were accepted")
	}
}

func TestPortBindAddress(t *testing.T) {
	a, _ := Get("vaultwarden")
	r, err := a.Render(Install{Name: "v", Options: map[string]string{"port": "127.0.0.1:8222"}}, 1000, 1000, "UTC", testHW)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(r.Compose, `"127.0.0.1:8222:80"`) {
		t.Errorf("compose:\n%s", r.Compose)
	}
	if len(r.Ports) != 1 || r.Ports[0].Port != 8222 || r.Ports[0].Host != "127.0.0.1" {
		t.Errorf("ports: %+v", r.Ports)
	}
	if r.Answers["port"] != "127.0.0.1:8222" {
		t.Errorf("answers: %v", r.Answers)
	}
	if got := a.Recover("v", 1000, 1000, "UTC", testHW, "", r.Compose, r.Env); got["port"] != "127.0.0.1:8222" {
		t.Errorf("recovered %v", got)
	}
	// IPv6 and a plain port still work.
	r, err = a.Render(Install{Name: "v", Options: map[string]string{"port": "[::1]:8222"}}, 1000, 1000, "UTC", testHW)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(r.Compose, `"[::1]:8222:80"`) || r.Ports[0].Host != "::1" {
		t.Errorf("ipv6:\n%s\n%+v", r.Compose, r.Ports)
	}
	r, err = a.Render(Install{Name: "v", Options: map[string]string{"port": "8222"}}, 1000, 1000, "UTC", testHW)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(r.Compose, `"8222:80"`) || r.Ports[0].Host != "" || r.Answers["port"] != "8222" {
		t.Errorf("plain:\n%s\n%+v", r.Compose, r.Ports)
	}
}

func TestBusy(t *testing.T) {
	dir := t.TempDir()
	os.WriteFile(filepath.Join(dir, "tcp"), []byte(`  sl  local_address rem_address   st
   0: 00000000:1F90 00000000:0000 0A 00000000:00000000
   1: 0100007F:0050 0100007F:9999 01 00000000:00000000
`), 0o644)
	os.WriteFile(filepath.Join(dir, "udp6"), []byte(`  sl  local_address rem_address   st
   0: 00000000000000000000000000000000:0035 00000000000000000000000000000000:0000 07
`), 0o644)
	got := busy(dir, []Port{{Port: 8080, Proto: "tcp"}, {Port: 80, Proto: "tcp"}, {Port: 53, Proto: "both"}, {Port: 9000, Proto: "tcp"}}, map[string]bool{"9000/tcp": true})
	if strings.Join(got, ",") != "8080/tcp,53/udp,9000/tcp" {
		t.Errorf("got %v", got)
	}
}

func TestArrStack(t *testing.T) {
	a, ok := Get("arr-stack")
	if !ok {
		t.Fatal("no arr-stack")
	}
	// Without a VPN: direct ports, no gluetun.
	r, err := a.Render(Install{Name: "arr", Options: map[string]string{"data": "/var/mnt/media", "vpn": "none"}}, 1000, 1000, "UTC", testHW)
	if err != nil {
		t.Fatal(err)
	}
	for _, svc := range []string{"qbittorrent", "prowlarr", "flaresolverr", "sonarr", "radarr", "bazarr", "seerr"} {
		if !strings.Contains(r.Compose, "container_name: arr_"+svc) {
			t.Errorf("no %s", svc)
		}
	}
	if strings.Contains(r.Compose, "gluetun") || strings.Contains(r.Compose, "network_mode") {
		t.Errorf("VPN off still has gluetun:\n%s", r.Compose)
	}
	if strings.Count(r.Compose, `"/var/mnt/media:/data"`) != 5 { // init, qbittorrent, sonarr, radarr, bazarr
		t.Errorf("data folder not shared:\n%s", r.Compose)
	}
	if !strings.Contains(r.Notes, "port 8080") || !strings.Contains(r.Notes, "http://sonarr:8989") {
		t.Errorf("notes: %s", r.Notes)
	}

	// AirVPN WireGuard (the default): everything except Seerr goes through gluetun.
	wg := map[string]string{
		"data": "/var/mnt/media", "vpn": "airvpn", "vpn_type": "wireguard",
		"wg_private":   "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
		"wg_preshared": "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=",
		"wg_addresses": "10.2.0.2/32", "vpn_countries": "Norway,Sweden",
	}
	r, err = a.Render(Install{Name: "arr", Options: wg}, 1000, 1000, "UTC", testHW)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{
		"container_name: arr_gluetun", "VPN_SERVICE_PROVIDER=airvpn", "VPN_TYPE=wireguard",
		"WIREGUARD_PRIVATE_KEY=${WIREGUARD_PRIVATE_KEY}", "WIREGUARD_PRESHARED_KEY=${WIREGUARD_PRESHARED_KEY}",
		"WIREGUARD_ADDRESSES=10.2.0.2/32", "SERVER_COUNTRIES=Norway,Sweden", "FIREWALL_VPN_INPUT_PORTS=6881",
		`network_mode: "service:gluetun"`, `"8080:8080"`, `"8989:8989"`, `"7878:7878"`, `"9696:9696"`, `"6767:6767"`,
		"WIREGUARD_PRIVATE_KEY=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
	} {
		if !strings.Contains(r.Compose+r.Env, want) {
			t.Errorf("VPN compose/env lacks %q:\n%s\n%s", want, r.Compose, r.Env)
		}
	}
	if strings.Count(r.Compose, `network_mode: "service:gluetun"`) != 6 { // qbit, prowlarr, flaresolverr, sonarr, radarr, bazarr
		t.Errorf("not all apps use the VPN:\n%s", r.Compose)
	}
	if !strings.Contains(r.Notes, "localhost:8989") || !strings.Contains(r.Notes, "gluetun:8989") {
		t.Errorf("VPN notes: %s", r.Notes)
	}
	if !strings.Contains(r.Compose, `"5055:5055"`) {
		t.Errorf("seerr port missing:\n%s", r.Compose)
	}

	// A VPN provider needs its credentials; "none" doesn't.
	if _, err := a.Render(Install{Name: "arr", Options: map[string]string{"vpn": "airvpn"}}, 1000, 1000, "UTC", testHW); err == nil {
		t.Error("AirVPN rendered without keys")
	}
	if _, err := a.Render(Install{Name: "arr", Options: map[string]string{"vpn": "none"}}, 1000, 1000, "UTC", testHW); err != nil {
		t.Errorf("VPN off needs keys: %v", err)
	}

	// OpenVPN providers use the username and password instead.
	r, err = a.Render(Install{Name: "arr", Options: map[string]string{
		"vpn": "nordvpn", "vpn_type": "openvpn", "ovpn_user": "user", "ovpn_pass": "secret123",
	}}, 1000, 1000, "UTC", testHW)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(r.Compose, "OPENVPN_USER=${OPENVPN_USER}") || strings.Contains(r.Compose, "WIREGUARD_PRIVATE_KEY") {
		t.Errorf("openvpn:\n%s", r.Compose)
	}
}

func TestXSearch(t *testing.T) {
	a, ok := Get("x-search")
	if !ok {
		t.Fatal("no x-search")
	}
	r, err := a.Render(Install{Name: "search", Options: map[string]string{"name": "Home Search"}}, 1000, 1000, "UTC", testHW)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(r.Compose, "git.xlabsx27.com/x27/x-search") || !strings.Contains(r.Compose, "./searxng:/etc/searxng") {
		t.Errorf("compose:\n%s", r.Compose)
	}
	if !strings.Contains(r.Compose, "SITE_NAME: Home Search") {
		t.Errorf("site name not rendered:\n%s", r.Compose)
	}
	// All-in-one image: SearXNG is built in, no separate searxng service.
	if strings.Contains(r.Compose, "searxng/searxng") || strings.Contains(r.Compose, "SEARXNG_URL") || strings.Count(r.Compose, "ports:") != 1 {
		t.Errorf("searxng should be the built-in one:\n%s", r.Compose)
	}
	// The image writes settings.yml itself; the dashboard only makes the folder.
	if len(r.Files) != 0 || !slices.Contains(r.Dirs, "searxng") {
		t.Errorf("files %v, dirs %v", r.Files, r.Dirs)
	}
}

func TestArchiver(t *testing.T) {
	a, ok := Get("x-yt-dlp-archiver")
	if !ok {
		t.Fatal("no x-yt-dlp-archiver")
	}
	r, err := a.Render(Install{Name: "arch", Options: map[string]string{
		"media": "/var/mnt/media", "jellyfinurl": "http://192.168.1.10:8096", "jellyfinkey": "k123", "maxdl": "4",
	}}, 1000, 1000, "UTC", testHW)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"network_mode: host", `"/var/mnt/media:/var/mnt/media"`, "http://localhost:3050/api/health"} {
		if !strings.Contains(r.Compose, want) {
			t.Errorf("compose lacks %q:\n%s", want, r.Compose)
		}
	}
	for _, want := range []string{
		"WEBUI_PORT=3050", "MAX_CONCURRENT_DOWNLOADS=4", "PUID=1000", "PGID=1000",
		"JELLYFIN_URL=http://192.168.1.10:8096", "JELLYFIN_MEDIA_PATH=/var/mnt/media",
		"YTDLP_BRANCH=stable\n",
	} {
		if !strings.Contains(r.Env, want) {
			t.Errorf("env lacks %q:\n%s", want, r.Env)
		}
	}
	// Defaults: a relative folder mounts at a fixed path, empty Jellyfin values stay empty.
	r, err = a.Render(Install{Name: "arch"}, 1000, 1000, "UTC", testHW)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(r.Compose, `"./media:/app/media"`) {
		t.Errorf("relative folder:\n%s", r.Compose)
	}
	for _, want := range []string{"JELLYFIN_URL=\n", "JELLYFIN_API_KEY=\n", "JELLYFIN_MEDIA_PATH=/app/media"} {
		if !strings.Contains(r.Env, want) {
			t.Errorf("env lacks %q:\n%s", want, r.Env)
		}
	}
	// Host network, but the fixed port is still checked for busy.
	if len(r.Ports) != 1 || r.Ports[0].Port != 3050 {
		t.Errorf("ports %v", r.Ports)
	}
	if strings.Contains(r.Env, "JELLYFIN_MEDIA_MOUNT") {
		t.Errorf("unused JELLYFIN_MEDIA_MOUNT still in env:\n%s", r.Env)
	}
	// No VPN by default.
	if strings.Contains(r.Compose, "gluetun") || !strings.Contains(r.Compose, "network_mode: host") {
		t.Errorf("default should be host network without a VPN:\n%s", r.Compose)
	}
	if strings.Contains(r.Notes, "VPN (Gluetun") {
		t.Errorf("VPN off notes: %s", r.Notes)
	}

	// WireGuard VPN: the archiver shares gluetun's network, which publishes 3050.
	r, err = a.Render(Install{Name: "arch", Options: map[string]string{
		"media": "/var/mnt/media", "vpn": "airvpn",
		"wg_private":   "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
		"wg_addresses": "10.2.0.2/32", "vpn_countries": "Norway",
	}}, 1000, 1000, "UTC", testHW)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{
		"container_name: arch_gluetun", "container_name: arch\n", "VPN_SERVICE_PROVIDER=airvpn", "VPN_TYPE=wireguard",
		"WIREGUARD_PRIVATE_KEY=${WIREGUARD_PRIVATE_KEY}", "WIREGUARD_ADDRESSES=10.2.0.2/32", "SERVER_COUNTRIES=Norway",
		"FIREWALL_OUTBOUND_SUBNETS=192.168.0.0/16,10.0.0.0/8", `network_mode: "service:gluetun"`, `"3050:3050"`,
		"condition: service_healthy", "http://localhost:3050/api/health",
	} {
		if !strings.Contains(r.Compose, want) {
			t.Errorf("VPN compose lacks %q:\n%s", want, r.Compose)
		}
	}
	if strings.Contains(r.Compose, "network_mode: host") || strings.Contains(r.Compose, "WIREGUARD_PRESHARED_KEY") ||
		strings.Contains(r.Compose, "AAAAAAAA") {
		t.Errorf("VPN compose:\n%s", r.Compose)
	}
	if !strings.Contains(r.Env, "WIREGUARD_PRIVATE_KEY=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=") {
		t.Errorf("env lacks the key:\n%s", r.Env)
	}
	if !strings.Contains(r.Notes, "provider airvpn") || !strings.Contains(r.Notes, "192.168.0.0/16") {
		t.Errorf("VPN notes: %s", r.Notes)
	}
	if !slices.Contains(r.Dirs, "gluetun") || len(r.Ports) != 1 || r.Ports[0].Port != 3050 {
		t.Errorf("dirs %v, ports %v", r.Dirs, r.Ports)
	}

	if strings.Contains(r.Notes, "nightly") {
		t.Errorf("stable notes mention nightly: %s", r.Notes)
	}

	// yt-dlp's nightly channel.
	r, err = a.Render(Install{Name: "arch", Options: map[string]string{"ytdlp": "nightly"}}, 1000, 1000, "UTC", testHW)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(r.Env, "YTDLP_BRANCH=nightly\n") || !strings.Contains(r.Notes, "nightly channel") {
		t.Errorf("nightly:\n%s\n%s", r.Env, r.Notes)
	}

	// A VPN provider needs its keys.
	if _, err := a.Render(Install{Name: "arch", Options: map[string]string{"vpn": "mullvad"}}, 1000, 1000, "UTC", testHW); err == nil {
		t.Error("VPN rendered without keys")
	}
	// OpenVPN uses the username and password.
	r, err = a.Render(Install{Name: "arch", Options: map[string]string{
		"vpn": "nordvpn", "vpn_type": "openvpn", "ovpn_user": "user", "ovpn_pass": "secret123", "lan": "none",
	}}, 1000, 1000, "UTC", testHW)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(r.Compose, "OPENVPN_USER=${OPENVPN_USER}") || strings.Contains(r.Compose, "WIREGUARD_PRIVATE_KEY") ||
		strings.Contains(r.Compose, "FIREWALL_OUTBOUND_SUBNETS") {
		t.Errorf("openvpn:\n%s", r.Compose)
	}
}

func TestNextcloud(t *testing.T) {
	a, ok := Get("nextcloud")
	if !ok {
		t.Fatal("no nextcloud")
	}
	r, err := a.Render(Install{Name: "cloud"}, 1000, 1000, "Europe/Oslo", testHW)
	if err != nil {
		t.Fatal(err)
	}
	admin := strings.SplitN(strings.SplitN(r.Env, "ADMIN_PASSWORD=", 2)[1], "\n", 2)[0]
	db := strings.SplitN(strings.SplitN(r.Env, "DB_PASSWORD=", 2)[1], "\n", 2)[0]
	if !secretRe.MatchString(admin) || !secretRe.MatchString(db) || admin == db {
		t.Errorf("passwords not generated and distinct: admin %q db %q", admin, db)
	}
	for _, want := range []string{
		"docker.io/library/nextcloud:stable", "POSTGRES_HOST: db", "REDIS_HOST: redis",
		"NEXTCLOUD_ADMIN_USER: admin", `NEXTCLOUD_TRUSTED_DOMAINS: "localhost"`, "TZ: Europe/Oslo",
		"chown 33:33", "entrypoint: /cron.sh",
	} {
		if !strings.Contains(r.Compose, want) {
			t.Errorf("compose lacks %q:\n%s", want, r.Compose)
		}
	}
	if !strings.Contains(r.Notes, admin) {
		t.Errorf("notes lack the admin password:\n%s", r.Notes)
	}
}

func TestForgejo(t *testing.T) {
	a, ok := Get("forgejo")
	if !ok {
		t.Fatal("no forgejo")
	}
	r, err := a.Render(Install{Name: "git", Options: map[string]string{"port": "3001", "ssh": "2223"}}, 1000, 1000, "UTC", testHW)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"forgejo/forgejo:17\n", `"3001:3000"`, `"2223:22"`, `SSH_PORT: "2223"`, `USER_UID: "1000"`, "./data:/data"} {
		if !strings.Contains(r.Compose, want) {
			t.Errorf("compose lacks %q:\n%s", want, r.Compose)
		}
	}
	// Forgejo won't run as root: a root install runs it as UID 1000.
	r, _ = a.Render(Install{Name: "git"}, 0, 0, "UTC", testHW)
	if !strings.Contains(r.Compose, `USER_UID: "1000"`) || strings.Contains(r.Compose, `USER_UID: "0"`) {
		t.Errorf("root install:\n%s", r.Compose)
	}
	if _, err := a.Render(Install{Name: "git", Options: map[string]string{"port": "3000", "ssh": "3000"}}, 1000, 1000, "UTC", testHW); err == nil {
		t.Error("the same port twice was accepted")
	}
}

// Forgejo is the newest release, Forgejo LTS the long-term one; otherwise the same app.
func TestForgejoLTS(t *testing.T) {
	cur, _ := Get("forgejo")
	lts, ok := Get("forgejo-lts")
	if !ok {
		t.Fatal("no forgejo-lts")
	}
	a, _ := cur.Render(Install{Name: "git"}, 1000, 1000, "UTC", testHW)
	b, err := lts.Render(Install{Name: "git"}, 1000, 1000, "UTC", testHW)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(b.Compose, "forgejo/forgejo:15\n") || strings.Contains(b.Compose, "forgejo:17") {
		t.Errorf("LTS image:\n%s", b.Compose)
	}
	strip := func(s string) string {
		var keep []string
		for _, l := range strings.Split(s, "\n") {
			if t := strings.TrimSpace(l); !strings.HasPrefix(t, "#") && !strings.HasPrefix(t, "image:") {
				keep = append(keep, l)
			}
		}
		return strings.Join(keep, "\n")
	}
	if strip(a.Compose) != strip(b.Compose) {
		t.Errorf("Forgejo and Forgejo LTS differ in more than the image:\n%s\n---\n%s", a.Compose, b.Compose)
	}
}

func TestForgejoRunnerNeedsItsAnswers(t *testing.T) {
	a, _ := Get("forgejo-runner")
	if _, err := a.Render(Install{Name: "runner"}, 1000, 1000, "UTC", testHW); err == nil {
		t.Fatal("rendered without an address, UUID and token")
	}
	opts := map[string]string{"url": "https://git.example.com/", "uuid": "204050d1-0802-4f3f-b182-b9d0aa4a6919", "token": "102d094e87ecac4bb2e6457d31efc3824f69fbd1"}
	r, err := a.Render(Install{Name: "runner", Options: map[string]string{"url": opts["url"], "uuid": opts["uuid"]}}, 1000, 1000, "UTC", testHW)
	if err == nil {
		t.Fatal("a required secret was generated")
	}
	r, err = a.Render(Install{Name: "runner", Options: opts}, 1000, 1000, "UTC", testHW)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"FORGEJO_URL=https://git.example.com/", "RUNNER_UUID=204050d1", "RUNNER_TOKEN=102d094e"} {
		if !strings.Contains(r.Env, want) {
			t.Errorf(".env lacks %q:\n%s", want, r.Env)
		}
	}
	if strings.Contains(r.Compose, "docker.sock") {
		t.Error("jobs must not get the host's Docker")
	}
	if _, saved := r.Answers["token"]; saved {
		t.Error("the token is kept in the record, not only in .env")
	}
	// A store update renders again from the record and .env: the token comes back.
	got := a.Recover("runner", 1000, 1000, "UTC", testHW, "", r.Compose, r.Env)
	if got["token"] != opts["token"] || got["uuid"] != opts["uuid"] {
		t.Errorf("recovered %v", got)
	}
}

func TestStoreFormat(t *testing.T) {
	dir := t.TempDir()
	os.MkdirAll(filepath.Join(dir, "apps"), 0o755)
	os.WriteFile(filepath.Join(dir, "store.json"), []byte(`{"format": 99}`), 0o644)
	if _, err := Check(dir); err == nil || !strings.Contains(err.Error(), "format 99") {
		t.Errorf("a newer format was accepted: %v", err)
	}
	if _, err := Check(t.TempDir()); err == nil {
		t.Error("a folder without store.json was accepted")
	}
}

func TestUseSwapsTheStore(t *testing.T) {
	before := Current()
	defer Use(before.Dir, before.From)
	dir := t.TempDir()
	app := filepath.Join(dir, "apps", "hello")
	os.MkdirAll(app, 0o755)
	os.WriteFile(filepath.Join(dir, "store.json"), []byte(`{"format": 1}`), 0o644)
	os.WriteFile(filepath.Join(app, "app.json"), []byte(`{"name":"Hello","description":"Hi","options":[{"id":"port","label":"Web port","kind":"port","default":"8000"}],"webPort":"port"}`), 0o644)
	os.WriteFile(filepath.Join(app, "compose.yml"), []byte("services:\n  hello:\n    image: nginx\n    ports: [\"[[.Opt.port]]:80\"]\n"), 0o644)
	if err := Use(dir, "download"); err == nil {
		t.Fatal("an app without icon.svg was accepted")
	}
	os.WriteFile(filepath.Join(app, "icon.svg"), []byte("<svg/>"), 0o644)
	if err := Use(dir, "download"); err != nil {
		t.Fatal(err)
	}
	if len(List()) != 1 || Current().From != "download" || IconFile("hello") != filepath.Join(app, "icon.svg") {
		t.Errorf("not swapped: %d apps, %+v", len(List()), Current())
	}
	if _, ok := Get("jellyfin"); ok {
		t.Error("the old store is still in use")
	}
}
