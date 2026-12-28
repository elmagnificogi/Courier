package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net"
	"os"
	"regexp"
	"strings"
	"sync"
	"time"
	"unicode"
)

var isPin = regexp.MustCompile("^[0-9a-f]{64}$").MatchString

type ownerConfig struct {
	Owner     string
	Cert, Key []byte
}

// The phone certificate comes from an already approved pairing, never from a link.
// Generate once, outside the unprivileged broker. Changing the owner is an admin operation.
func initInvites(file, owner string) (string, error) {
	if !isPin(owner) {
		return "", errors.New("expected an approved phone certificate fingerprint")
	}
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return "", err
	}
	tmpl := &x509.Certificate{SerialNumber: new(big.Int).SetBytes(nonce(16)), NotBefore: time.Now().Add(-time.Hour),
		NotAfter: time.Now().AddDate(10, 0, 0), DNSNames: []string{"invite.courier.local"},
		KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		return "", err
	}
	secret, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		return "", err
	}
	cfg := ownerConfig{owner, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: secret})}
	data, err := json.Marshal(cfg)
	if err != nil {
		return "", err
	}
	f, err := os.OpenFile(file, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0640)
	if err != nil {
		return "", err
	}
	if _, err = f.Write(data); err != nil {
		f.Close()
		os.Remove(file)
		return "", err
	}
	if err = f.Close(); err != nil {
		return "", err
	}
	return fmt.Sprintf("%x", sha256.Sum256(der)), nil
}

type invitation struct {
	until     time.Time
	pc, name  string
	verified  bool
	assigned  *credential
	delivered bool
}
type invitationService struct {
	mu           sync.Mutex
	owner, rooms string
	tls          *tls.Config
	open         map[string]*invitation
	slots        chan struct{}
}

func loadInvites(file, rooms string) (*invitationService, error) {
	raw, err := os.ReadFile(file)
	if os.IsNotExist(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var cfg ownerConfig
	if json.Unmarshal(raw, &cfg) != nil || !isPin(cfg.Owner) {
		return nil, errors.New("invalid invitation configuration")
	}
	cert, err := tls.X509KeyPair(cfg.Cert, cfg.Key)
	if err != nil {
		return nil, err
	}
	if err = os.MkdirAll(rooms, 0700); err != nil {
		return nil, err
	}
	return &invitationService{owner: cfg.Owner, rooms: rooms, open: make(map[string]*invitation), slots: make(chan struct{}, 16),
		tls: &tls.Config{Certificates: []tls.Certificate{cert}, MinVersion: tls.VersionTLS12,
			ClientAuth: tls.RequireAnyClientCert, SessionTicketsDisabled: true}}, nil
}

type inviteRequest struct {
	Op    string
	Token string
	Name  string
	PC    string
	Host  string
	Port  int
}
type reply map[string]any

// A short, mutually authenticated TLS exchange on the existing port. The
// certificate proof binds both parties across polls without trusting request IDs.
func (s *invitationService) serve(raw net.Conn) {
	select {
	case s.slots <- struct{}{}:
		defer func() { <-s.slots }()
	default:
		return
	}
	raw.SetDeadline(time.Now().Add(8 * time.Second))
	c := tls.Server(raw, s.tls)
	defer c.Close()
	if c.Handshake() != nil {
		return
	}
	peer := fmt.Sprintf("%x", sha256.Sum256(c.ConnectionState().PeerCertificates[0].Raw))
	var req inviteRequest
	if json.NewDecoder(io.LimitReader(c, 2048)).Decode(&req) != nil {
		return
	}
	json.NewEncoder(c).Encode(s.process(req, peer, time.Now()))
}

func (s *invitationService) process(r inviteRequest, peer string, now time.Time) reply {
	s.mu.Lock()
	defer s.mu.Unlock()
	for k, v := range s.open {
		if !now.Before(v.until) {
			delete(s.open, k)
		}
	}
	denied := reply{"status": "invalid"}
	if r.Op == "create" {
		if peer != s.owner {
			return reply{"status": "forbidden"}
		}
		pending := 0
		for _, item := range s.open {
			if !item.delivered {
				pending++
			}
		}
		if pending >= 8 || len(s.open) >= 64 {
			return reply{"status": "limit"}
		}
		token := hex.EncodeToString(nonce(32))
		s.open[token] = &invitation{until: now.Add(5 * time.Minute)}
		return reply{"status": "waiting", "token": token, "seconds": 300}
	}
	v := s.open[r.Token]
	if v == nil {
		return denied
	}
	if r.Op == "claim" {
		if peer == s.owner || v.pc != "" || len(r.Name) > 200 || strings.TrimSpace(r.Name) == "" ||
			strings.IndexFunc(r.Name, func(c rune) bool { return unicode.IsControl(c) || unicode.Is(unicode.Cf, c) }) != -1 {
			return denied
		}
		v.pc, v.name = peer, strings.TrimSpace(r.Name)
		return reply{"status": "claimed", "owner": s.owner, "seconds": int(v.until.Sub(now).Seconds())}
	}
	if peer == v.pc {
		switch r.Op {
		case "ready":
			v.verified = true
		case "collect":
			if !v.verified || v.delivered {
				return denied
			}
		case "done":
			if v.assigned == nil {
				return denied
			}
			v.delivered = true
			return reply{"status": "done"}
		case "cancel":
			if v.assigned == nil {
				delete(s.open, r.Token)
			}
			return reply{"status": "cancelled"}
		default:
			return denied
		}
		if v.assigned == nil {
			return reply{"status": "pending"}
		}
		if v.delivered {
			return denied
		}
		return reply{"status": "approved", "relay": v.assigned}
	}
	if peer != s.owner {
		return denied
	}
	switch r.Op {
	case "cancel":
		if v.assigned != nil {
			return denied
		}
		delete(s.open, r.Token)
		return reply{"status": "cancelled"}
	case "approve":
		if !v.verified || v.pc != r.PC || now.Add(10*time.Second).After(v.until) {
			return denied
		}
		if v.assigned == nil {
			path, err := issue(s.rooms, r.Host, fmt.Sprint(r.Port))
			if err != nil {
				return reply{"status": "storage"}
			}
			var cred credential
			raw, err := os.ReadFile(path)
			if err != nil || json.Unmarshal(raw, &cred) != nil {
				os.Remove(path)
				return reply{"status": "storage"}
			}
			v.assigned = &cred
		}
	case "poll":
	default:
		return denied
	}
	if v.pc == "" {
		return reply{"status": "waiting"}
	}
	res := reply{"status": "claimed", "pc": v.pc, "name": v.name}
	if v.verified {
		res["status"] = "ready"
	}
	if v.assigned != nil {
		res["status"] = "approved"
		// The desktop admission key must never be exposed to a phone.
		res["route"], res["phoneKey"] = v.assigned.Route, v.assigned.PhoneKey
	}
	return res
}
