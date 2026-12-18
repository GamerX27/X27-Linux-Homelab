// Package compose reads the few things the dashboard needs from a compose file: the
// images its services use.
package compose

import "strings"

// Images returns the image references in a compose file, in the order they appear.
func Images(text string) []string {
	var out []string
	for _, line := range strings.Split(text, "\n") {
		line = stripComment(line)
		t := strings.TrimSpace(line)
		if !strings.HasPrefix(t, "image:") {
			continue
		}
		v := strings.TrimSpace(strings.TrimPrefix(t, "image:"))
		v = unquote(v)
		if v != "" {
			out = append(out, v)
		}
	}
	return out
}

// stripComment removes a trailing # comment, respecting quotes.
func stripComment(s string) string {
	var quote byte
	for i := 0; i < len(s); i++ {
		c := s[i]
		if quote != 0 {
			if c == quote {
				quote = 0
			}
			continue
		}
		if c == '"' || c == '\'' {
			quote = c
			continue
		}
		if c == '#' && (i == 0 || s[i-1] == ' ' || s[i-1] == '\t') {
			return s[:i]
		}
	}
	return s
}

func unquote(s string) string {
	if len(s) >= 2 && (s[0] == '"' || s[0] == '\'') && s[len(s)-1] == s[0] {
		return s[1 : len(s)-1]
	}
	return s
}
