package main

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"
)

const releaseAPI = "https://api.github.com/repos/elmagnificogi/Courier/releases/latest"
const releaseURL = "https://github.com/elmagnificogi/Courier/releases/download/"

var stable = regexp.MustCompile(`^v[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}$`)
var assetDigest = regexp.MustCompile(`^sha256:[0-9a-f]{64}$`)

type releaseFile struct {
	Name   string `json:"name"`
	Size   int64  `json:"size"`
	Digest string `json:"digest"`
}
type releaseIndex struct {
	Published string        `json:"published_at,omitempty"`
	CheckedAt int64         `json:"courier_checked_at,omitempty"`
	Tag       string        `json:"tag_name"`
	Draft     bool          `json:"draft"`
	Pre       bool          `json:"prerelease"`
	Assets    []releaseFile `json:"assets"`
}

func (r releaseIndex) selectAssets() (releaseIndex, error) {
	if !stable.MatchString(r.Tag) || r.Pre || r.Draft {
		return releaseIndex{}, errors.New("not stable")
	}
	out := releaseIndex{Tag: r.Tag, CheckedAt: r.CheckedAt}
	if stamp, err := time.Parse(time.RFC3339, r.Published); err == nil {
		out.Published = stamp.UTC().Format(time.RFC3339)
	}
	for _, name := range []string{"Courier-Android-" + r.Tag + ".apk", "Courier-Desktop-" + r.Tag + ".zip"} {
		var found int
		for _, a := range r.Assets {
			if a.Name != name {
				continue
			}
			found++
			if found > 1 || !assetDigest.MatchString(a.Digest) || a.Size < 1 || a.Size > 256<<20 {
				return releaseIndex{}, errors.New("bad asset")
			}
			out.Assets = append(out.Assets, a)
		}
		if found != 1 {
			return releaseIndex{}, errors.New("incomplete release")
		}
	}
	return out, nil
}

type releaseCache struct {
	root    string
	client  *http.Client
	mu      sync.RWMutex
	current releaseIndex
	slots   chan struct{}
}

func newReleaseCache(root string) *releaseCache {
	return &releaseCache{root: root, slots: make(chan struct{}, 4), client: &http.Client{
		// Domestic links can sustain only a few KiB/s to GitHub release assets.
		Timeout: 30 * time.Minute, CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) > 5 || req.URL.Scheme != "https" {
				return errors.New("invalid redirect")
			}
			return nil
		},
	}}
}
func (c *releaseCache) path(a releaseFile) string { return filepath.Join(c.root, a.Digest[7:]+".bin") }
func (c *releaseCache) get(url string) (io.ReadCloser, error) {
	resp, err := c.client.Get(url)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != 200 {
		resp.Body.Close()
		return nil, fmt.Errorf("upstream %d", resp.StatusCode)
	}
	return resp.Body, nil
}
func validReleaseFile(path string, a releaseFile) bool {
	f, err := os.Open(path)
	if err != nil {
		return false
	}
	defer f.Close()
	h := sha256.New()
	n, err := io.Copy(h, io.LimitReader(f, a.Size+1))
	return err == nil && n == a.Size && "sha256:"+hex.EncodeToString(h.Sum(nil)) == a.Digest
}
func (c *releaseCache) stage(tag string, a releaseFile) error {
	path := c.path(a)
	if validReleaseFile(path, a) {
		return nil
	}
	body, err := c.get(releaseURL + tag + "/" + a.Name)
	if err != nil {
		return err
	}
	defer body.Close()
	tmp, err := os.CreateTemp(c.root, ".part-*")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	h := sha256.New()
	n, err := io.Copy(io.MultiWriter(tmp, h), io.LimitReader(body, a.Size+1))
	closeErr := tmp.Close()
	if err != nil || closeErr != nil || n != a.Size || "sha256:"+hex.EncodeToString(h.Sum(nil)) != a.Digest {
		return errors.New("asset verification failed")
	}
	return os.Rename(tmp.Name(), path)
}
func (c *releaseCache) refresh() error {
	body, err := c.get(releaseAPI)
	if err != nil {
		return err
	}
	defer body.Close()
	var r releaseIndex
	if err = json.NewDecoder(io.LimitReader(body, 2<<20)).Decode(&r); err != nil {
		return err
	}
	next, err := r.selectAssets()
	if err != nil {
		return err
	}
	for _, a := range next.Assets {
		if err = c.stage(next.Tag, a); err != nil {
			return err
		}
	}
	next.CheckedAt = time.Now().UnixMilli()
	data, _ := json.Marshal(next)
	temp := filepath.Join(c.root, ".index")
	if err = os.WriteFile(temp, data, 0600); err != nil {
		return err
	}
	if err = os.Rename(temp, filepath.Join(c.root, "index.json")); err != nil {
		return err
	}
	c.mu.Lock()
	c.current = next
	c.mu.Unlock()
	return nil
}
func (c *releaseCache) prune() {
	files, _ := os.ReadDir(c.root)
	c.mu.RLock()
	defer c.mu.RUnlock()
	for _, f := range files {
		if f.IsDir() {
			continue
		}
		if !strings.HasPrefix(f.Name(), ".part-") && !(len(f.Name()) == 68 && strings.HasSuffix(f.Name(), ".bin")) {
			continue
		}
		path := filepath.Join(c.root, f.Name())
		keep := false
		for _, a := range c.current.Assets {
			if c.path(a) == path {
				keep = true
			}
		}
		if !keep {
			os.Remove(path)
		}
	}
}
func (c *releaseCache) run() {
	if err := os.MkdirAll(c.root, 0700); err != nil {
		log.Print("release cache disabled: directory unavailable")
		return
	}
	var r releaseIndex
	if raw, err := os.ReadFile(filepath.Join(c.root, "index.json")); err == nil && json.Unmarshal(raw, &r) == nil {
		if next, err := r.selectAssets(); err == nil && validReleaseFile(c.path(next.Assets[0]), next.Assets[0]) && validReleaseFile(c.path(next.Assets[1]), next.Assets[1]) {
			c.mu.Lock()
			c.current = next
			c.mu.Unlock()
		}
	}
	for {
		c.prune()
		if err := c.refresh(); err != nil {
			log.Print("release cache refresh failed; keeping verified release")
		} else {
			c.prune()
		}
		time.Sleep(30 * time.Minute)
	}
}

// Only the two verified release assets can be read. No client-supplied paths or URLs.
// M binds the compact manifest to a fresh client nonce, U/D stream the APK/ZIP.
func (c *releaseCache) send(conn net.Conn, role byte, key []byte) {
	select {
	case c.slots <- struct{}{}:
		defer func() { <-c.slots }()
	default:
		return
	}
	c.mu.RLock()
	r := c.current
	if len(r.Assets) != 2 {
		c.mu.RUnlock()
		return
	}
	if role == 'M' {
		c.mu.RUnlock()
		var challenge [32]byte
		if _, err := io.ReadFull(conn, challenge[:]); err != nil {
			return
		}
		data, _ := json.Marshal(r)
		mac := hmac.New(sha256.New, key)
		mac.Write([]byte("Courier release v1"))
		mac.Write(challenge[:])
		mac.Write(data)
		binary.Write(conn, binary.BigEndian, uint32(len(data)))
		conn.Write(data)
		conn.Write(mac.Sum(nil))
		return
	}
	i := 0
	if role == 'D' {
		i = 1
	}
	f, err := os.Open(c.path(r.Assets[i]))
	c.mu.RUnlock()
	if err != nil {
		return
	}
	defer f.Close()
	conn.SetDeadline(time.Now().Add(2 * time.Minute))
	remaining := r.Assets[i].Size
	if role == 'P' {
		// Resume only this pinned APK. Never accept filenames or arbitrary assets.
		var offset int64
		var digest [32]byte
		conn.SetReadDeadline(time.Now().Add(5 * time.Second))
		if _, err := io.ReadFull(conn, digest[:]); err != nil || "sha256:"+hex.EncodeToString(digest[:]) != r.Assets[i].Digest ||
			binary.Read(conn, binary.BigEndian, &offset) != nil || offset < 0 || offset >= remaining {
			return
		}
		if _, err := f.Seek(offset, io.SeekStart); err != nil {
			return
		}
		remaining -= offset
		if binary.Write(conn, binary.BigEndian, remaining) != nil {
			return
		}
	}
	io.CopyN(conn, f, remaining)
}
