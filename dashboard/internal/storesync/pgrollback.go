package storesync

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/gamerx27/x27-linux-homelab/dashboard/internal/catalog"
	"github.com/gamerx27/x27-linux-homelab/dashboard/internal/docker"
)

// Some apps' database images upgrade Postgres in place on their first start (Immich's
// -upgrade images). The app's Postgres folder then goes from
//
//	PG_VERSION base/ global/ …        (the old cluster, say 14)
//
// to
//
//	14.bak/PG_VERSION base/ global/ … (the old cluster)
//	19/PG_VERSION base/ global/ …     (the new one)
//
// The old compose file's image only starts on the first layout, so undoing the store update
// that did this has to put it back.

// pgUpgrade is a database upgrade that came with the last store update.
type pgUpgrade struct {
	dir string   // the Postgres folder
	bak string   // the old cluster's folder in it ("14.bak")
	new []string // the newer clusters' folders in it ("19")
}

var pgBakRe = regexp.MustCompile(`^([0-9]{2})\.bak$`)
var pgMajorRe = regexp.MustCompile(`^[0-9]{2}$`)

// findPgUpgrade looks for a database upgrade made since the last store update, or nil. An
// older one isn't that update's: undoing leaves it alone.
func findPgUpgrade(dir string, rec docker.AppRecord, a *catalog.App) *pgUpgrade {
	if a.PgData == "" || rec.Updated == 0 {
		return nil
	}
	pg := strings.Trim(strings.TrimSpace(envMap(readEnv(dir))[a.PgData]), `"'`)
	if pg == "" {
		return nil
	}
	if !filepath.IsAbs(pg) {
		pg = filepath.Join(dir, pg)
	}
	entries, err := os.ReadDir(pg)
	if err != nil {
		return nil
	}
	up := &pgUpgrade{dir: pg}
	oldMajor := 0
	for _, e := range entries {
		m := pgBakRe.FindStringSubmatch(e.Name())
		if m == nil || !e.IsDir() {
			continue
		}
		if info, err := e.Info(); err != nil || info.ModTime().Unix() < rec.Updated {
			continue
		}
		if up.bak != "" {
			return nil // two at once: not something an upgrade leaves, so don't guess
		}
		up.bak = e.Name()
		oldMajor, _ = strconv.Atoi(m[1])
	}
	if up.bak == "" {
		return nil
	}
	for _, e := range entries {
		if n, _ := strconv.Atoi(e.Name()); e.IsDir() && pgMajorRe.MatchString(e.Name()) && n > oldMajor {
			up.new = append(up.new, e.Name())
		}
	}
	old, err := os.ReadDir(filepath.Join(pg, up.bak))
	if err != nil || (len(old) == 0 && len(up.new) == 0) {
		return nil // stopped before it changed anything
	}
	return up
}

// rollback puts the old cluster back where it was. The newer one is renamed, not deleted.
// The database must be stopped. Everything stays inside the folder (os.Root), and it can be
// run again when it stopped halfway: PG_VERSION goes last, as in the upgrade itself.
func (u *pgUpgrade) rollback() error {
	root, err := os.OpenRoot(u.dir)
	if err != nil {
		return err
	}
	defer root.Close()
	old, err := fs.ReadDir(root.FS(), u.bak)
	if err != nil {
		return err
	}
	// Look before moving anything, so a folder that isn't as expected is left as it is.
	names := []string{}
	version := false
	for _, e := range old {
		if _, err := root.Lstat(e.Name()); err == nil {
			return fmt.Errorf("%s is in both %s and %s", e.Name(), u.dir, u.bak)
		} else if !errors.Is(err, fs.ErrNotExist) {
			return err
		}
		if e.Name() == "PG_VERSION" {
			version = true
			continue
		}
		names = append(names, e.Name())
	}
	if version {
		names = append(names, "PG_VERSION")
	}
	stamp := time.Now().Format("20060102-150405")
	for _, n := range u.new {
		if err := root.Rename(n, n+".undone-"+stamp); err != nil {
			return err
		}
	}
	for _, n := range names {
		if err := root.Rename(filepath.Join(u.bak, n), n); err != nil {
			return err
		}
	}
	return root.Remove(u.bak)
}
