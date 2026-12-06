package docker

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// PullProgress is how far an install's image downloads are, summed over every layer of
// every image: bytes are known per layer once Docker starts downloading it.
type PullProgress struct {
	Images     int    `json:"images"`
	ImagesDone int    `json:"imagesDone"`
	Image      string `json:"image,omitempty"` // being pulled now
	Done       int64  `json:"done"`
	Total      int64  `json:"total"`
	Layers     int    `json:"layers"`
	LayersDone int    `json:"layersDone"`
}

// pullMsg is one line of the Engine's pull stream.
type pullMsg struct {
	ID             string `json:"id"`
	Status         string `json:"status"`
	ProgressDetail struct {
		Current int64 `json:"current"`
		Total   int64 `json:"total"`
	} `json:"progressDetail"`
	Error string `json:"error"`
}

type layer struct {
	cur, total int64
	done       bool
}

// layerState follows the layers of one image pull.
type layerState map[string]*layer

func (ls layerState) apply(m pullMsg) {
	if m.ID == "" || strings.HasPrefix(m.Status, "Pulling from") || strings.HasPrefix(m.Status, "Digest:") || strings.HasPrefix(m.Status, "Status:") {
		return
	}
	l := ls[m.ID]
	if l == nil {
		l = &layer{}
		ls[m.ID] = l
	}
	switch {
	case m.Status == "Downloading":
		l.cur, l.total = m.ProgressDetail.Current, m.ProgressDetail.Total
	case m.Status == "Download complete" || m.Status == "Extracting" || m.Status == "Verifying Checksum":
		if l.total > 0 {
			l.cur = l.total
		}
	case m.Status == "Pull complete" || m.Status == "Already exists":
		l.done = true
		if l.total > 0 {
			l.cur = l.total
		}
	}
}

func (ls layerState) sum() (done, total int64, layers, layersDone int) {
	for _, l := range ls {
		layers++
		if l.done {
			layersDone++
		}
		done += l.cur
		total += l.total
	}
	return
}

// Pull downloads ref (repo:tag or repo@digest) through the Engine API, calling onLayers
// with the image's layer totals as they change. Credentials aren't sent, so it's for
// public images; callers fall back to `docker compose pull` when it fails.
func (c *Client) Pull(ref string, onLayers func(layerState)) error {
	if !ValidID(ref) {
		return fmt.Errorf("bad image reference %q", ref)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Minute)
	defer cancel()
	q := url.Values{"fromImage": {ref}}
	req, err := http.NewRequestWithContext(ctx, "POST", "http://docker/images/create?"+q.Encode(), nil)
	if err != nil {
		return err
	}
	// The client's own timeout would cut a long download; the context bounds it instead.
	hc := *c.http
	hc.Timeout = 0
	resp, err := hc.Do(req)
	if err != nil {
		return fmt.Errorf("docker isn't reachable: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 300 {
		var e apiError
		json.NewDecoder(resp.Body).Decode(&e)
		if e.Message == "" {
			e.Message = resp.Status
		}
		return errors.New(e.Message)
	}
	ls := layerState{}
	dec := json.NewDecoder(resp.Body)
	last := time.Time{}
	for {
		var m pullMsg
		if err := dec.Decode(&m); err == io.EOF {
			break
		} else if err != nil {
			return err
		}
		if m.Error != "" {
			return errors.New(m.Error)
		}
		ls.apply(m)
		// Plenty for a progress bar, without taking the job lock for every chunk.
		if time.Since(last) > 250*time.Millisecond {
			onLayers(ls)
			last = time.Now()
		}
	}
	onLayers(ls)
	return nil
}
