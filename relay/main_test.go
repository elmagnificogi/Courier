package main

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net"
	"os"
	"testing"
	"time"
)

func newRoom(t *testing.T, b *broker) credential {
	path, err := issue(b.root, "127.0.0.1", "443")
	if err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var cred credential
	if err = json.Unmarshal(data, &cred); err != nil {
		t.Fatal(err)
	}
	return cred
}
func arrive(t *testing.T, b *broker, cred credential, role byte) net.Conn {
	client, server := net.Pipe()
	t.Cleanup(func() { client.Close() })
	client.SetDeadline(time.Now().Add(5 * time.Second))
	go b.handle(server)
	challenge := make([]byte, 32)
	if _, err := io.ReadFull(client, challenge); err != nil {
		t.Fatal(err)
	}
	id, _ := hex.DecodeString(cred.Route)
	header := append([]byte{role}, id...)
	key := cred.PCKey
	if role == 'C' {
		key = cred.PhoneKey
	}
	k, _ := hex.DecodeString(key)
	mac := hmac.New(sha256.New, k)
	mac.Write(header)
	mac.Write(challenge)
	if _, err := client.Write(append(header, mac.Sum(nil)...)); err != nil {
		t.Fatal(err)
	}
	return client
}
func expect(t *testing.T, c net.Conn, want string) {
	buf := make([]byte, len(want))
	if _, err := io.ReadFull(c, buf); err != nil || string(buf) != want {
		t.Fatalf("expected %q, got %q (%v)", want, buf, err)
	}
}
func TestIsolationAndForwarding(t *testing.T) {
	b := &broker{root: t.TempDir(), rooms: make(map[string]*room)}
	first, second := newRoom(t, b), newRoom(t, b)
	host := arrive(t, b, first, 'H')
	expect(t, host, "R")
	other := arrive(t, b, second, 'C')
	expect(t, other, "N")
	client := arrive(t, b, first, 'C')
	expect(t, host, "S")
	host.Write([]byte("A"))
	expect(t, client, "S")
	client.Write([]byte("hello"))
	expect(t, host, "hello")
	host.Write([]byte("world"))
	expect(t, client, "world")
	client.Close()
	if _, err := host.Read(make([]byte, 1)); err != io.EOF {
		t.Fatal("missing close", err)
	}
}
func TestRolesAndRemoval(t *testing.T) {
	b := &broker{root: t.TempDir(), rooms: make(map[string]*room)}
	cred := newRoom(t, b)
	test := func(c credential) {
		bad := arrive(t, b, c, 'H')
		if _, err := bad.Read(make([]byte, 1)); err != io.EOF {
			t.Fatal("expected rejection", err)
		}
	}
	bad := cred
	bad.PCKey = cred.PhoneKey
	test(bad)
	if err := os.Remove(b.root + "/" + cred.Route + ".json"); err != nil {
		t.Fatal(err)
	}
	test(cred)
}
