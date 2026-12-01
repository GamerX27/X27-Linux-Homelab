package catalog

import (
	"bufio"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

// Busy returns the ports in want that something on the host already uses: a listening TCP
// socket or a bound UDP one (from /proc/net), or a port a container publishes (taken, even
// when Docker's firewall rules publish it without a listening proxy).
func Busy(want []Port, published map[string]bool) []string {
	return busy("/proc/net", want, published)
}

func busy(procNet string, want []Port, published map[string]bool) []string {
	open := map[string]bool{}
	for k, v := range published {
		open[k] = v
	}
	for _, f := range []string{"tcp", "tcp6", "udp", "udp6"} {
		proto := strings.TrimSuffix(f, "6")
		for _, p := range bound(filepath.Join(procNet, f), proto == "tcp") {
			open[fmt.Sprintf("%d/%s", p, proto)] = true
		}
	}
	var out []string
	for _, w := range want {
		for _, pr := range protos(w.Proto) {
			if open[fmt.Sprintf("%d/%s", w.Port, pr)] {
				out = append(out, fmt.Sprintf("%d/%s", w.Port, pr))
			}
		}
	}
	return out
}

// bound lists the local ports in a /proc/net/{tcp,udp}[6] table: listening ones for TCP
// (state 0A), every bound one for UDP.
func bound(file string, tcp bool) []int {
	f, err := os.Open(file)
	if err != nil {
		return nil
	}
	defer f.Close()
	var out []int
	sc := bufio.NewScanner(f)
	sc.Scan() // header
	for sc.Scan() {
		fields := strings.Fields(sc.Text())
		if len(fields) < 4 {
			continue
		}
		if tcp && fields[3] != "0A" {
			continue
		}
		_, port, ok := strings.Cut(fields[1], ":")
		if !ok {
			continue
		}
		if n, err := strconv.ParseInt(port, 16, 32); err == nil && n > 0 {
			out = append(out, int(n))
		}
	}
	return out
}
