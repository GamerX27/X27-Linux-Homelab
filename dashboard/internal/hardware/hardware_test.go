package hardware

import (
	"os"
	"path/filepath"
	"testing"
)

func TestDetectSkipsUnknownAndMissing(t *testing.T) {
	sys := t.TempDir()
	dev := t.TempDir()
	mk := func(node, vendor string) {
		d := filepath.Join(sys, node, "device")
		os.MkdirAll(d, 0o755)
		os.WriteFile(filepath.Join(d, "vendor"), []byte(vendor+"\n"), 0o644)
	}
	mk("renderD128", "0x8086") // Intel, but no /dev node (no driver)
	mk("renderD129", "0x1234") // unknown vendor
	mk("renderD130", "0x10de") // NVIDIA without the driver
	info := detect(sys, dev, false)
	if len(info.GPUs) != 2 {
		t.Fatalf("got %+v", info.GPUs)
	}
	for _, g := range info.GPUs {
		if g.Usable || g.Problem == "" {
			t.Errorf("%+v should be unusable with a reason", g)
		}
	}
	if _, ok := info.Find("renderD128"); ok {
		t.Error("Find returned an unusable GPU")
	}
}
