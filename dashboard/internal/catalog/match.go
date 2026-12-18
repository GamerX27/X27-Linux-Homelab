package catalog

import "strings"

// imageRef is an image reference split into repository and tag. A tag that comes from a
// template expression (or is missing) is a wildcard: any tag matches.
type imageRef struct {
	repo   string
	tag    string
	anyTag bool
}

func parseImage(s string) imageRef {
	s = strings.TrimSpace(s)
	s = strings.Trim(s, `"'`)
	templated := strings.Contains(s, "[[") || strings.Contains(s, "${")
	s = stripTemplate(s)
	if i := strings.Index(s, "@"); i >= 0 {
		s = s[:i]
	}
	repo, tag := splitImageRef(s)
	anyTag := templated || tag == "" || strings.Contains(tag, "$")
	return imageRef{repo: normalizeRepo(repo), tag: tag, anyTag: anyTag}
}

// splitImageRef splits an image reference into repository and tag at the first colon
// after the last slash that isn't inside a ${...} or [[...]] expression.
func splitImageRef(s string) (repo, tag string) {
	start := strings.LastIndex(s, "/") + 1
	brace, tmpl := 0, 0
	for i := start; i < len(s); i++ {
		switch {
		case s[i] == '$' && i+1 < len(s) && s[i+1] == '{':
			brace++
			i++
		case s[i] == '}' && brace > 0:
			brace--
		case s[i] == '[' && i+1 < len(s) && s[i+1] == '[':
			tmpl++
			i++
		case s[i] == ']' && i+1 < len(s) && s[i+1] == ']' && tmpl > 0:
			tmpl--
			i++
		case s[i] == ':' && brace == 0 && tmpl == 0:
			return s[:i], s[i+1:]
		}
	}
	return s, ""
}

// stripTemplate removes [[...]] template directives, leaving any literal text between them.
func stripTemplate(s string) string {
	for {
		i := strings.Index(s, "[[")
		if i < 0 {
			return s
		}
		j := strings.Index(s[i+2:], "]]")
		if j < 0 {
			return s
		}
		s = s[:i] + s[i+2+j+2:]
	}
}

// normalizeRepo drops the registry prefixes Docker adds to official images, so
// docker.io/library/postgres:17 and postgres:17 compare equal.
func normalizeRepo(r string) string {
	for _, p := range []string{
		"docker.io/library/", "docker.io/",
		"index.docker.io/library/", "index.docker.io/",
		"registry-1.docker.io/library/", "registry-1.docker.io/",
	} {
		if strings.HasPrefix(r, p) {
			return strings.TrimPrefix(r, p)
		}
	}
	return r
}

func parseImages(list []string) []imageRef {
	seen := map[imageRef]bool{}
	var out []imageRef
	for _, s := range list {
		r := parseImage(s)
		if r.repo == "" || seen[r] {
			continue
		}
		seen[r] = true
		out = append(out, r)
	}
	return out
}

// Match finds the store app a stack is a copy of, by the images it runs. images are image
// references (as Docker reports them or as a compose file names them). It returns the
// app's ID, or "" when none fits.
func Match(images []string) string {
	stackImgs := parseImages(images)
	if len(stackImgs) == 0 {
		return ""
	}
	bestID, bestScore := "", -1.0
	for _, a := range List() {
		if score, ok := matchScore(a, stackImgs); ok && score > bestScore {
			bestID, bestScore = a.ID, score
		}
	}
	return bestID
}

func matchScore(a *App, stackImgs []imageRef) (float64, bool) {
	if len(a.images) == 0 {
		return 0, false
	}
	matchedStack := 0
	matchedStore := map[int]bool{}
	score := 0.0
	for _, si := range stackImgs {
		best, bestIdx := -1.0, -1
		for i, ai := range a.images {
			if s := imageMatch(si, ai); s > best {
				best, bestIdx = s, i
			}
		}
		if best < 0 {
			continue
		}
		matchedStack++
		matchedStore[bestIdx] = true
		score += best
	}
	if matchedStack == 0 {
		return 0, false
	}
	// Most of the stack's images must be the store app's, and the stack must cover a good
	// part of the store app, so a lone postgres doesn't match Nextcloud.
	if float64(matchedStack)/float64(len(stackImgs)) < 0.75 {
		return 0, false
	}
	if float64(len(matchedStore))/float64(len(a.images)) < 0.5 {
		return 0, false
	}
	score -= 0.1 * float64(len(a.images)-len(matchedStore))
	return score, true
}

func imageMatch(si, ai imageRef) float64 {
	if si.repo != ai.repo {
		return -1
	}
	if ai.anyTag {
		return 1.5
	}
	if si.anyTag {
		return 1.0
	}
	if si.tag == ai.tag {
		return 2.0
	}
	return 0.5 // same repository, different tag: still likely the same app
}
