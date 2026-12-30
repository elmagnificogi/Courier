package main

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"testing"
)

type mirrorHTTP func(*http.Request) (*http.Response, error)

func (f mirrorHTTP) RoundTrip(req *http.Request) (*http.Response, error) { return f(req) }

func TestReleaseMirror(t *testing.T) {
	c := newReleaseCache(t.TempDir())
	r := releaseIndex{Tag: "v1.2.3"}
	for _, name := range []string{"Courier-Android-v1.2.3.apk", "Courier-Desktop-v1.2.3.zip"} {
		r.Assets = append(r.Assets, releaseFile{Name: name, Size: int64(len(name)), Digest: fmt.Sprintf("sha256:%x", sha256.Sum256([]byte(name)))})
	}
	c.client.Transport = mirrorHTTP(func(req *http.Request) (*http.Response, error) {
		var body string
		if req.URL.String() == releaseAPI {
			raw, _ := json.Marshal(r)
			body = string(raw)
		} else {
			body = strings.TrimPrefix(req.URL.String(), releaseURL+r.Tag+"/")
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(body)), Header: make(http.Header)}, nil
	})
	if err := c.refresh(); err != nil {
		t.Fatal(err)
	}
	original := c.current
	r.Assets = append(r.Assets, r.Assets[0])
	if c.refresh() == nil {
		t.Fatal("accepted duplicate")
	}
	r.Assets = r.Assets[:2]
	r.Tag = "v1.2.4"
	r.Assets[0].Digest = "sha256:" + strings.Repeat("f", 64)
	for i := range r.Assets {
		r.Assets[i].Name = strings.Replace(r.Assets[i].Name, "v1.2.3", "v1.2.4", 1)
	}
	if c.refresh() == nil || c.current.Tag != original.Tag {
		t.Fatal("accepted corrupt update")
	}
	key := nonce(32)
	for _, role := range []byte{'U', 'D', 'M'} {
		a, b := net.Pipe()
		go func() { defer a.Close(); c.send(a, role, key) }()
		if role == 'M' {
			challenge := nonce(32)
			b.Write(challenge)
			var size uint32
			if binary.Read(b, binary.BigEndian, &size) != nil || size > 4096 {
				t.Fatal("invalid index size")
			}
			raw := make([]byte, size)
			if _, err := io.ReadFull(b, raw); err != nil {
				t.Fatal(err)
			}
			got, _ := io.ReadAll(b)
			mac := hmac.New(sha256.New, key)
			mac.Write([]byte("Courier release v1"))
			mac.Write(challenge)
			mac.Write(raw)
			if !hmac.Equal(mac.Sum(nil), got) || !bytes.Contains(raw, []byte(original.Tag)) {
				t.Fatal("invalid authenticated index")
			}
		} else {
			data, _ := io.ReadAll(b)
			i := 0
			if role == 'D' {
				i = 1
			}
			if string(data) != original.Assets[i].Name {
				t.Fatal("wrong asset")
			}
		}
		b.Close()
	}
}
