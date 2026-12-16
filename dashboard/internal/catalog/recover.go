package catalog

import (
	"regexp"
	"strings"

	"github.com/gamerx27/x27-linux-homelab/dashboard/internal/hardware"
)

// A placeholder that stands in for an option's value when rendering for Recover. Plain
// letters and digits, so it survives being quoted or joined into a path.
const phPrefix, phSuffix = "x27opt", "x27end"

var phRe = regexp.MustCompile(phPrefix + `([A-Za-z0-9_-]+?)` + phSuffix)

// Recover works out the option values (secrets included) a stack was rendered with, by
// rendering the templates with placeholders and lining the result up with the stack's
// compose.yml and .env: every template line holding a placeholder becomes a pattern, and
// the first line of the stack's file it matches gives the value. Lines are compared without
// their indentation. Options it can't find are left out. gpu is the hardware.GPU ID the
// stack was rendered with ("" for none).
func (a *App) Recover(name string, uid, gid int, tz string, hw hardware.Info, gpu, compose, env string) map[string]string {
	d := Data{Name: name, UID: uid, GID: gid, TZ: tz, Opt: map[string]string{}, Bind: map[string]string{}, Secret: map[string]string{}}
	for _, o := range a.Options {
		ph := phPrefix + o.ID + phSuffix
		d.Opt[o.ID] = ph
		if o.Kind == "port" {
			d.Bind[o.ID] = ph
		}
		if o.Kind == "secret" || o.Kind == "key" {
			d.Secret[o.ID] = ph
		}
	}
	if gpu != "" && a.GPU != nil {
		if g, ok := hw.Find(gpu); ok {
			d.GPU = &GPUData{Vendor: g.Vendor, Name: g.Name, Render: g.Render, GIDs: g.GIDs, Index: strings.TrimPrefix(g.ID, "nvidia")}
		}
	}
	tc, te, err := a.files2(d)
	if err != nil {
		return map[string]string{}
	}
	found := map[string]string{}
	match(tc, compose, found)
	match(te, env, found)
	return found
}

// match fills found from the lines of have that the placeholder lines of tmpl match.
func match(tmpl, have string, found map[string]string) {
	lines := strings.Split(have, "\n")
	for i := range lines {
		lines[i] = strings.TrimSpace(lines[i])
	}
	for _, tl := range strings.Split(tmpl, "\n") {
		tl = strings.TrimSpace(tl)
		ids := phRe.FindAllStringSubmatch(tl, -1)
		if len(ids) == 0 {
			continue
		}
		todo := false
		for _, m := range ids {
			if _, ok := found[m[1]]; !ok {
				todo = true
			}
		}
		if !todo {
			continue
		}
		parts := phRe.Split(tl, -1)
		var b strings.Builder
		b.WriteString("^")
		for i, p := range parts {
			b.WriteString(regexp.QuoteMeta(p))
			if i < len(ids) {
				b.WriteString("(.+?)")
			}
		}
		b.WriteString("$")
		re, err := regexp.Compile(b.String())
		if err != nil {
			continue
		}
		for _, l := range lines {
			m := re.FindStringSubmatch(l)
			if m == nil {
				continue
			}
			for i, id := range ids {
				if _, ok := found[id[1]]; !ok {
					found[id[1]] = m[i+1]
				}
			}
			break
		}
	}
}
