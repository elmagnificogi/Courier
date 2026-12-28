package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestInvite(t *testing.T) {
	root := t.TempDir()
	owner, pc, other := strings.Repeat("1", 64), strings.Repeat("2", 64), strings.Repeat("3", 64)
	file := filepath.Join(root, "invitation.json")
	if _, err := initInvites(file, owner); err != nil {
		t.Fatal(err)
	}
	if _, err := initInvites(file, other); err == nil {
		t.Fatal("overwrote owner")
	}
	s, err := loadInvites(file, filepath.Join(root, "invited"))
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	do := func(op, peer, token, expected string) reply {
		out := s.process(inviteRequest{Op: op, Token: token, Name: "PC", PC: pc, Host: "192.0.2.1", Port: 443}, peer, now)
		if out["status"] != expected {
			t.Fatalf("%s: expected %s received %v", op, expected, out["status"])
		}
		return out
	}
	do("create", other, "", "forbidden")
	tok := do("create", owner, "", "waiting")["token"].(string)
	do("claim", pc, tok, "claimed")
	do("claim", other, tok, "invalid")
	do("approve", owner, tok, "invalid")
	do("poll", other, tok, "invalid")
	do("ready", pc, tok, "pending")
	do("approve", other, tok, "invalid")
	if s.process(inviteRequest{Op: "approve", Token: tok, PC: other}, owner, now)["status"] != "invalid" {
		t.Fatal("wrong PC")
	}
	out := do("approve", owner, tok, "approved")
	raw, _ := json.Marshal(out)
	if strings.Contains(string(raw), "pcKey") {
		t.Fatal("PC key leaked")
	}
	if do("approve", owner, tok, "approved")["route"] != out["route"] {
		t.Fatal("second route created")
	}
	do("collect", other, tok, "invalid")
	got := do("collect", pc, tok, "approved")["relay"].(*credential)
	if got.Route != out["route"] || got.PhoneKey != out["phoneKey"] || got.PhoneKey == got.PCKey {
		t.Fatal("wrong credentials")
	}
	do("done", pc, tok, "done")
	do("collect", pc, tok, "invalid")
	do("claim", pc, tok, "invalid")
	token := do("create", owner, "", "waiting")["token"].(string)
	do("cancel", owner, token, "cancelled")
	do("claim", pc, token, "invalid")
	token = do("create", owner, "", "waiting")["token"].(string)
	do("claim", pc, token, "claimed")
	do("ready", pc, token, "pending")
	now = now.Add(5 * time.Minute)
	do("approve", owner, token, "invalid")
	files, _ := os.ReadDir(s.rooms)
	if len(files) != 1 {
		t.Fatal("unapproved route")
	}
	token = do("create", owner, "", "waiting")["token"].(string)
	var wg sync.WaitGroup
	results := make(chan bool, 2)
	for _, peer := range []string{pc, other} {
		wg.Add(1)
		go func() {
			defer wg.Done()
			results <- s.process(inviteRequest{Op: "claim", Token: token, Name: "pc"}, peer, now)["status"] == "claimed"
		}()
	}
	wg.Wait()
	if (<-results) == (<-results) {
		t.Fatal("claim was not exclusive")
	}
}
