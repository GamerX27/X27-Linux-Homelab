// Package hardware finds the GPUs a node could hand to its apps for video transcoding and
// machine learning, the way jellyfin-hw-transcoding.sh does: render nodes under
// /sys/class/drm with their PCI vendor, and the groups that own the device files.
package hardware

import (
	"os"
	"path/filepath"
	"sort"
	"strings"
	"syscall"
	"time"

	"github.com/gamerx27/x27-linux-homelab/dashboard/internal/run"
)

// GPU is one device an app can use. ID is what the install dialog sends back: the render
// node's name (renderD128) for Intel and AMD, nvidia0… for NVIDIA.
type GPU struct {
	ID         string `json:"id"`
	Vendor     string `json:"vendor"` // intel, amd or nvidia
	Name       string `json:"name"`
	Render     string `json:"render,omitempty"` // /dev/dri/renderD128
	GIDs       []int  `json:"gids,omitempty"`   // groups owning the render and card nodes
	Integrated bool   `json:"integrated,omitempty"`
	// Usable says whether containers can get at it; Problem says why not.
	Usable  bool   `json:"usable"`
	Problem string `json:"problem,omitempty"`
}

type Info struct {
	GPUs []GPU  `json:"gpus"`
	Arch string `json:"arch"`
}

var vendors = map[string]string{"0x8086": "intel", "0x1002": "amd", "0x10de": "nvidia"}

// Detect lists the node's GPUs, best first: NVIDIA, a dedicated Intel card, integrated
// Intel, then AMD (the script's order). nvidiaRuntime says Docker has the "nvidia" runtime.
func Detect(nvidiaRuntime bool) Info {
	return detect("/sys/class/drm", "/dev", nvidiaRuntime)
}

func detect(sysDRM, dev string, nvidiaRuntime bool) Info {
	info := Info{GPUs: []GPU{}, Arch: arch()}
	nodes, _ := filepath.Glob(filepath.Join(sysDRM, "renderD*"))
	sort.Strings(nodes)
	sawNvidia := false
	for _, n := range nodes {
		base := filepath.Base(n)
		vendor := vendors[readTrim(filepath.Join(n, "device", "vendor"))]
		if vendor == "" {
			continue
		}
		pci := filepath.Base(resolve(filepath.Join(n, "device")))
		if vendor == "nvidia" {
			// NVIDIA cards are handed over by the container toolkit, not as /dev/dri.
			sawNvidia = true
			continue
		}
		g := GPU{ID: base, Vendor: vendor, Render: filepath.Join(dev, "dri", base), Name: pciName(pci, vendor)}
		g.Integrated = vendor == "intel" && strings.HasSuffix(pci, ":00:02.0")
		if gid, ok := groupOf(g.Render); ok {
			g.GIDs = append(g.GIDs, gid)
			g.Usable = true
		} else {
			g.Problem = g.Render + " is missing: the GPU driver isn't loaded"
		}
		// The card node next to it (card0), which some drivers also want.
		cards, _ := filepath.Glob(filepath.Join(n, "device", "drm", "card*"))
		for _, c := range cards {
			if gid, ok := groupOf(filepath.Join(dev, "dri", filepath.Base(c))); ok && !contains(g.GIDs, gid) {
				g.GIDs = append(g.GIDs, gid)
			}
		}
		info.GPUs = append(info.GPUs, g)
	}
	// /dev/nvidia0… exist once the proprietary driver runs; without it the card shows only in sysfs.
	nv, _ := filepath.Glob(filepath.Join(dev, "nvidia[0-9]*"))
	sort.Strings(nv)
	for _, d := range nv {
		g := GPU{ID: filepath.Base(d), Vendor: "nvidia", Name: "NVIDIA GPU", Usable: nvidiaRuntime}
		if !nvidiaRuntime {
			g.Problem = "Docker has no nvidia runtime: install the NVIDIA Container Toolkit"
		}
		info.GPUs = append(info.GPUs, g)
	}
	if sawNvidia && len(nv) == 0 {
		info.GPUs = append(info.GPUs, GPU{ID: "nvidia0", Vendor: "nvidia", Name: "NVIDIA GPU",
			Problem: "the NVIDIA driver isn't loaded"})
	}
	if names := nvidiaNames(); len(names) > 0 {
		i := 0
		for k := range info.GPUs {
			if info.GPUs[k].Vendor == "nvidia" && i < len(names) {
				info.GPUs[k].Name = names[i]
				i++
			}
		}
	}
	rank := func(g GPU) int {
		switch {
		case !g.Usable:
			return 9
		case g.Vendor == "nvidia":
			return 0
		case g.Vendor == "intel" && !g.Integrated:
			return 1
		case g.Vendor == "intel":
			return 2
		}
		return 3
	}
	sort.SliceStable(info.GPUs, func(a, b int) bool { return rank(info.GPUs[a]) < rank(info.GPUs[b]) })
	return info
}

// Find returns the usable GPU with that ID.
func (i Info) Find(id string) (GPU, bool) {
	for _, g := range i.GPUs {
		if g.ID == id && g.Usable {
			return g, true
		}
	}
	return GPU{}, false
}

func contains(s []int, v int) bool {
	for _, x := range s {
		if x == v {
			return true
		}
	}
	return false
}

func readTrim(p string) string {
	b, _ := os.ReadFile(p)
	return strings.TrimSpace(string(b))
}

func resolve(p string) string {
	if r, err := filepath.EvalSymlinks(p); err == nil {
		return r
	}
	return p
}

func groupOf(path string) (int, bool) {
	st, err := os.Stat(path)
	if err != nil || st.Mode()&os.ModeCharDevice == 0 {
		return 0, false
	}
	sys, ok := st.Sys().(*syscall.Stat_t)
	if !ok {
		return 0, false
	}
	return int(sys.Gid), true
}

// pciName asks lspci for the device's name ("Intel Corporation CoffeeLake-S GT2 [UHD
// Graphics 630]"), shortened to the part in brackets when there is one.
func pciName(pci, vendor string) string {
	fallback := map[string]string{"intel": "Intel GPU", "amd": "AMD GPU"}[vendor]
	if pci == "" || pci == "." {
		return fallback
	}
	out, err := run.Cmd(3*time.Second, "lspci", "-s", pci)
	if err != nil || out == "" {
		return fallback
	}
	line := strings.SplitN(out, "\n", 2)[0]
	if i := strings.Index(line, ": "); i >= 0 {
		line = line[i+2:]
	}
	line = strings.TrimSuffix(strings.TrimSpace(line), ")")
	if i := strings.LastIndex(line, " (rev"); i >= 0 {
		line = line[:i]
	}
	if a, b := strings.LastIndex(line, "["), strings.LastIndex(line, "]"); a >= 0 && b > a {
		return strings.TrimSpace(map[string]string{"intel": "Intel ", "amd": "AMD "}[vendor] + line[a+1:b])
	}
	return line
}

func nvidiaNames() []string {
	out, err := run.Cmd(5*time.Second, "nvidia-smi", "--query-gpu=name", "--format=csv,noheader")
	if err != nil {
		return nil
	}
	var names []string
	for _, l := range strings.Split(out, "\n") {
		if l = strings.TrimSpace(l); l != "" {
			names = append(names, l)
		}
	}
	return names
}

func arch() string {
	var u syscall.Utsname
	if syscall.Uname(&u) != nil {
		return ""
	}
	var b strings.Builder
	for _, c := range u.Machine {
		if c == 0 {
			break
		}
		b.WriteByte(byte(c))
	}
	return b.String()
}
