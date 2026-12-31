// Courier reverse TCP broker. The inner connection is the original
// mutually authenticated mobile TLS stream. No application data is parsed.
package main

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"sync"
	"time"
)

type credential struct {
	Host     string `json:"host"`
	Port     int    `json:"port"`
	Route    string `json:"route"`
	PCKey    string `json:"pcKey"`
	PhoneKey string `json:"phoneKey"`
}

func nonce(n int) []byte {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return b
}
func issue(root, host, port string) (string, error) {
	n, err := strconv.Atoi(port)
	if err != nil || n < 1 || n > 65535 || net.ParseIP(host).To4() == nil {
		return "", errors.New("expected IPv4 and TCP port")
	}
	c := credential{host, n, hex.EncodeToString(nonce(16)), hex.EncodeToString(nonce(32)), hex.EncodeToString(nonce(32))}
	data, err := json.Marshal(c)
	if err != nil {
		return "", err
	}
	path := filepath.Join(root, c.Route+".json")
	f, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0640)
	if err != nil {
		return "", err
	}
	if _, err = f.Write(data); err != nil {
		f.Close()
		return "", err
	}
	return path, f.Close()
}

// Per-route waiting hosts. Ownership moves to a single phone at a time.
type waiting struct{ take chan chan net.Conn }
type room struct {
	idle   map[*waiting]bool
	active int
}
type broker struct {
	mu      sync.Mutex
	root    string
	rooms   map[string]*room
	pending map[string]int
	invites *invitationService
	updates *releaseCache
}

func (b *broker) authenticate(c net.Conn) (string, byte, error) {
	// Reserve admission capacity for other networks even if a peer does
	// not finish its handshake. Do not keep a permanent IP log.
	host, _, _ := net.SplitHostPort(c.RemoteAddr().String())
	b.mu.Lock()
	if b.pending == nil {
		b.pending = make(map[string]int)
	}
	if b.pending[host] >= 12 {
		b.mu.Unlock()
		return "", 0, errors.New("busy")
	}
	b.pending[host]++
	b.mu.Unlock()
	defer func() {
		b.mu.Lock()
		b.pending[host]--
		if b.pending[host] == 0 {
			delete(b.pending, host)
		}
		b.mu.Unlock()
	}()
	c.SetDeadline(time.Now().Add(5 * time.Second))
	challenge := nonce(32)
	if _, err := c.Write(challenge); err != nil {
		return "", 0, err
	}
	var req [49]byte
	if _, err := io.ReadFull(c, req[:]); err != nil {
		return "", 0, err
	}
	if req == ([49]byte{'I'}) && b.invites != nil {
		return "", 'I', nil
	}
	id := hex.EncodeToString(req[1:17])
	var cred credential
	raw, err := os.ReadFile(filepath.Join(b.root, id+".json"))
	if os.IsNotExist(err) && b.invites != nil {
		raw, err = os.ReadFile(filepath.Join(b.invites.rooms, id+".json"))
	}
	denied := errors.New("denied")
	if err != nil || json.Unmarshal(raw, &cred) != nil || cred.Route != id {
		return "", 0, denied
	}
	var secret string
	switch req[0] {
	case 'H', 'D':
		secret = cred.PCKey
	case 'C', 'M', 'U', 'P':
		secret = cred.PhoneKey
	default:
		return "", 0, denied
	}
	key, err := hex.DecodeString(secret)
	if err != nil || len(key) != 32 {
		return "", 0, denied
	}
	mac := hmac.New(sha256.New, key)
	mac.Write(req[:17])
	mac.Write(challenge)
	if !hmac.Equal(mac.Sum(nil), req[17:]) {
		return "", 0, denied
	}
	if role := req[0]; role == 'M' || role == 'U' || role == 'P' || role == 'D' {
		if b.updates != nil {
			b.updates.send(c, role, key)
		}
		return "", 0, nil
	}
	return id, req[0], nil
}
func exchange(c net.Conn, send, expect byte) bool {
	c.SetDeadline(time.Now().Add(3 * time.Second))
	if _, err := c.Write([]byte{send}); err != nil {
		return false
	}
	var ack [1]byte
	_, err := io.ReadFull(c, ack[:])
	return err == nil && ack[0] == expect
}

func (b *broker) handle(c net.Conn) {
	owned := true
	defer func() {
		if owned {
			c.Close()
		}
	}()
	id, role, err := b.authenticate(c)
	if err != nil || role == 0 {
		return
	}
	if role == 'I' {
		b.invites.serve(c)
		return
	}
	b.mu.Lock()
	r := b.rooms[id]
	if r == nil {
		r = &room{idle: make(map[*waiting]bool)}
		b.rooms[id] = r
	}
	if role == 'H' {
		if len(r.idle) >= 4 {
			b.mu.Unlock()
			return
		}
		w := &waiting{make(chan chan net.Conn)}
		r.idle[w] = true
		b.mu.Unlock()
		defer func() { b.mu.Lock(); delete(r.idle, w); b.mu.Unlock() }()
		if _, err = c.Write([]byte{'R'}); err != nil {
			return
		}
		tick := time.NewTicker(10 * time.Second)
		defer tick.Stop()
		for {
			select {
			case reply := <-w.take:
				if exchange(c, 'S', 'A') {
					owned = false
					reply <- c
				} else {
					reply <- nil
				}
				return
			case <-tick.C:
				if !exchange(c, 'P', 'p') {
					return
				}
			}
		}
	}
	if r.active >= 8 {
		b.mu.Unlock()
		return
	}
	r.active++
	b.mu.Unlock()
	defer func() { b.mu.Lock(); r.active--; b.mu.Unlock() }()
	var peer net.Conn
	// A dead idle socket can survive until its next heartbeat. Try a second
	// waiting host before asking the phone to reconnect.
	until := time.Now().Add(4200 * time.Millisecond)
	for time.Now().Before(until) {
		reply := make(chan net.Conn, 1)
		b.mu.Lock()
		claimed := false
		for w := range r.idle {
			select {
			case w.take <- reply:
				delete(r.idle, w)
				claimed = true
			default:
			}
			if claimed {
				break
			}
		}
		empty := len(r.idle) == 0
		b.mu.Unlock()
		if !claimed {
			if empty {
				break
			}
			time.Sleep(10 * time.Millisecond)
			continue
		}
		peer = <-reply
		if peer != nil {
			break
		}
	}
	if peer == nil {
		c.Write([]byte{'N'})
		return
	}
	defer peer.Close()
	if _, err = c.Write([]byte{'S'}); err != nil {
		return
	}
	c.SetDeadline(time.Time{})
	peer.SetDeadline(time.Time{})
	// Close both ends on EOF, timeout, or cancellation. The WebSocket ping
	// interval is shorter than this idle deadline.
	stop := make(chan struct{}, 2)
	pipe := func(dst, src net.Conn) {
		defer func() { stop <- struct{}{} }()
		buf := make([]byte, 32768)
		for {
			src.SetReadDeadline(time.Now().Add(90 * time.Second))
			n, err := src.Read(buf)
			if n > 0 {
				dst.SetWriteDeadline(time.Now().Add(30 * time.Second))
				if _, e := dst.Write(buf[:n]); e != nil {
					return
				}
			}
			if err != nil {
				return
			}
		}
	}
	go pipe(c, peer)
	go pipe(peer, c)
	<-stop
	c.Close()
	peer.Close()
	<-stop
}

func main() {
	const root = "/etc/courier-relay/rooms"
	const inviteFile = "/etc/courier-relay/invitation.json"
	if len(os.Args) == 4 && os.Args[1] == "local-init" {
		pin, err := initInvites(filepath.Join(os.Args[2], "invitation.json"), os.Args[3])
		if err != nil {
			log.Fatal(err)
		}
		fmt.Println(pin)
		return
	}
	if len(os.Args) == 3 && os.Args[1] == "invite-init" {
		pin, err := initInvites(inviteFile, os.Args[2])
		if err != nil {
			log.Fatal(err)
		}
		fmt.Println(pin)
		return
	}
	if len(os.Args) == 4 && os.Args[1] == "issue" {
		path, err := issue(root, os.Args[2], os.Args[3])
		if err != nil {
			log.Fatal(err)
		}
		fmt.Println(path)
		return
	}
	dir := root
	ownerFile, issued := inviteFile, "/var/lib/courier-relay/invited"
	var l net.Listener
	var err error
	if len(os.Args) == 4 && os.Args[1] == "local" {
		dir = os.Args[2]
		ownerFile, issued = filepath.Join(dir, "invitation.json"), filepath.Join(dir, "invited")
		l, err = net.Listen("tcp4", "127.0.0.1:"+os.Args[3])
	} else if os.Getenv("LISTEN_FDS") == "1" && os.Getenv("LISTEN_PID") == strconv.Itoa(os.Getpid()) {
		f := os.NewFile(3, "courier-relay.socket")
		l, err = net.FileListener(f)
		f.Close()
	} else {
		log.Fatal("start via courier-relay.socket")
	}
	if err != nil {
		log.Fatal(err)
	}
	invites, err := loadInvites(ownerFile, issued)
	if err != nil {
		log.Fatal(err)
	}
	b := &broker{root: dir, rooms: make(map[string]*room), invites: invites}
	if dir == root && os.Getenv("COURIER_RELAY_UPDATES") != "0" {
		b.updates = newReleaseCache("/var/lib/courier-relay/releases")
		go b.updates.run()
	}
	slots := make(chan struct{}, 256)
	log.Print("Courier relay ready")
	for {
		c, err := l.Accept()
		if err != nil {
			log.Fatal(err)
		}
		select {
		case slots <- struct{}{}:
			go func() { defer func() { <-slots }(); b.handle(c) }()
		default:
			c.Close()
		}
	}
}
